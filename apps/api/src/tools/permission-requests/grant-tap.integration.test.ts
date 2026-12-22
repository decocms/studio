/**
 * A founder's tap on "Autorizar" / "Agora não" in their WhatsApp chat with
 * the deployment's number decides Dex's role_grant, against real Postgres:
 * messages stored as the worker sends them, then the gate.
 */
import { afterAll, beforeAll, describe, expect, it } from "bun:test";
import { BOT_EXTRAS_ROLE, BOT_MEMBER_ROLE } from "@decocms/shared/auth/roles";
import { sql } from "kysely";
import type { StudioDatabase } from "@/database";
import {
  closeTestPgDatabase,
  connectTestPgDatabase,
  resetTestPgDatabase,
  seedCommonTestPgFixtures,
} from "@/database/test-db-pg";
import { ChannelEventSchema, ChannelsStorage } from "@/storage/channels";
import { PermissionRequestStorage } from "@/storage/permission-requests";
import type { Permission } from "@/storage/types";
import {
  DM_SOURCE_CONNECTION_ENV,
  GRANT_APPROVE,
  GRANT_DENY,
} from "@/tools/channel-accounts/dm-channel";
import { decideGrantTaps } from "./grant-tap";

const SOURCE_ORG = "org_1";
const ORG = "org_456";
const OTHER_ORG = "org_123";
const DEX = "user_dex";
const OWNER = "user_owner";
const ADMIN = "user_admin";
const MEMBER = "user_member";
const OTHER_OWNER = "user_other";
const PHONES = {
  owner: "5500100000001",
  admin: "5500100000002",
  member: "5500100000003",
  other: "5500100000004",
} as const;
const chat = (phone: string) => `${phone}@s.whatsapp.net`;
const MERGE: Permission = { self: ["CHANGE_REQUEST_MERGE"] };

describe("deciding Dex's permission request from a tap in WhatsApp", () => {
  let database: StudioDatabase;
  let channels: ChannelsStorage;
  let requests: PermissionRequestStorage;
  let source: string;
  let virtual: string;
  let seq = 0;
  const envBefore = process.env[DM_SOURCE_CONNECTION_ENV];

  beforeAll(async () => {
    database = await connectTestPgDatabase();
    await resetTestPgDatabase(database);
    await seedCommonTestPgFixtures(database);
    channels = new ChannelsStorage(database.db);
    requests = new PermissionRequestStorage(database.db);
    const now = new Date().toISOString();
    for (const [id, email] of [
      [DEX, "dex@deco.bot"],
      [OWNER, "owner@test.com"],
      [ADMIN, "admin@test.com"],
      [MEMBER, "member@test.com"],
      [OTHER_OWNER, "other@test.com"],
    ] as const) {
      await sql`
        INSERT INTO "user" (id, email, "emailVerified", name, "createdAt", "updatedAt")
        VALUES (${id}, ${email}, true, ${id}, ${now}, ${now})
      `.execute(database.db);
    }
    for (const [userId, org, role] of [
      [DEX, ORG, BOT_MEMBER_ROLE],
      [OWNER, ORG, "owner"],
      [ADMIN, ORG, "admin"],
      [MEMBER, ORG, "user"],
      [DEX, OTHER_ORG, BOT_MEMBER_ROLE],
      [OTHER_OWNER, OTHER_ORG, "owner"],
    ] as const) {
      await sql`
        INSERT INTO "member" (id, "userId", "organizationId", role, "createdAt")
        VALUES (${`mem-${userId}-${org}`}, ${userId}, ${org}, ${role}, ${now})
      `.execute(database.db);
    }
    for (const org of [ORG, OTHER_ORG]) {
      await sql`
        INSERT INTO "organizationRole" (id, "organizationId", role, permission, "createdAt")
        VALUES (${`role-${org}`}, ${org}, ${BOT_EXTRAS_ROLE}, '{}', ${now})
      `.execute(database.db);
    }
    for (const [phone, userId, org] of [
      [PHONES.owner, OWNER, ORG],
      [PHONES.admin, ADMIN, ORG],
      [PHONES.member, MEMBER, ORG],
      [PHONES.other, OTHER_OWNER, OTHER_ORG],
    ] as const) {
      await sql`
        INSERT INTO channel_accounts (channel, account_id, account_name, user_id, organization_id)
        VALUES ('whatsapp', ${phone}, ${phone}, ${userId}, ${org})
      `.execute(database.db);
    }
    // `channels` isn't truncated between files: a number of its own.
    const number = await channels.createConnection({
      organizationId: SOURCE_ORG,
      source: "whatsapp",
      externalId: `number-${crypto.randomUUID()}`,
    });
    if (!number) throw new Error("connection not created");
    source = number.connection.id;
    process.env[DM_SOURCE_CONNECTION_ENV] = source;
    for (const org of [ORG, OTHER_ORG]) {
      const created = await channels.createVirtualConnection({
        organizationId: org,
        source: "whatsapp",
        externalId: `virtual:${source}:${org}`,
        createdBy: DEX,
        encryptedKey: "encrypted",
        originId: source,
      });
      if (!created) throw new Error("virtual connection not created");
      if (org === ORG) virtual = created.id;
    }
  });

  afterAll(async () => {
    if (envBefore === undefined) delete process.env[DM_SOURCE_CONNECTION_ENV];
    else process.env[DM_SOURCE_CONNECTION_ENV] = envBefore;
    await closeTestPgDatabase(database);
  });

  const request = (
    input: {
      org?: string;
      requester?: string;
      kind?: "role_grant";
      permissions?: Record<string, string[]>;
    } = {},
  ) =>
    requests.create({
      organizationId: input.org ?? ORG,
      requesterUserId: input.requester ?? DEX,
      kind: input.kind ?? "role_grant",
      permissions: input.permissions ?? MERGE,
      reason: "Merge the pull request",
      durationSeconds: null,
      targetRole: BOT_EXTRAS_ROLE,
      expiresAt: new Date(Date.now() + 3600_000),
    });

  /** Messages into a connection as the worker posts them; the new ones. */
  const ingest = async (
    connectionId: string,
    org: string,
    messages: Record<string, unknown>[],
  ) =>
    (
      await channels.ingest(
        org,
        connectionId,
        messages.map((message) =>
          ChannelEventSchema.parse({
            type: "message.upsert",
            message: { ts: new Date().toISOString(), ...message },
          }),
        ),
      )
    ).inserted;

  /** Dex's message with the link and the two choices, as the number keeps it. */
  const offer = async (
    conversation: string,
    requestId: string,
    extra: Record<string, unknown> = {},
  ) => {
    const id = `out-${++seq}`;
    await ingest(source, SOURCE_ORG, [
      {
        id,
        conversation_id: conversation,
        text: `Posso fazer o merge?\nhttps://studio.example.com/permission-request/${ORG}/${requestId}\n\n1. ${GRANT_APPROVE}\n2. ${GRANT_DENY}`,
        ...extra,
      },
    ]);
    return id;
  };

  /** A tap: the choice's text, quoting `quoted`, by the chat's phone. */
  const tap = async (
    conversation: string,
    text: string,
    quoted: string | undefined,
    extra: Record<string, unknown> = {},
    connectionId = source,
  ) => {
    const inserted = await ingest(
      connectionId,
      connectionId === source ? SOURCE_ORG : ORG,
      [
        {
          id: `in-${++seq}`,
          conversation_id: conversation,
          author_id: crypto.randomUUID(),
          text,
          addressed: true,
          ...(quoted ? { reply_to: quoted } : {}),
          ...extra,
        },
      ],
    );
    return decideGrantTaps(database.db, inserted);
  };

  const statusOf = async (id: string, org = ORG) =>
    (await requests.get(org, id))?.status;
  const roleGrants = async () =>
    (await requests.rolePermissions(ORG, BOT_EXTRAS_ROLE)) ?? {};

  it("an owner's tap on the choice approves Dex's role_grant, once", async () => {
    const id = await request();
    const quoted = await offer(chat(PHONES.owner), id);
    expect(await tap(chat(PHONES.owner), GRANT_APPROVE, quoted)).toEqual([
      { decided: "approve", requestId: id },
    ]);
    expect(await requests.get(ORG, id)).toMatchObject({
      status: "approved",
      decided_by: { id: OWNER },
    });
    expect(await roleGrants()).toEqual(MERGE);
    // A second tap, or the same one again, changes nothing.
    expect(await tap(chat(PHONES.owner), GRANT_APPROVE, quoted)).toEqual([
      { skipped: "not_pending" },
    ]);
    expect(await tap(chat(PHONES.owner), GRANT_DENY, quoted)).toEqual([
      { skipped: "not_pending" },
    ]);
    expect(await statusOf(id)).toBe("approved");
  });

  it("an admin approves too, and the deny choice denies", async () => {
    const approved = await request();
    const offered = await offer(chat(PHONES.admin), approved);
    expect(await tap(chat(PHONES.admin), GRANT_APPROVE, offered)).toEqual([
      { decided: "approve", requestId: approved },
    ]);
    const denied = await request();
    const before = await roleGrants();
    const quoted = await offer(chat(PHONES.owner), denied);
    expect(await tap(chat(PHONES.owner), ` ${GRANT_DENY} `, quoted)).toEqual([
      { decided: "deny", requestId: denied },
    ]);
    expect(await statusOf(denied)).toBe("denied");
    expect(await roleGrants()).toEqual(before);
  });

  it("decides nothing for a member, another org, a group or an unknown request", async () => {
    const id = await request();
    // A member of the org who isn't owner or admin.
    const member = await offer(chat(PHONES.member), id);
    expect(await tap(chat(PHONES.member), GRANT_APPROVE, member)).toEqual([
      { skipped: "not_admin" },
    ]);
    // Another org's owner, quoting a message that links this org's request.
    const other = await offer(chat(PHONES.other), id);
    expect(await tap(chat(PHONES.other), GRANT_APPROVE, other)).toEqual([
      { skipped: "no_request" },
    ]);
    // A group, even one where the owner's phone writes.
    const group = await offer("120363000000000001@g.us", id);
    expect(await tap("120363000000000001@g.us", GRANT_APPROVE, group)).toEqual([
      { skipped: "not_direct" },
    ]);
    // A request that doesn't exist.
    const unknown = await offer(chat(PHONES.owner), "prq_doesnotexist");
    expect(await tap(chat(PHONES.owner), GRANT_APPROVE, unknown)).toEqual([
      { skipped: "no_request" },
    ]);
    expect(await statusOf(id)).toBe("pending");
  });

  it("decides nothing for what only looks like a tap", async () => {
    const id = await request();
    const quoted = await offer(chat(PHONES.owner), id);
    // Typed, quoting nothing.
    expect(await tap(chat(PHONES.owner), GRANT_APPROVE, undefined)).toEqual([
      { skipped: "not_a_tap" },
    ]);
    // Sent as the number (a share key's send, or Dex's): no author.
    expect(
      await tap(chat(PHONES.owner), GRANT_APPROVE, quoted, {
        author_id: undefined,
      }),
    ).toEqual([{ skipped: "not_a_tap" }]);
    // With an author, but not addressed to the number: what the number
    // itself sent can carry a person as its author.
    expect(
      await tap(chat(PHONES.owner), GRANT_APPROVE, quoted, {
        addressed: undefined,
      }),
    ).toEqual([{ skipped: "not_addressed" }]);
    // Through the org's virtual connection, not the number's own.
    expect(
      await tap(chat(PHONES.owner), GRANT_APPROVE, quoted, {}, virtual),
    ).toEqual([]);
    // Quoting the founder's own message with the link in it.
    const own = `in-${++seq}`;
    await ingest(source, SOURCE_ORG, [
      {
        id: own,
        conversation_id: chat(PHONES.owner),
        author_id: crypto.randomUUID(),
        text: `https://studio.example.com/permission-request/${ORG}/${id}\n1. ${GRANT_APPROVE}`,
      },
    ]);
    expect(await tap(chat(PHONES.owner), GRANT_APPROVE, own)).toEqual([
      { skipped: "quoted_not_found" },
    ]);
    // A message of the number's that offered no such choice.
    const plain = `out-${++seq}`;
    await ingest(source, SOURCE_ORG, [
      {
        id: plain,
        conversation_id: chat(PHONES.owner),
        text: `https://studio.example.com/permission-request/${ORG}/${id}`,
      },
    ]);
    expect(await tap(chat(PHONES.owner), GRANT_APPROVE, plain)).toEqual([
      { skipped: "choice_not_offered" },
    ]);
    // Any other text is no tap at all.
    expect(await tap(chat(PHONES.owner), "ok, pode", quoted)).toEqual([]);
    expect(await statusOf(id)).toBe("pending");
  });

  it("decides only Dex's own role_grant", async () => {
    const someoneElses = await request({ requester: MEMBER });
    const quoted = await offer(chat(PHONES.owner), someoneElses);
    expect(await tap(chat(PHONES.owner), GRANT_APPROVE, quoted)).toEqual([
      { skipped: "not_dex_role_grant" },
    ]);
    expect(await statusOf(someoneElses)).toBe("pending");
  });

  it("leaves a whole connection to the request page", async () => {
    const whole = await request({ permissions: { conn_whole: ["*"] } });
    const quoted = await offer(chat(PHONES.owner), whole);
    expect(await tap(chat(PHONES.owner), GRANT_APPROVE, quoted)).toEqual([
      { skipped: "whole_connection" },
    ]);
    expect(await statusOf(whole)).toBe("pending");
  });
});
