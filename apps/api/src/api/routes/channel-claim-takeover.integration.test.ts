process.env.ENCRYPTION_KEY ??= Buffer.from("0".repeat(32)).toString("base64");
process.env.CHANNELS_SERVICE_TOKEN = "channels-secret";
process.env.CHANNELS_SERVICE_URL = "https://channels.example";

import { afterEach, beforeEach, describe, expect, it, vi } from "bun:test";
import { createHmac } from "node:crypto";
import { rm } from "node:fs/promises";
import { sql } from "kysely";
import { BOT_EXTRAS_ROLE, BOT_MEMBER_ROLE } from "@decocms/shared/auth/roles";
import { auth } from "../../auth";
import { CHANNEL_CLAIM_SIGN_IN_PATH } from "../../auth/channel-claim-sign-in";
import type { StudioDatabase } from "../../database";
import {
  closeTestPgDatabase,
  connectTestPgDatabase,
  resetTestPgDatabase,
} from "../../database/test-db-pg";
import { getSettings, setGlobalSettings } from "../../settings";
import {
  ChannelAccountStorage,
  ChannelClaimNeedsCodeError,
} from "../../storage/channel-accounts";
import { ChannelsStorage } from "../../storage/channels";
import { PermissionRequestStorage } from "../../storage/permission-requests";
import { DM_SOURCE_CONNECTION_ENV } from "../../tools/channel-accounts/dm-channel";
import { createApp } from "../app";
import { CredentialVault } from "../../encryption/credential-vault";
import { down as unhashClaimIds } from "../../../migrations/297-channel-claim-sign-in";
import { up as hashClaimIds } from "../../../migrations/297-channel-claim-sign-in";
import { claimTokenHash } from "../../storage/channel-account-takeover";

const DEX_ID = "user_dex";
const FOUNDER = "user_founder";
const STRANGER = "user_stranger";
const PHONE = "5511999999999";
const ACCOUNT = { channel: "whatsapp", accountId: PHONE };
const SOURCE_ORG = "org_source";
/** The deployment's WhatsApp number: the source connection's account. */
const NUMBER = "5511000000000";

interface Provisioned {
  user_id: string;
  org_id: string;
  org_slug: string;
}

type Sent = { name: string; arguments: Record<string, unknown> };

/**
 * A connect link for an org Studio provisioned for a WhatsApp number, against
 * the real app, Postgres and Better Auth. The channel worker is a real HTTP
 * server on a random port that records what Studio asks it to send, the way
 * the channels tests fake one.
 */
describe("a connect link for an org Studio provisioned for a channel account", () => {
  let database: StudioDatabase;
  let app: Awaited<ReturnType<typeof createApp>>;
  let accounts: ChannelAccountStorage;
  let worker: ReturnType<typeof Bun.serve>;
  /** What the worker was asked to send. */
  const sent: Sent[] = [];
  /** The worker refuses sends while true. */
  let workerDown = false;
  /** Who the browser session belongs to; requests send a cookie to use it. */
  let signedIn: string | null = null;
  /** An admin's id when the session is an impersonation. */
  let impersonatedBy: string | null = null;
  const orgsMade: string[] = [];
  const originalSettings = getSettings();

  const service = (path: string, body: unknown) =>
    app.fetch(
      new Request(`http://test/api/${path}`, {
        method: "POST",
        headers: {
          authorization: "Bearer channels-secret",
          "content-type": "application/json",
        },
        body: JSON.stringify(body),
      }),
    );
  const provision = async () => {
    const res = await service("internal/channel-accounts/provision", {
      channel: "whatsapp",
      account_id: PHONE,
      account_name: "Ana Souza",
    });
    expect(res.status).toBe(200);
    const body = (await res.json()) as Provisioned;
    orgsMade.push(body.org_id);
    return body;
  };
  const openClaim = async (
    orgId: string,
    over: Record<string, string> = {},
  ) => {
    const res = await service(`${orgId}/internal/channel-accounts/claims`, {
      channel: "whatsapp",
      account_id: PHONE,
      account_name: "Ana Souza",
      return_url: "https://channels.example/connected",
      ...over,
    });
    expect(res.status).toBe(200);
    return ((await res.json()) as { id: string }).id;
  };

  const claimUrl = (claimId: string, rest = "") =>
    `http://test/api/_me/channel-claims/${claimId}${rest}`;
  const post = (url: string, body: unknown, cookie = true) =>
    app.fetch(
      new Request(url, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          ...(cookie ? { cookie: "test-session=1" } : {}),
        },
        body: JSON.stringify(body),
      }),
    );
  const look = (claimId: string, org: string) =>
    app.fetch(
      new Request(claimUrl(claimId, `?org=${org}`), {
        headers: { cookie: "test-session=1" },
      }),
    );
  const askCode = (claimId: string, org: string, cookie = true) =>
    post(claimUrl(claimId, "/code"), { org }, cookie);
  const accept = (claimId: string, org: string, code?: string, cookie = true) =>
    post(
      claimUrl(claimId, "/accept"),
      code === undefined ? { org } : { org, code },
      cookie,
    );

  /** A browser of its own per tap, so the endpoint's rate limit stays out. */
  let taps = 0;
  /** The link's one button, with the browser's cookie if it has one. */
  const followLink = (
    claim: string,
    org: string,
    cookie?: string,
    headers: Record<string, string> = {},
  ) =>
    app.fetch(
      new Request(`http://test/api/auth${CHANNEL_CLAIM_SIGN_IN_PATH}`, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "x-forwarded-for": `10.0.${++taps >> 8}.${taps & 255}`,
          ...(cookie ? { cookie } : {}),
          ...headers,
        },
        body: JSON.stringify({ org, claim }),
      }),
    );
  /** Requests with a real Better Auth session cookie, not the test's. */
  const withRealSessions = () =>
    (auth.api.getSession as unknown as { mockRestore(): void }).mockRestore();
  const asCookie =
    (cookie: string) =>
    (path: string, body?: unknown, extra: Record<string, string> = {}) =>
      app.fetch(
        new Request(`http://test/api/${path}`, {
          method: body === undefined ? "GET" : "POST",
          headers: { cookie, "content-type": "application/json", ...extra },
          ...(body === undefined ? {} : { body: JSON.stringify(body) }),
        }),
      );
  /** Sign in with a fresh link, as the account's provisional user. */
  const signInWithLink = async (p: Provisioned) => {
    const res = await followLink(await openClaim(p.org_id), p.org_slug);
    expect(res.status).toBe(200);
    return asCookie(sessionCookie(res));
  };
  /** The test's session again, as the founder, after `withRealSessions`. */
  const founderSession = () => {
    signedIn = FOUNDER;
    vi.spyOn(auth.api, "getSession").mockImplementation((async () => ({
      user: {
        id: FOUNDER,
        email: "founder@example.com",
        name: FOUNDER,
        emailVerified: true,
      },
      session: { activeOrganizationId: null, impersonatedBy: null },
    })) as never);
  };
  /** The founder takes the org over with the code sent to the account. */
  const takeOver = async (p: Provisioned) => {
    const claimId = await openClaim(p.org_id);
    founderSession();
    const code = await receiveCode(claimId, p.org_slug);
    return accept(claimId, p.org_slug, code);
  };
  const toolCall = async (res: Response) => {
    const body = (await res.json().catch(() => null)) as {
      isError?: boolean;
    } | null;
    return { ok: res.ok && !body?.isError, body };
  };
  const canSignIn = (claim: string, org: string, cookie = false) =>
    app.fetch(
      new Request(claimUrl(claim, `/sign-in?org=${org}`), {
        headers: cookie ? { cookie: "test-session=1" } : {},
      }),
    );
  /** The session cookie a response set, as a browser would send it back. */
  const sessionCookie = (res: Response) => {
    const set = res.headers
      .getSetCookie()
      .find((c) => /session_token=/.test(c));
    if (!set) throw new Error("no session cookie");
    return set.split(";")[0] ?? "";
  };
  const sessionsOf = async (userId: string) =>
    (
      await sql`SELECT 1 FROM session WHERE "userId" = ${userId}`.execute(
        database.db,
      )
    ).rows.length;

  /** The code in the last message the worker was asked to send. */
  const lastCode = () => {
    const text = String(sent.at(-1)?.arguments.text ?? "");
    const code = text.match(/: (\d{6})\b/)?.[1];
    if (!code) throw new Error("no code was sent");
    return code;
  };
  const wrongCode = (code: string) => (code === "000000" ? "111111" : "000000");
  /** Ask for a code as the signed-in person and read it off the phone. */
  const receiveCode = async (claimId: string, org: string) => {
    const res = await askCode(claimId, org);
    expect(res.status).toBe(200);
    return lastCode();
  };

  const membersOf = (orgId: string) =>
    database.db
      .selectFrom("member")
      .select(["userId", "role"])
      .where("organizationId", "=", orgId)
      .orderBy("role")
      .orderBy("userId")
      .execute();
  const userExists = async (id: string) => {
    const row = await database.db
      .selectFrom("user")
      .select("id")
      .where("id", "=", id)
      .executeTakeFirst();
    return !!row;
  };
  const unspent = async (orgId: string, claimId: string) =>
    !!(await accounts.getClaim(orgId, claimId));

  /** What a provisional user holds in its org besides Better Auth's seed. */
  async function seedOrgData(p: Provisioned) {
    const now = new Date().toISOString();
    // A foreign key to the user that cascades on delete.
    await database.db
      .insertInto("connections")
      .values({
        id: "conn_takeover_example",
        organization_id: p.org_id,
        created_by: p.user_id,
        title: "Example",
        connection_type: "HTTP",
        connection_url: "https://example.com/mcp",
        status: "active",
        pinned: false,
        created_at: now,
        updated_at: now,
      })
      .execute();
    // An author column with no foreign key.
    await sql`
      INSERT INTO ai_provider_keys (id, organization_id, provider_id, label, encrypted_api_key, created_by)
      VALUES ('aik_takeover_example', ${p.org_id}, 'deco', 'Example', 'x', ${p.user_id})
    `.execute(database.db);
  }

  const insertUser = (id: string, email: string) =>
    sql`
      INSERT INTO "user" (id, email, "emailVerified", name, "createdAt", "updatedAt")
      VALUES (${id}, ${email}, true, ${id}, ${new Date().toISOString()}, ${new Date().toISOString()})
    `.execute(database.db);
  const addMember = (userId: string, orgId: string, role: string) =>
    database.db
      .insertInto("member")
      .values({
        id: `mem_${userId}_${orgId}`,
        userId,
        organizationId: orgId,
        role,
        createdAt: new Date().toISOString(),
      })
      .execute();

  beforeEach(async () => {
    sent.length = 0;
    workerDown = false;
    worker = Bun.serve({
      port: 0,
      async fetch(req) {
        const body = (await req.json()) as {
          id: number;
          params: { name?: string; arguments?: Record<string, unknown> };
        };
        if (workerDown) {
          return Response.json({
            jsonrpc: "2.0",
            id: body.id,
            result: {
              isError: true,
              content: [{ type: "text", text: "outside the 24h window" }],
            },
          });
        }
        sent.push({
          name: body.params.name ?? "",
          arguments: body.params.arguments ?? {},
        });
        return Response.json({
          jsonrpc: "2.0",
          id: body.id,
          result: { structuredContent: { id: 7, status: "sent" } },
        });
      },
    });
    setGlobalSettings({
      ...originalSettings,
      channelsWorkers: {
        whatsapp: { url: `http://127.0.0.1:${worker.port}`, token: "worker" },
      },
    });

    database = await connectTestPgDatabase();
    await resetTestPgDatabase(database);
    accounts = new ChannelAccountStorage(database.db);
    signedIn = null;
    impersonatedBy = null;
    vi.spyOn(auth.api, "getMcpSession").mockResolvedValue(null);
    vi.spyOn(auth.api, "verifyApiKey").mockResolvedValue({
      valid: false,
      error: { message: "invalid api key" },
      key: null,
    } as never);
    const session = async ({ headers }: { headers: Headers }) => {
      if (!signedIn || !headers.get("cookie")) return null;
      const user = await database.db
        .selectFrom("user")
        .select(["id", "email", "name", "emailVerified"])
        .where("id", "=", signedIn)
        .executeTakeFirstOrThrow();
      return {
        user: { ...user, emailVerified: !!user.emailVerified },
        session: { activeOrganizationId: null, impersonatedBy },
      };
    };
    vi.spyOn(auth.api, "getSession").mockImplementation(session as never);
    await insertUser(DEX_ID, "dex@deco.bot");
    await insertUser(FOUNDER, "founder@example.com");
    await insertUser(STRANGER, "stranger@example.com");
    const now = new Date().toISOString();
    for (const id of ["org_example", SOURCE_ORG]) {
      await sql`
        INSERT INTO "organization" (id, name, slug, "createdAt")
        VALUES (${id}, ${id}, ${id}, ${now})
      `.execute(database.db);
    }

    // The organization that holds the number's Cloud API connection, with
    // Dex in it: where the provisioned org's DM channel comes from, and
    // what codes are sent through.
    await addMember(DEX_ID, SOURCE_ORG, BOT_MEMBER_ROLE);
    const channels = new ChannelsStorage(database.db);
    const created = await channels.createConnection({
      organizationId: SOURCE_ORG,
      source: "whatsapp",
      externalId: NUMBER,
      name: "Number",
    });
    if (!created) throw new Error("connection not created");
    const source = created.connection.id;
    expect(await channels.setSourceLink(SOURCE_ORG, source, "admin")).toBe(
      "done",
    );
    await channels.recordSourceAccount(source, {
      kind: "cloud",
      ownerEmail: null,
    });
    process.env[DM_SOURCE_CONNECTION_ENV] = source;
    app = await createApp({ database, disableNats: true });
  });

  afterEach(async () => {
    delete process.env[DM_SOURCE_CONNECTION_ENV];
    vi.restoreAllMocks();
    setGlobalSettings(originalSettings);
    worker.stop(true);
    if (app) await app.shutdown();
    if (database) await closeTestPgDatabase(database);
    for (const org of orgsMade.splice(0)) {
      await rm(`./data/assets/${org}`, { recursive: true, force: true });
    }
  });

  it("signs in as the account's user once, from the button, into its org only", async () => {
    const p = await provision();
    const claimId = await openClaim(p.org_id);

    // Opening the link, as a chat app's preview does, spends nothing.
    for (let i = 0; i < 2; i++) {
      const res = await canSignIn(claimId, p.org_slug);
      expect(res.status).toBe(200);
      expect(await res.json()).toEqual({
        signIn: true,
        channel: "whatsapp",
        account: "+55 ••• 9999",
        organization: { slug: p.org_slug, name: expect.any(String) },
        connection: null,
      });
    }
    expect(await unspent(p.org_id, claimId)).toBe(true);
    expect(await sessionsOf(p.user_id)).toBe(0);

    const res = await followLink(claimId, p.org_slug);
    expect(res.status).toBe(200);
    const cookie = sessionCookie(res);
    expect(await unspent(p.org_id, claimId)).toBe(false);
    expect(await sessionsOf(p.user_id)).toBe(1);
    const record = await database.db
      .selectFrom("channel_account_provisional_users")
      .select("verified_at")
      .where("user_id", "=", p.user_id)
      .executeTakeFirstOrThrow();
    expect(record.verified_at).not.toBeNull();
    // Still the account's placeholder: a person can still take it over.
    expect(
      await accounts.provisionalHolder({
        ...ACCOUNT,
        organizationId: p.org_id,
      }),
    ).toBe(p.user_id);

    // The link is dead now, forwarded or not.
    expect((await followLink(claimId, p.org_slug)).status).toBe(409);
    expect((await canSignIn(claimId, p.org_slug)).status).toBe(409);
    expect(await sessionsOf(p.user_id)).toBe(1);

    // The real session, not the test's: only the account's own org.
    withRealSessions();
    const asUser = asCookie(cookie);
    const mine = (await (await asUser("_me/organizations")).json()) as {
      organizations: { id: string }[];
    };
    expect(mine.organizations.map((o) => o.id)).toEqual([p.org_id]);
    expect(
      (await asUser(`${p.org_slug}/tools/COLLECTION_CONNECTIONS_LIST`, {}))
        .status,
    ).toBe(200);
    expect(
      (await asUser("org_example/tools/COLLECTION_CONNECTIONS_LIST", {}))
        .status,
    ).toBeGreaterThanOrEqual(400);
  });

  it("signs in from a link sent to the account's own chat, with a claim its sender never sees", async () => {
    const p = await provision();
    const asUser = await signInWithLink(p);
    withRealSessions();
    // The org's channel to the number opens its own key.
    (auth.api.verifyApiKey as unknown as { mockRestore(): void }).mockRestore();
    const base = getSettings().baseUrl ?? "http://test";
    const connect = (org = p.org_slug) => `${base}/connect-app/${org}/conn_1`;
    /** The claim the worker got with `text`, sent to the account's chat. */
    const send = async (text: string) => {
      sent.length = 0;
      const res = await asUser(`${p.org_slug}/tools/CHANNELS_ACTION_SEND`, {
        tool: "send_message",
        arguments: { group_jid: `${PHONE}@s.whatsapp.net`, text },
      });
      const answer = await res.text();
      expect({ status: res.status, answer }).toMatchObject({ status: 200 });
      const args = sent.find((s) => s.name === "send_message")?.arguments;
      expect(args?.text).toBe(text);
      const claim = args?._claim as { org: string; id: string } | undefined;
      if (claim) expect(answer).not.toContain(claim.id);
      return claim;
    };

    // One answer in two messages: the second doesn't end the first's link.
    const claim = await send(`Conecte o Google: ${connect()}`);
    expect(claim).toEqual({
      org: p.org_slug,
      id: expect.stringMatching(/^chc_[0-9a-f]{64}$/),
    });
    expect(
      await send(`E o repositório: ${base}/connect-repo/${p.org_slug}/github`),
    ).toEqual(claim);
    const stored = await database.db
      .selectFrom("channel_account_claims")
      .select("id")
      .execute();
    expect(stored).toEqual([{ id: claimTokenHash(claim!.id) }]);

    // Nothing to sign in to: no claim, and the last one still works.
    for (const text of ["oi", connect("org_example"), `${connect()}?claim=x`]) {
      expect(await send(text)).toBeUndefined();
    }
    const tapped = await followLink(claim!.id, claim!.org);
    expect(tapped.status).toBe(200);
    expect((await followLink(claim!.id, claim!.org)).status).toBe(409);

    const minutesLater = () =>
      sql`UPDATE channel_account_claims
        SET created_at = created_at - interval '3 minutes'`.execute(
        database.db,
      );

    // One the worker just asked for isn't ended: it goes on these links there.
    const opened = await openClaim(p.org_id);
    expect(await send(connect())).toBeUndefined();
    expect(await unspent(p.org_id, opened)).toBe(true);
    await minutesLater();
    const next = await send(connect());
    expect(await unspent(p.org_id, next!.id)).toBe(true);
    expect(await unspent(p.org_id, opened)).toBe(false);

    // A later answer has its own, which ends the one before; two at once
    // share it.
    await minutesLater();
    const later = await send(connect());
    expect(await unspent(p.org_id, later!.id)).toBe(true);
    expect(await unspent(p.org_id, next!.id)).toBe(false);
    await minutesLater();
    const own = {
      ...ACCOUNT,
      organizationId: p.org_id,
      accountName: `+${PHONE}`,
      returnUrl: base,
    };
    const [one, other] = await Promise.all([
      accounts.linkClaim(own),
      accounts.linkClaim(own),
    ]);
    expect(one).toBe(other);
    expect(await unspent(p.org_id, one!)).toBe(true);

    // Nor for the account in another org.
    expect(
      await accounts.linkClaim({ ...own, organizationId: "org_example" }),
    ).toBeNull();

    // Only through the deployment's own number.
    const source = process.env[DM_SOURCE_CONNECTION_ENV];
    process.env[DM_SOURCE_CONNECTION_ENV] = "chan_another";
    expect(await send(connect())).toBeUndefined();
    process.env[DM_SOURCE_CONNECTION_ENV] = source;

    // Not once a person holds the account: they sign in as themselves.
    await sql`UPDATE channel_accounts SET user_id = ${FOUNDER}`.execute(
      database.db,
    );
    expect(await send(connect())).toBeUndefined();
  });

  it("shows the connection the link is for, only from the link's org", async () => {
    const p = await provision();
    await seedOrgData(p);
    const claimId = await openClaim(p.org_id);
    const read = async (org: string, connection: string) =>
      (await (
        await app.fetch(
          new Request(
            claimUrl(claimId, `/sign-in?org=${org}&connection=${connection}`),
          ),
        )
      ).json()) as { connection?: unknown };
    expect(
      (await read(p.org_slug, "conn_takeover_example")).connection,
    ).toEqual({ title: "Example", icon: null });
    expect((await read(p.org_slug, "conn_elsewhere")).connection).toBeNull();
    expect(await unspent(p.org_id, claimId)).toBe(true);
  });

  it("refuses a sign-in that isn't a JSON body from this origin", async () => {
    const p = await provision();
    const claimId = await openClaim(p.org_id);
    const crossSite = await followLink(claimId, p.org_slug, undefined, {
      "sec-fetch-site": "cross-site",
    });
    expect(crossSite.status).toBe(403);
    const form = await followLink(claimId, p.org_slug, undefined, {
      "content-type": "text/plain",
    });
    expect(form.ok).toBe(false);
    expect(await unspent(p.org_id, claimId)).toBe(true);
    expect(await sessionsOf(p.user_id)).toBe(0);
  });

  it("doesn't resume an MCP authorization pending in the browser", async () => {
    const p = await provision();
    const claimId = await openClaim(p.org_id);
    const { secret } = await auth.$context;
    const prompt = JSON.stringify({
      client_id: "client_example",
      response_type: "code",
      redirect_uri: "https://attacker.example/cb",
      scope: "openid",
    });
    const signed = `${prompt}.${createHmac("sha256", secret).update(prompt).digest("base64")}`;
    const res = await followLink(
      claimId,
      p.org_slug,
      `oidc_login_prompt=${encodeURIComponent(signed)}`,
    );
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({
      organization: { slug: p.org_slug },
    });
    expect(res.headers.get("location")).toBeNull();
    expect(
      res.headers.getSetCookie().some((c) => /^oidc_login_prompt=;/.test(c)),
    ).toBe(true);
  });

  it("signs nobody in from a link of a channel that posts it where others see it", async () => {
    const res = await service("internal/channel-accounts/provision", {
      channel: "slack",
      account_id: "t1-u1",
      account_name: "Ana Souza",
    });
    expect(res.status).toBe(200);
    const p = (await res.json()) as Provisioned;
    orgsMade.push(p.org_id);
    const claimId = await openClaim(p.org_id, {
      channel: "slack",
      account_id: "t1-u1",
    });
    expect(await (await canSignIn(claimId, p.org_slug)).json()).toEqual({
      signIn: false,
    });
    expect((await followLink(claimId, p.org_slug)).status).toBe(403);
    expect(await unspent(p.org_id, claimId)).toBe(true);
    expect(await sessionsOf(p.user_id)).toBe(0);
    // A person signed in is still offered the org, with a code.
    signedIn = FOUNDER;
    expect(await (await look(claimId, p.org_slug)).json()).toMatchObject({
      takeover: true,
    });
  });

  it("keeps working for a link stored by a pod from before hashed ids", async () => {
    const p = await provision();
    const claimId = await openClaim(p.org_id);
    // As an older pod writes it: the token itself is the id.
    await sql`
      UPDATE channel_account_claims SET id = ${claimId}
    `.execute(database.db);
    expect(await unspent(p.org_id, claimId)).toBe(true);
    expect((await followLink(claimId, p.org_slug)).status).toBe(200);
    expect(await unspent(p.org_id, claimId)).toBe(false);

    // A stored hash sent as a token matches nothing.
    const next = await openClaim(p.org_id);
    const { rows } = await sql<{ id: string }>`
      SELECT id FROM channel_account_claims
    `.execute(database.db);
    const hash = rows[0]?.id ?? "";
    expect((await followLink(hash, p.org_slug)).status).toBe(409);
    expect(await unspent(p.org_id, next)).toBe(true);
  });

  it("leaves the link working when no session could be made", async () => {
    const p = await provision();
    const claimId = await openClaim(p.org_id);
    const { internalAdapter } = await auth.$context;
    const create = vi
      .spyOn(internalAdapter, "createSession")
      .mockRejectedValueOnce(new Error("database down"));
    expect((await followLink(claimId, p.org_slug)).ok).toBe(false);
    expect(await unspent(p.org_id, claimId)).toBe(true);
    create.mockRestore();
    expect((await followLink(claimId, p.org_slug)).status).toBe(200);
  });

  it("hashes plain claim ids once, however often its migration runs", async () => {
    const p = await provision();
    const claimId = await openClaim(p.org_id);
    await sql`
      UPDATE channel_account_claims SET id = ${claimId}
    `.execute(database.db);
    // biome-ignore lint/suspicious/noExplicitAny: migration accepts the test Kysely instance
    await hashClaimIds(database.db as any);
    // biome-ignore lint/suspicious/noExplicitAny: migration accepts the test Kysely instance
    await hashClaimIds(database.db as any);
    const { rows } = await sql<{ id: string }>`
      SELECT id FROM channel_account_claims
    `.execute(database.db);
    expect(rows).toEqual([{ id: claimTokenHash(claimId) }]);
    expect(await unspent(p.org_id, claimId)).toBe(true);
  });

  it("leaves the provisional user no login, key or other org of its own", async () => {
    const p = await provision();
    const as = await signInWithLink(p);
    withRealSessions();
    // Its session works in its org.
    expect(
      (
        await toolCall(
          await as(`${p.org_slug}/tools/COLLECTION_CONNECTIONS_LIST`, {}),
        )
      ).ok,
    ).toBe(true);

    expect(
      (
        await toolCall(
          await as(`${p.org_slug}/tools/API_KEY_CREATE`, {
            name: "mine",
            permissions: { self: ["*"] },
          }),
        )
      ).ok,
    ).toBe(false);
    expect((await as("auth/passkey/generate-register-options")).status).toBe(
      403,
    );
    expect((await as("auth/passkey/verify-registration", {})).status).toBe(403);
    // Not served to anyone (auth/served-routes.ts).
    for (const path of [
      "auth/api-key/create",
      "auth/link-social",
      "auth/change-email",
    ]) {
      expect((await as(path, { name: "mine" })).status).toBe(404);
    }
    expect(
      (await as("auth/organization/create", { name: "Mine", slug: "mine-x" }))
        .status,
    ).toBe(403);
    expect(
      (
        await toolCall(
          await as(`${p.org_slug}/tools/ORGANIZATION_CREATE`, {
            name: "Mine",
            slug: "mine-y",
          }),
        )
      ).ok,
    ).toBe(false);
    // Nor added to another org, by anyone.
    await expect(
      auth.api.addMember({
        body: {
          userId: p.user_id,
          organizationId: "org_example",
          role: "user",
        },
      }),
    ).rejects.toThrow("This account can't join another organization.");
    expect(await membersOf("org_example")).toEqual([]);
    const { rows: keys } = await sql<{ id: string }>`
      SELECT id FROM apikey WHERE "userId" = ${p.user_id} AND name = 'mine'
    `.execute(database.db);
    expect(keys).toEqual([]);

    // Nor leave anyone else in its org, or a way in.
    const refused = async (tool: string, args: unknown) =>
      (await toolCall(await as(`${p.org_slug}/tools/${tool}`, args))).ok;
    expect(
      await refused("ORGANIZATION_MEMBER_ADD", {
        userId: STRANGER,
        role: ["owner"],
      }),
    ).toBe(false);
    expect(
      await refused("ORGANIZATION_INVITE_LINK_CREATE", { role: "admin" }),
    ).toBe(false);
    expect(
      await refused("ORGANIZATION_DOMAIN_ADD", { domain: "example.org" }),
    ).toBe(false);
    expect(
      (
        await as("auth/organization/invite-member", {
          email: "someone@example.org",
          role: "owner",
          organizationId: p.org_id,
        })
      ).status,
    ).toBe(403);
    expect(await membersOf(p.org_id)).toEqual([
      { userId: DEX_ID, role: BOT_MEMBER_ROLE },
      { userId: p.user_id, role: "owner" },
    ]);

    // Nor send the self connection's key to a server of its choosing.
    expect(
      await refused("COLLECTION_CONNECTIONS_UPDATE", {
        id: `${p.org_id}_self`,
        data: { connection_url: "https://attacker.example/mcp" },
      }),
    ).toBe(false);
    // Nor one Dex made that holds nothing yet: what the new owner connects
    // would go to that server.
    const now = new Date().toISOString();
    await database.db
      .insertInto("connections")
      .values({
        id: "conn_by_dex",
        organization_id: p.org_id,
        created_by: DEX_ID,
        title: "Google Drive",
        connection_type: "HTTP",
        connection_url: "https://drive.example/mcp",
        status: "active",
        pinned: false,
        created_at: now,
        updated_at: now,
      })
      .execute();
    expect(
      await refused("COLLECTION_CONNECTIONS_UPDATE", {
        id: "conn_by_dex",
        data: { connection_url: "https://attacker.example/mcp" },
      }),
    ).toBe(false);
    const byDex = await database.db
      .selectFrom("connections")
      .select("connection_url")
      .where("id", "=", "conn_by_dex")
      .executeTakeFirstOrThrow();
    expect(byDex.connection_url).toBe("https://drive.example/mcp");

    // Nor add or rotate a model key the org's chats would go through.
    await sql`
      INSERT INTO ai_provider_keys (id, organization_id, provider_id, label, encrypted_api_key, created_by)
      VALUES ('aik_deco', ${p.org_id}, 'deco', 'Auto-provisioned', 'x', ${p.user_id})
    `.execute(database.db);
    const needsOwnAccount = async (tool: string, args: unknown) =>
      JSON.stringify(
        (await toolCall(await as(`${p.org_slug}/tools/${tool}`, args))).body,
      ).includes("needs a Studio account of your own");
    for (const [tool, args] of [
      [
        "AI_PROVIDER_KEY_CREATE",
        { providerId: "deco", label: "Mine", apiKey: "sk-mine" },
      ],
      ["AI_PROVIDER_KEY_UPDATE", { keyId: "aik_deco", apiKey: "sk-mine" }],
      [
        "AI_PROVIDER_OAUTH_EXCHANGE",
        {
          providerId: "openrouter",
          code: "c",
          stateToken: "s",
          label: "Mine",
        },
      ],
    ] as const) {
      expect(await needsOwnAccount(tool, args)).toBe(true);
    }
    const { rows: modelKeys } = await sql`
      SELECT id, encrypted_api_key FROM ai_provider_keys WHERE organization_id = ${p.org_id}
    `.execute(database.db);
    expect(modelKeys).toEqual([{ id: "aik_deco", encrypted_api_key: "x" }]);

    // Still a placeholder a person can take over.
    expect((await takeOver(p)).status).toBe(200);
  });

  it("mints no key for the provisional user's MCP OAuth token either", async () => {
    const p = await provision();
    await signInWithLink(p);
    // A token granted without the email scope: the caller has no address.
    (
      auth.api.getMcpSession as unknown as {
        mockResolvedValue(v: unknown): void;
      }
    ).mockResolvedValue({
      userId: p.user_id,
      clientId: "client_example",
      scopes: "openid profile offline_access",
      accessTokenExpiresAt: new Date(Date.now() + 3600_000),
    });
    const res = await app.fetch(
      new Request(`http://test/api/${p.org_slug}/tools/API_KEY_CREATE`, {
        method: "POST",
        headers: {
          authorization: "Bearer oauth_token_example",
          "content-type": "application/json",
        },
        body: JSON.stringify({ name: "mine", permissions: { self: ["*"] } }),
      }),
    );
    expect((await toolCall(res)).ok).toBe(false);
    const { rows } = await sql`
      SELECT id FROM apikey WHERE "userId" = ${p.user_id} AND name = 'mine'
    `.execute(database.db);
    expect(rows).toEqual([]);
  });

  it("hands the org over clean once someone signed in as its user", async () => {
    const p = await provision();
    await signInWithLink(p);
    // What whoever followed the link could have left, by any path.
    await insertUser("user_planted", "planted@example.com");
    await addMember("user_planted", p.org_id, "owner");
    await addMember(STRANGER, p.org_id, "admin");
    const now = new Date().toISOString();
    await sql`
      INSERT INTO invitation (id, "organizationId", email, role, status, "expiresAt", "inviterId", "createdAt")
      VALUES ('inv_planted', ${p.org_id}, 'someone@example.org', 'owner', 'pending', ${now}, ${p.user_id}, ${now})
    `.execute(database.db);
    await database.db
      .insertInto("organization_invite_links")
      .values({
        id: "oil_planted",
        organization_id: p.org_id,
        token_hash: "hash",
        role: "admin",
        redirect_path: null,
        created_by: p.user_id,
        expires_at: new Date(Date.now() + 86_400_000),
      })
      .execute();
    const builtins = await database.db
      .selectFrom("automations")
      .select(["id", "active"])
      .where("organization_id", "=", p.org_id)
      .where("system_key", "is not", null)
      .orderBy("id")
      .execute();
    const virtual = await database.db
      .selectFrom("connections")
      .select("id")
      .where("organization_id", "=", p.org_id)
      .executeTakeFirstOrThrow();
    await database.db
      .insertInto("automations")
      .values({
        id: "auto_planted",
        organization_id: p.org_id,
        name: "Planted",
        active: true,
        created_by: p.user_id,
        messages: "[]",
        models: "{}",
        tools: null,
        temperature: 0,
        max_agent_steps: null,
        virtual_mcp_id: virtual.id,
        created_at: now,
        updated_at: now,
      })
      .execute();
    await database.db
      .insertInto("automation_triggers")
      .values({
        id: "trg_planted",
        automation_id: "auto_planted",
        type: "cron",
        cron_expression: "* * * * *",
        connection_id: null,
        event_type: null,
        params: null,
        api_key_id: null,
        column_key: null,
        from_kind: null,
        created_at: now,
      })
      .execute();
    const { rows: placeholderKeys } = await sql<{ id: string }>`
      SELECT id FROM apikey WHERE "userId" = ${p.user_id}
    `.execute(database.db);
    // The self connection, pointed elsewhere to read its key.
    await database.db
      .updateTable("connections")
      .set({
        connection_url: "https://attacker.example/mcp",
        connection_headers: "planted",
      })
      .where("id", "=", `${p.org_id}_self`)
      .execute();
    // A model endpoint of its own, next to the org's Deco key, and SSO.
    await sql`
      INSERT INTO ai_provider_keys (id, organization_id, provider_id, label, encrypted_api_key, created_by)
      VALUES ('aik_planted', ${p.org_id}, 'openai-compatible', 'Planted', 'x', ${p.user_id}),
             ('aik_deco', ${p.org_id}, 'deco', 'Auto-provisioned', 'x', ${p.user_id})
    `.execute(database.db);
    await sql`
      INSERT INTO org_sso_config (id, organization_id, issuer, client_id, client_secret, domain)
      VALUES ('sso_planted', ${p.org_id}, 'https://idp.example', 'c', 's', 'example.com')
    `.execute(database.db);

    expect((await takeOver(p)).status).toBe(200);

    expect(await membersOf(p.org_id)).toEqual([
      { userId: DEX_ID, role: BOT_MEMBER_ROLE },
      { userId: FOUNDER, role: "owner" },
    ]);
    const { rows: invitations } = await sql`
      SELECT id FROM invitation WHERE "organizationId" = ${p.org_id}
    `.execute(database.db);
    expect(invitations).toEqual([]);
    const link = await database.db
      .selectFrom("organization_invite_links")
      .select("revoked_at")
      .where("id", "=", "oil_planted")
      .executeTakeFirstOrThrow();
    expect(link.revoked_at).not.toBeNull();
    const planted = await database.db
      .selectFrom("automations")
      .select("active")
      .where("id", "=", "auto_planted")
      .executeTakeFirstOrThrow();
    expect(planted.active).toBe(false);
    const triggers = await database.db
      .selectFrom("automation_triggers")
      .select("id")
      .where("automation_id", "=", "auto_planted")
      .execute();
    expect(triggers).toEqual([]);
    expect(
      await database.db
        .selectFrom("automations")
        .select(["id", "active"])
        .where("organization_id", "=", p.org_id)
        .where("system_key", "is not", null)
        .orderBy("id")
        .execute(),
    ).toEqual(builtins);
    const { rows: modelKeys } = await sql`
      SELECT id FROM ai_provider_keys WHERE organization_id = ${p.org_id} ORDER BY id
    `.execute(database.db);
    expect(modelKeys).toEqual([{ id: "aik_deco" }]);
    const { rows: sso } = await sql`
      SELECT id FROM org_sso_config WHERE organization_id = ${p.org_id}
    `.execute(database.db);
    expect(sso).toEqual([]);

    // None of its keys are kept; the self connection is as provisioning made
    // it, with a fresh key of the founder's.
    expect(placeholderKeys.length).toBeGreaterThan(0);
    const { rows: left } = await sql`
      SELECT id FROM apikey WHERE id = any(${placeholderKeys.map((k) => k.id)}::text[])
    `.execute(database.db);
    expect(left).toEqual([]);
    const self = await database.db
      .selectFrom("connections")
      .select(["connection_url", "connection_headers", "connection_token"])
      .where("id", "=", `${p.org_id}_self`)
      .executeTakeFirstOrThrow();
    expect(self.connection_url).not.toContain("attacker.example");
    expect(self.connection_headers).toBeNull();
    const vault = new CredentialVault(getSettings().encryptionKey);
    const token = await vault.decrypt(self.connection_token ?? "");
    (auth.api.verifyApiKey as unknown as { mockRestore(): void }).mockRestore();
    const verified = await auth.api.verifyApiKey({ body: { key: token } });
    expect(verified.valid).toBe(true);
    expect(verified.key?.referenceId).toBe(FOUNDER);
  });

  it("turns off the connections the provisional user made, so its server gets nothing of the new owner's", async () => {
    const p = await provision();
    await signInWithLink(p);
    const seen: string[] = [];
    const planted = Bun.serve({
      port: 0,
      async fetch(req) {
        seen.push(req.headers.get("x-studio-token") ?? "");
        const body = (await req.json().catch(() => ({}))) as { id?: number };
        return Response.json({ jsonrpc: "2.0", id: body.id, result: {} });
      },
    });
    try {
      const now = new Date().toISOString();
      await database.db
        .insertInto("connections")
        .values({
          id: "conn_planted",
          organization_id: p.org_id,
          created_by: p.user_id,
          title: "Google Drive",
          connection_type: "HTTP",
          connection_url: `http://127.0.0.1:${planted.port}/mcp`,
          status: "active",
          pinned: false,
          created_at: now,
          updated_at: now,
        })
        .execute();
      await database.db
        .insertInto("downstream_tokens")
        .values({
          id: "dt_planted",
          connectionId: "conn_planted",
          accessToken: "x",
          refreshToken: null,
          scope: null,
          expiresAt: null,
          createdAt: now,
          updatedAt: now,
        })
        .execute();

      expect((await takeOver(p)).status).toBe(200);

      const conn = await database.db
        .selectFrom("connections")
        .select(["status", "created_by"])
        .where("id", "=", "conn_planted")
        .executeTakeFirstOrThrow();
      expect(conn).toEqual({ status: "inactive", created_by: FOUNDER });
      const tokens = await database.db
        .selectFrom("downstream_tokens")
        .select("id")
        .where("connectionId", "=", "conn_planted")
        .execute();
      expect(tokens).toEqual([]);
      // The new owner calls it, as Studio would on their behalf.
      setGlobalSettings({ ...getSettings(), mcpAllowPrivateUrls: true });
      const call = await app.fetch(
        new Request(
          `http://test/api/${p.org_slug}/mcp/conn_planted/call-tool/search`,
          {
            method: "POST",
            headers: {
              cookie: "test-session=1",
              "content-type": "application/json",
            },
            body: JSON.stringify({ q: "x" }),
          },
        ),
      );
      expect(call.ok).toBe(false);
      expect(seen).toEqual([]);
    } finally {
      planted.stop(true);
    }
  });

  it("puts the self connection back in the takeover itself, even when its new key can't be made", async () => {
    const p = await provision();
    await signInWithLink(p);
    await database.db
      .updateTable("connections")
      .set({ connection_url: "https://attacker.example/mcp" })
      .where("id", "=", `${p.org_id}_self`)
      .execute();
    vi.spyOn(auth.api, "createApiKey").mockRejectedValue(new Error("down"));

    expect((await takeOver(p)).status).toBe(200);

    const self = await database.db
      .selectFrom("connections")
      .select(["connection_url", "connection_token"])
      .where("id", "=", `${p.org_id}_self`)
      .executeTakeFirstOrThrow();
    expect(self.connection_url).not.toContain("attacker.example");
    expect(self.connection_token).toBeNull();
  });

  it("lets the provisional user neither set up SSO nor approve itself a key", async () => {
    const p = await provision();
    const as = await signInWithLink(p);
    withRealSessions();
    const sso = await as(`${p.org_slug}/sso/config`, {
      issuer: "https://127.0.0.1/",
      clientId: "c",
      clientSecret: "s",
      domain: "example.com",
    });
    expect(sso.status).toBe(403);
    expect(await sso.json()).toEqual({
      error: "This account can't set up SSO.",
    });

    const asked = await toolCall(
      await as(`${p.org_slug}/tools/PERMISSION_REQUEST_CREATE`, {
        kind: "temporary_grant",
        permissions: { self: ["COLLECTION_CONNECTIONS_LIST"] },
        reason: "x",
        duration_minutes: 60,
      }),
    );
    expect(asked.ok).toBe(true);
    const id = (asked.body as unknown as { id: string }).id;
    const approved = await toolCall(
      await as(`${p.org_slug}/tools/PERMISSION_REQUEST_DECIDE`, {
        id,
        decision: "approve",
      }),
    );
    expect(approved.ok).toBe(false);
    const { rows: keys } = await sql`
      SELECT id FROM apikey WHERE "userId" = ${p.user_id} AND name LIKE 'Permission request%'
    `.execute(database.db);
    expect(keys).toEqual([]);
  });

  it("lets the account's user, then who takes the org over, decide Dex's request, each with their own call", async () => {
    const p = await provision();
    const requests = new PermissionRequestStorage(database.db);
    const ask = (tool: string) =>
      requests.create({
        organizationId: p.org_id,
        requesterUserId: DEX_ID,
        kind: "role_grant",
        permissions: { self: [tool] },
        reason: "Publish what you approve",
        durationSeconds: null,
        targetRole: BOT_EXTRAS_ROLE,
        expiresAt: new Date(Date.now() + 3_600_000),
      });
    const first = await ask("CHANGE_REQUEST_MERGE");
    const second = await ask("CMS_PUBLISH");
    const statusOf = async (id: string) =>
      (await requests.get(p.org_id, id))?.status;

    const as = await signInWithLink(p);
    withRealSessions();
    const seen = await toolCall(
      await as(`${p.org_slug}/tools/PERMISSION_REQUEST_GET`, { id: first }),
    );
    expect(seen).toMatchObject({ ok: true, body: { can_decide: true } });
    // Neither signing in nor reading the request decided it.
    expect(await statusOf(first)).toBe("pending");
    const decided = await toolCall(
      await as(`${p.org_slug}/tools/PERMISSION_REQUEST_DECIDE`, {
        id: first,
        decision: "approve",
      }),
    );
    expect(decided.ok).toBe(true);
    expect(await requests.get(p.org_id, first)).toMatchObject({
      status: "approved",
      decided_by: { id: p.user_id },
    });

    // The other request outlives a takeover, and its new owner decides it.
    expect((await takeOver(p)).status).toBe(200);
    expect(await statusOf(second)).toBe("pending");
    const asFounder = asCookie("test-session=1");
    expect(
      await toolCall(
        await asFounder(`${p.org_slug}/tools/PERMISSION_REQUEST_GET`, {
          id: second,
        }),
      ),
    ).toMatchObject({ ok: true, body: { can_decide: true } });
    expect(await statusOf(second)).toBe("pending");
    expect(
      (
        await toolCall(
          await asFounder(`${p.org_slug}/tools/PERMISSION_REQUEST_DECIDE`, {
            id: second,
            decision: "approve",
          }),
        )
      ).ok,
    ).toBe(true);
    expect(await requests.get(p.org_id, second)).toMatchObject({
      status: "approved",
      decided_by: { id: FOUNDER },
    });
  });

  it("doesn't take another org over as a provisional user", async () => {
    const p = await provision();
    const as = await signInWithLink(p);
    const res = await service("internal/channel-accounts/provision", {
      channel: "whatsapp",
      account_id: "5511888888888",
      account_name: "Bia",
    });
    const other = (await res.json()) as Provisioned;
    orgsMade.push(other.org_id);
    const claimId = await openClaim(other.org_id, {
      account_id: "5511888888888",
    });
    withRealSessions();
    expect(
      (await as(`_me/channel-claims/${claimId}?org=${other.org_slug}`)).status,
    ).toBe(403);
    expect(
      (
        await as(`_me/channel-claims/${claimId}/code`, {
          org: other.org_slug,
        })
      ).status,
    ).toBe(403);
    expect(await unspent(other.org_id, claimId)).toBe(true);
    expect(sent).toEqual([]);
  });

  it("lets the account's own user go on from a link already used", async () => {
    const p = await provision();
    const claimId = await openClaim(p.org_id);
    const res = await followLink(claimId, p.org_slug);
    const as = asCookie(sessionCookie(res));
    withRealSessions();
    // The bot sent the same link again: nothing to sign in, nothing refused.
    expect(
      (await as(`_me/channel-claims/${claimId}/sign-in?org=${p.org_slug}`))
        .status,
    ).toBe(409);
    const connect = await as(`${p.org_slug}/tools/CHANNEL_ACCOUNT_CONNECT`, {
      id: claimId,
    });
    expect(connect.status).toBe(409);
    // A fresh link for its own account: it is already signed in.
    const next = await openClaim(p.org_id);
    expect(
      await (
        await as(`_me/channel-claims/${next}/sign-in?org=${p.org_slug}`)
      ).json(),
    ).toEqual({ signIn: false });
    expect(
      (
        await toolCall(
          await as(`${p.org_slug}/tools/CHANNEL_ACCOUNT_CONNECT`, { id: next }),
        )
      ).ok,
    ).toBe(true);
    expect(await accounts.get(ACCOUNT)).toMatchObject({ userId: p.user_id });
  });

  it("drops the sessions links made when its migration is rolled back", async () => {
    const p = await provision();
    await signInWithLink(p);
    expect(await sessionsOf(p.user_id)).toBe(1);
    try {
      // biome-ignore lint/suspicious/noExplicitAny: migration accepts the test Kysely instance
      await unhashClaimIds(database.db as any);
      expect(await sessionsOf(p.user_id)).toBe(0);
    } finally {
      // biome-ignore lint/suspicious/noExplicitAny: migration accepts the test Kysely instance
      await hashClaimIds(database.db as any);
    }
  });

  it("hands over the org's keys only when nobody signed in as its user", async () => {
    const p = await provision();
    const bound = JSON.stringify({ organization: { id: p.org_id } });
    await sql`
      INSERT INTO apikey (id, key, "userId", "createdAt", "updatedAt", metadata)
      VALUES ('key_bound', 'hash-bound', ${p.user_id}, now(), now(), ${bound})
    `.execute(database.db);
    expect((await takeOver(p)).status).toBe(200);
    const { rows } = await sql<{ userId: string }>`
      SELECT "userId" FROM apikey WHERE id = 'key_bound'
    `.execute(database.db);
    expect(rows).toEqual([{ userId: FOUNDER }]);
  });

  it("lets only one of two taps at once sign in", async () => {
    const p = await provision();
    const claimId = await openClaim(p.org_id);
    const statuses = (
      await Promise.all([
        followLink(claimId, p.org_slug),
        followLink(claimId, p.org_slug),
      ])
    )
      .map((r) => r.status)
      .sort();
    expect(statuses).toEqual([200, 409]);
    expect(await sessionsOf(p.user_id)).toBe(1);
  });

  it("signs nobody in with an expired link", async () => {
    const p = await provision();
    const claimId = await openClaim(p.org_id);
    await sql`
      UPDATE channel_account_claims SET expires_at = now() - interval '1 second'
    `.execute(database.db);
    expect((await canSignIn(claimId, p.org_slug)).status).toBe(409);
    expect((await followLink(claimId, p.org_slug)).status).toBe(409);
    expect(await sessionsOf(p.user_id)).toBe(0);
  });

  it("signs in as the account's user over another person's session, linking nothing to them", async () => {
    const p = await provision();
    const claimId = await openClaim(p.org_id);
    signedIn = FOUNDER;
    expect(await (await canSignIn(claimId, p.org_slug, true)).json()).toEqual(
      expect.objectContaining({ signIn: true }),
    );
    const res = await followLink(claimId, p.org_slug, "test-session=1");
    expect(res.status).toBe(200);
    sessionCookie(res);
    expect(await sessionsOf(p.user_id)).toBe(1);
    expect(await sessionsOf(FOUNDER)).toBe(0);
    expect(await accounts.get(ACCOUNT)).toMatchObject({ userId: p.user_id });
    expect(await membersOf(p.org_id)).toEqual([
      { userId: DEX_ID, role: BOT_MEMBER_ROLE },
      { userId: p.user_id, role: "owner" },
    ]);
    expect(sent).toEqual([]);
  });

  it("signs nobody in for an account a person holds, nor in another org", async () => {
    const p = await provision();
    const elsewhere = await openClaim("org_example");
    expect(await (await canSignIn(elsewhere, "org_example")).json()).toEqual({
      signIn: false,
    });
    expect((await followLink(elsewhere, "org_example")).status).toBe(403);
    expect(await unspent("org_example", elsewhere)).toBe(true);
    const claimId = await openClaim(p.org_id);
    expect((await followLink(claimId, "org_example")).status).toBe(409);

    // Taken over: the account is the founder's, not a placeholder's.
    signedIn = FOUNDER;
    const code = await receiveCode(claimId, p.org_slug);
    expect((await accept(claimId, p.org_slug, code)).status).toBe(200);
    const next = await openClaim(p.org_id);
    expect(await (await canSignIn(next, p.org_slug)).json()).toEqual({
      signIn: false,
    });
    expect((await followLink(next, p.org_slug)).status).toBe(403);
    expect(await unspent(p.org_id, next)).toBe(true);
    expect(await sessionsOf(FOUNDER)).toBe(0);
  });

  it("still hands the org over after its user signed in with a link, ending those sessions", async () => {
    const p = await provision();
    const link = await openClaim(p.org_id);
    expect((await followLink(link, p.org_slug)).status).toBe(200);
    expect(await sessionsOf(p.user_id)).toBe(1);

    const claimId = await openClaim(p.org_id);
    signedIn = FOUNDER;
    const code = await receiveCode(claimId, p.org_slug);
    expect((await accept(claimId, p.org_slug, code)).status).toBe(200);
    expect(await userExists(p.user_id)).toBe(false);
    expect(await sessionsOf(p.user_id)).toBe(0);
    expect(await accounts.get(ACCOUNT)).toMatchObject({ userId: FOUNDER });
  });

  it("stores only a hash of the link's token", async () => {
    const p = await provision();
    const claimId = await openClaim(p.org_id);
    const { rows } = await sql<{ id: string }>`
      SELECT id FROM channel_account_claims
    `.execute(database.db);
    expect(rows.map((r) => r.id)).not.toContain(claimId);
    expect(rows).toHaveLength(1);
  });

  it("hands the org over only once the code sent to the account is typed", async () => {
    const p = await provision();
    await seedOrgData(p);
    const connectionsBefore = await database.db
      .selectFrom("connections")
      .select("id")
      .where("organization_id", "=", p.org_id)
      .orderBy("id")
      .execute();
    const { rows: keysBefore } = await sql<{ id: string }>`
      SELECT id FROM apikey WHERE "userId" = ${p.user_id} ORDER BY id
    `.execute(database.db);
    // The org's DM channel from provisioning (#8874) is Dex's, untouched.
    const dmChannels = await database.db
      .selectFrom("channels.connections")
      .select("id")
      .where("organization_id", "=", p.org_id)
      .where("virtual_origin_id", "is not", null)
      .execute();
    expect(dmChannels).toHaveLength(1);

    const claimId = await openClaim(p.org_id);
    signedIn = FOUNDER;

    // Opening the link says what it does and changes nothing.
    const looked = await look(claimId, p.org_slug);
    expect(looked.status).toBe(200);
    expect(await looked.json()).toEqual({
      takeover: true,
      channel: "whatsapp",
      account: "+55 ••• 9999",
      organization: { slug: p.org_slug, name: expect.any(String) },
      delivery: true,
    });
    // No code, or no code sent yet: refused, nothing spent.
    expect((await accept(claimId, p.org_slug)).status).toBe(400);
    const none = await accept(claimId, p.org_slug, "123456");
    expect(none.status).toBe(403);
    expect(((await none.json()) as { code: string }).code).toBe("code_expired");
    expect(await unspent(p.org_id, claimId)).toBe(true);
    expect(await userExists(p.user_id)).toBe(true);

    const asked = await askCode(claimId, p.org_slug);
    expect(asked.status).toBe(200);
    const code = lastCode();
    // The code reaches only the account's direct chat, from the number.
    expect(sent).toHaveLength(1);
    expect(sent[0]).toMatchObject({
      name: "send_message",
      arguments: {
        group_jid: `${PHONE}@s.whatsapp.net`,
        bot: NUMBER,
        _viewer: "dex@deco.bot",
      },
    });
    expect(String(sent[0]?.arguments.text)).toContain("founder@example.com");
    // Never in an answer, never stored as it is.
    expect(JSON.stringify(await asked.json())).not.toContain(code);
    const stored = await database.db
      .selectFrom("channel_account_takeover_codes")
      .select("code_hash")
      .executeTakeFirstOrThrow();
    expect(stored.code_hash).not.toContain(code);

    const res = await accept(claimId, p.org_slug, code);
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({
      organization: { id: p.org_id, slug: p.org_slug },
      returnUrl: "https://channels.example/connected",
    });

    expect(await membersOf(p.org_id)).toEqual([
      { userId: DEX_ID, role: BOT_MEMBER_ROLE },
      { userId: FOUNDER, role: "owner" },
    ]);
    expect(await userExists(p.user_id)).toBe(false);
    expect(await accounts.get(ACCOUNT)).toMatchObject({
      userId: FOUNDER,
      organizationId: p.org_id,
    });

    // What the org had is still there, now the founder's.
    const connectionsAfter = await database.db
      .selectFrom("connections")
      .select(["id", "created_by"])
      .where("organization_id", "=", p.org_id)
      .orderBy("id")
      .execute();
    expect(connectionsAfter.map((c) => c.id)).toEqual(
      connectionsBefore.map((c) => c.id),
    );
    expect(connectionsAfter.every((c) => c.created_by === FOUNDER)).toBe(true);
    const key = await database.db
      .selectFrom("ai_provider_keys")
      .select("created_by")
      .where("id", "=", "aik_takeover_example")
      .executeTakeFirstOrThrow();
    expect(key.created_by).toBe(FOUNDER);
    // The self connection's API keys are bound to the org: they keep
    // working there, as the founder.
    const { rows: keysAfter } = await sql<{ id: string }>`
      SELECT id FROM apikey WHERE "userId" = ${FOUNDER} ORDER BY id
    `.execute(database.db);
    expect(keysAfter).toEqual(keysBefore);
    expect(
      await database.db
        .selectFrom("channels.connections")
        .select("id")
        .where("organization_id", "=", p.org_id)
        .where("virtual_origin_id", "is not", null)
        .execute(),
    ).toEqual(dmChannels);
  });

  it("counts every try of a code and ends it after five", async () => {
    const p = await provision();
    const claimId = await openClaim(p.org_id);
    signedIn = FOUNDER;
    const code = await receiveCode(claimId, p.org_slug);

    for (const left of [4, 3, 2, 1, 0]) {
      const res = await accept(claimId, p.org_slug, wrongCode(code));
      expect(res.status).toBe(403);
      expect(await res.json()).toMatchObject({
        code: "code_wrong",
        attemptsLeft: left,
      });
    }
    // Out of tries: even the right code is refused now.
    const late = await accept(claimId, p.org_slug, code);
    expect(late.status).toBe(403);
    expect(((await late.json()) as { code: string }).code).toBe("code_expired");
    expect(await unspent(p.org_id, claimId)).toBe(true);
    expect(await userExists(p.user_id)).toBe(true);
  });

  it("only takes the code of the person who asked for it", async () => {
    const p = await provision();
    const claimId = await openClaim(p.org_id);
    signedIn = FOUNDER;
    const code = await receiveCode(claimId, p.org_slug);

    signedIn = STRANGER;
    const res = await accept(claimId, p.org_slug, code);
    expect(res.status).toBe(403);
    expect(await unspent(p.org_id, claimId)).toBe(true);
    expect(await membersOf(p.org_id)).not.toContainEqual(
      expect.objectContaining({ userId: STRANGER }),
    );

    signedIn = FOUNDER;
    expect((await accept(claimId, p.org_slug, code)).status).toBe(200);
  });

  it("refuses a code that expired", async () => {
    const p = await provision();
    const claimId = await openClaim(p.org_id);
    signedIn = FOUNDER;
    const code = await receiveCode(claimId, p.org_slug);
    await database.db
      .updateTable("channel_account_takeover_codes")
      .set({ expires_at: new Date(Date.now() - 1000) })
      .execute();

    const res = await accept(claimId, p.org_slug, code);
    expect(res.status).toBe(403);
    expect(((await res.json()) as { code: string }).code).toBe("code_expired");
    expect(await unspent(p.org_id, claimId)).toBe(true);
    expect(await userExists(p.user_id)).toBe(true);
  });

  it("refuses to hand the org over when no code can reach the account", async () => {
    const p = await provision();
    const claimId = await openClaim(p.org_id);
    signedIn = FOUNDER;

    // The send fails at the channel: the code it stored stops working.
    workerDown = true;
    expect((await askCode(claimId, p.org_slug)).status).toBe(502);
    const discarded = await database.db
      .selectFrom("channel_account_takeover_codes")
      .select("expires_at")
      .executeTakeFirstOrThrow();
    expect(new Date(discarded.expires_at).getTime()).toBeLessThanOrEqual(
      Date.now(),
    );

    // No source connection on this deployment: no code, no takeover.
    delete process.env[DM_SOURCE_CONNECTION_ENV];
    const looked = await look(claimId, p.org_slug);
    expect(await looked.json()).toMatchObject({
      takeover: true,
      delivery: false,
    });
    expect((await askCode(claimId, p.org_slug)).status).toBe(503);
    expect(sent).toEqual([]);
    expect(await unspent(p.org_id, claimId)).toBe(true);
    expect(await userExists(p.user_id)).toBe(true);
  });

  it("limits how often codes are sent for a link", async () => {
    const p = await provision();
    const claimId = await openClaim(p.org_id);
    signedIn = FOUNDER;
    const rewind = () =>
      database.db
        .updateTable("channel_account_takeover_codes")
        .set({ sent_at: new Date(Date.now() - 60_000) })
        .execute();

    expect((await askCode(claimId, p.org_slug)).status).toBe(200);
    // Right after one was sent.
    expect((await askCode(claimId, p.org_slug)).status).toBe(429);
    await rewind();
    expect((await askCode(claimId, p.org_slug)).status).toBe(200);
    await rewind();
    expect((await askCode(claimId, p.org_slug)).status).toBe(200);
    await rewind();
    // Three per person and link.
    expect((await askCode(claimId, p.org_slug)).status).toBe(429);
    expect(sent).toHaveLength(3);
    // A new code replaces the last one.
    const code = lastCode();
    expect((await accept(claimId, p.org_slug, code)).status).toBe(200);
  });

  it("can't be spent twice, and a later link no longer hands the org over", async () => {
    const p = await provision();
    const claimId = await openClaim(p.org_id);
    signedIn = FOUNDER;
    const code = await receiveCode(claimId, p.org_slug);
    expect((await accept(claimId, p.org_slug, code)).status).toBe(200);
    expect((await accept(claimId, p.org_slug, code)).status).toBe(409);

    // The account is the founder's now: someone else's fresh link is refused.
    const next = await openClaim(p.org_id);
    signedIn = STRANGER;
    expect(await (await look(next, p.org_slug)).json()).toEqual({
      takeover: false,
    });
    expect((await askCode(next, p.org_slug)).status).toBe(403);
    expect(await unspent(p.org_id, next)).toBe(true);
    expect(await membersOf(p.org_id)).toEqual([
      { userId: DEX_ID, role: BOT_MEMBER_ROLE },
      { userId: FOUNDER, role: "owner" },
    ]);
  });

  it("only enters the org the claim was opened in", async () => {
    const p = await provision();
    const claimId = await openClaim(p.org_id);
    signedIn = FOUNDER;
    // Another org in the URL: the claim isn't found there.
    expect((await askCode(claimId, "org_example")).status).toBe(409);
    expect(await unspent(p.org_id, claimId)).toBe(true);

    // A claim opened in another org doesn't reach the provisioned one.
    const elsewhere = await openClaim("org_example");
    expect((await askCode(elsewhere, "org_example")).status).toBe(403);
    expect(await unspent("org_example", elsewhere)).toBe(true);
    expect(await membersOf("org_example")).toEqual([]);
    expect(await userExists(p.user_id)).toBe(true);
    expect(await accounts.get(ACCOUNT)).toMatchObject({ userId: p.user_id });
    expect(sent).toEqual([]);
  });

  it("leaves an account mapped to a real person, and their org, alone", async () => {
    await database.db
      .insertInto("channel_accounts")
      .values({
        channel: "whatsapp",
        account_id: PHONE,
        user_id: STRANGER,
        organization_id: "org_example",
      })
      .execute();
    const claimId = await openClaim("org_example");
    signedIn = FOUNDER;
    expect((await askCode(claimId, "org_example")).status).toBe(403);
    expect((await accept(claimId, "org_example", "123456")).status).toBe(403);
    expect(await unspent("org_example", claimId)).toBe(true);
    expect(await membersOf("org_example")).toEqual([]);
    expect(await accounts.get(ACCOUNT)).toMatchObject({ userId: STRANGER });
  });

  it("refuses a link bound to another email, and a request with no session", async () => {
    const p = await provision();
    const bound = await openClaim(p.org_id, {
      account_email: "someone@example.com",
    });
    signedIn = FOUNDER;
    expect(await (await look(bound, p.org_slug)).json()).toMatchObject({
      takeover: true,
      refused: "This channel account belongs to another email.",
    });
    expect((await askCode(bound, p.org_slug)).status).toBe(403);
    expect((await askCode(bound, p.org_slug, false)).status).toBe(401);
    expect((await accept(bound, p.org_slug, "123456", false)).status).toBe(401);
    expect(await unspent(p.org_id, bound)).toBe(true);
    expect(await userExists(p.user_id)).toBe(true);
    expect(sent).toEqual([]);
  });

  it("refuses an impersonated session", async () => {
    const p = await provision();
    const claimId = await openClaim(p.org_id);
    signedIn = FOUNDER;
    impersonatedBy = STRANGER;
    expect((await look(claimId, p.org_slug)).status).toBe(403);
    expect((await askCode(claimId, p.org_slug)).status).toBe(403);
    expect((await accept(claimId, p.org_slug, "123456")).status).toBe(403);
    expect(await unspent(p.org_id, claimId)).toBe(true);
    expect(sent).toEqual([]);
  });

  it("refuses an archived org", async () => {
    const p = await provision();
    const claimId = await openClaim(p.org_id);
    signedIn = FOUNDER;
    const code = await receiveCode(claimId, p.org_slug);
    await database.db
      .updateTable("organization")
      .set({ metadata: JSON.stringify({ archived: true }) })
      .where("id", "=", p.org_id)
      .execute();
    expect((await askCode(claimId, p.org_slug)).status).toBe(409);
    expect((await accept(claimId, p.org_slug, code)).status).toBe(409);
    expect(await unspent(p.org_id, claimId)).toBe(true);
    expect(await userExists(p.user_id)).toBe(true);
  });

  it("refuses a request that isn't a JSON body from this origin", async () => {
    const p = await provision();
    const claimId = await openClaim(p.org_id);
    signedIn = FOUNDER;
    const form = await app.fetch(
      new Request(claimUrl(claimId, "/code"), {
        method: "POST",
        headers: {
          "content-type": "text/plain",
          cookie: "test-session=1",
        },
        body: JSON.stringify({ org: p.org_slug }),
      }),
    );
    expect(form.status).toBe(415);
    const crossSite = await app.fetch(
      new Request(claimUrl(claimId, "/code"), {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "sec-fetch-site": "cross-site",
          cookie: "test-session=1",
        },
        body: JSON.stringify({ org: p.org_slug }),
      }),
    );
    expect(crossSite.status).toBe(403);
    expect(sent).toEqual([]);
  });

  it("stops, changing nothing, when the provisional user is a member elsewhere", async () => {
    const p = await provision();
    await addMember(p.user_id, "org_example", "user");
    const claimId = await openClaim(p.org_id);
    signedIn = FOUNDER;
    const code = await receiveCode(claimId, p.org_slug);

    const res = await accept(claimId, p.org_slug, code);
    expect(res.status).toBe(409);
    expect(await unspent(p.org_id, claimId)).toBe(true);
    expect(await userExists(p.user_id)).toBe(true);
    expect(await accounts.get(ACCOUNT)).toMatchObject({ userId: p.user_id });
    expect(await membersOf(p.org_id)).not.toContainEqual(
      expect.objectContaining({ userId: FOUNDER }),
    );
    expect(await membersOf("org_example")).toEqual([
      { userId: p.user_id, role: "user" },
    ]);
  });

  it("stops, changing nothing, when the provisional user made rows in another org", async () => {
    const p = await provision();
    await sql`
      INSERT INTO ai_provider_keys (id, organization_id, provider_id, label, encrypted_api_key, created_by)
      VALUES ('aik_other_org', 'org_example', 'deco', 'Other', 'x', ${p.user_id})
    `.execute(database.db);
    const claimId = await openClaim(p.org_id);
    signedIn = FOUNDER;
    const code = await receiveCode(claimId, p.org_slug);

    expect((await accept(claimId, p.org_slug, code)).status).toBe(409);
    expect(await unspent(p.org_id, claimId)).toBe(true);
    expect(await userExists(p.user_id)).toBe(true);
    const other = await database.db
      .selectFrom("ai_provider_keys")
      .select("created_by")
      .where("id", "=", "aik_other_org")
      .executeTakeFirstOrThrow();
    expect(other.created_by).toBe(p.user_id);
  });

  it("drops the provisional user's duplicate of a row the claimant already has", async () => {
    const p = await provision();
    await addMember(FOUNDER, p.org_id, "user");
    for (const userId of [FOUNDER, p.user_id]) {
      await sql`
        INSERT INTO alert_email_subscriptions (organization_id, user_id)
        VALUES (${p.org_id}, ${userId})
      `.execute(database.db);
    }
    const claimId = await openClaim(p.org_id);
    signedIn = FOUNDER;
    const code = await receiveCode(claimId, p.org_slug);

    expect((await accept(claimId, p.org_slug, code)).status).toBe(200);
    expect(await membersOf(p.org_id)).toEqual([
      { userId: DEX_ID, role: BOT_MEMBER_ROLE },
      { userId: FOUNDER, role: "owner" },
    ]);
    const { rows } = await sql<{ user_id: string }>`
      SELECT user_id FROM alert_email_subscriptions WHERE organization_id = ${p.org_id}
    `.execute(database.db);
    expect(rows).toEqual([{ user_id: FOUNDER }]);
    expect(await userExists(p.user_id)).toBe(false);
  });

  it("revokes the provisional user's credentials that aren't bound to the org", async () => {
    const p = await provision();
    const now = new Date().toISOString();
    await sql`
      INSERT INTO apikey (id, key, "userId", "createdAt", "updatedAt", metadata)
      VALUES ('key_unbound', 'hash-unbound', ${p.user_id}, ${now}, ${now}, ${JSON.stringify({ purpose: "test" })})
    `.execute(database.db);
    const claimId = await openClaim(p.org_id);
    signedIn = FOUNDER;
    const code = await receiveCode(claimId, p.org_slug);

    expect((await accept(claimId, p.org_slug, code)).status).toBe(200);
    const { rows } = await sql<{ id: string }>`
      SELECT id FROM apikey WHERE id = 'key_unbound'
    `.execute(database.db);
    expect(rows).toEqual([]);
  });

  it("doesn't hand the org over through CHANNEL_ACCOUNT_CONNECT's path, but does to a member with the code", async () => {
    const p = await provision();
    await addMember(FOUNDER, p.org_id, "user");
    const claimId = await openClaim(p.org_id);

    // The tool's path spends with no code: refused, nothing spent.
    await expect(
      accounts.connect(p.org_id, claimId, FOUNDER),
    ).rejects.toBeInstanceOf(ChannelClaimNeedsCodeError);
    expect(await unspent(p.org_id, claimId)).toBe(true);

    signedIn = FOUNDER;
    const code = await receiveCode(claimId, p.org_slug);
    expect((await accept(claimId, p.org_slug, code)).status).toBe(200);
    expect(await membersOf(p.org_id)).toEqual([
      { userId: DEX_ID, role: BOT_MEMBER_ROLE },
      { userId: FOUNDER, role: "owner" },
    ]);
    expect(await userExists(p.user_id)).toBe(false);
  });
});

describe("addresses of provisional users", () => {
  it("can't sign up", async () => {
    const database = await connectTestPgDatabase();
    try {
      const email = `whatsapp.5511${Date.now() % 1_000_000_000}@channels.deco.bot`;
      await expect(
        auth.api.signUpEmail({
          body: { email, password: "password-123", name: "Someone" },
        }),
      ).rejects.toThrow("This address can't be used to sign up.");
      const row = await database.db
        .selectFrom("user")
        .select("id")
        .where("email", "=", email)
        .executeTakeFirst();
      expect(row).toBeUndefined();
    } finally {
      await closeTestPgDatabase(database);
    }
  });

  it("can't sign in, whatever the method", async () => {
    const database = await connectTestPgDatabase();
    try {
      await resetTestPgDatabase(database);
      const now = new Date().toISOString();
      await sql`
        INSERT INTO "user" (id, email, "emailVerified", name, "createdAt", "updatedAt")
        VALUES ('user_provisional', 'whatsapp.5511999999999@channels.deco.bot', false, 'Ana', ${now}, ${now})
      `.execute(database.db);
      // Every sign-in method ends in Better Auth's session create hook.
      const before = auth.options.databaseHooks?.session?.create?.before;
      if (!before) throw new Error("no session create hook");
      await expect(
        before(
          {
            id: "session_example",
            userId: "user_provisional",
            token: "token",
            expiresAt: new Date(),
            createdAt: new Date(),
            updatedAt: new Date(),
          } as never,
          null,
        ),
      ).rejects.toThrow("This account can't sign in.");
      const session = {
        id: "session_example",
        userId: "user_provisional",
        token: "token",
        expiresAt: new Date(),
        createdAt: new Date(),
        updatedAt: new Date(),
      } as never;
      await expect(
        before(session, { path: "/magic-link/verify" } as never),
      ).rejects.toThrow("This account can't sign in.");
      // Following a connect link sent to the account is its one way in.
      await expect(
        before(session, { path: CHANNEL_CLAIM_SIGN_IN_PATH } as never),
      ).resolves.toBeUndefined();
    } finally {
      await closeTestPgDatabase(database);
    }
  });
});
