import {
  afterAll,
  afterEach,
  beforeEach,
  describe,
  expect,
  it,
  spyOn,
} from "bun:test";
import type { StudioDatabase } from "@/database";
import {
  closeTestPgDatabase,
  connectTestPgDatabase,
  resetTestPgDatabase,
  seedCommonTestPgFixtures,
} from "@/database/test-db-pg";
import { CredentialVault } from "@/encryption/credential-vault";
import { ChannelsStorage } from "@/storage/channels";
import { CredentialStorage } from "@/storage/credentials";
import { storedPolicy } from "../policy";
import { copyChatCredentials } from "./copy-chat-credentials";

const ORG = "org_1";
const BOT = {
  bot_id: "0123456789abcdef",
  bot_token: "bot-token-example",
  signing_secret: "signing-secret-example",
};
const OTHER_BOT = { ...BOT, bot_id: "fedcba9876543210" };

describe("copyChatCredentials", () => {
  let database: StudioDatabase;
  let channels: ChannelsStorage;
  let credentials: CredentialStorage;
  let failures: ReturnType<typeof spyOn>;
  const vault = new CredentialVault("0".repeat(64));

  beforeEach(async () => {
    database ??= await connectTestPgDatabase();
    await resetTestPgDatabase(database);
    await seedCommonTestPgFixtures(database);
    channels = new ChannelsStorage(database.db);
    credentials = new CredentialStorage(database.db, vault);
    failures = spyOn(console, "error").mockImplementation(() => {});
  });

  afterEach(() => failures.mockRestore());

  afterAll(async () => {
    await closeTestPgDatabase(database);
  });

  /** A connection as the previous release keeps it: `old`, in one row. */
  const connect = async (
    name: string,
    old: Record<string, string>,
    lastEventAt: Date | null = null,
  ) => {
    const { id } = await channels.createNativeConnection(ORG, {
      source: "chat",
      externalId: `bot-${name}`,
      name,
      kind: "bot",
      createdBy: null,
    });
    await database.db
      .updateTable("channels.connections")
      .set({ last_event_at: lastEventAt })
      .where("id", "=", id)
      .execute();
    await database.db
      .insertInto("channels.connection_credentials")
      .values({
        connection_id: id,
        organization_id: ORG,
        encrypted_value: await vault.encrypt(JSON.stringify(old)),
      })
      .execute();
    return id;
  };
  const copy = () => copyChatCredentials(database.db, vault);
  const read = (connectionId: string, purpose: string) =>
    credentials.read({ organizationId: ORG, connectionId, purpose });
  const account = async (id: string) =>
    (await channels.connectionPolicy(id))?.externalId;
  const policy = async (id: string) =>
    storedPolicy((await channels.connectionPolicy(id))?.policy);

  it("copies the bot, and its reader with who connected it and when", async () => {
    const id = await connect("a", {
      ...BOT,
      reader_client_id: "client-example",
      reader_access_token: "access-1",
      reader_refresh_token: "refresh-1",
      reader_expires_at: String(Date.parse("2030-01-01T00:00:00Z")),
      reader_connected_by: "user_1",
      reader_connected_at: "2026-01-02T03:04:05.000Z",
    });
    await copy();
    expect(failures).not.toHaveBeenCalled();
    expect(await account(id)).toBe(BOT.bot_id);
    expect(await read(id, "api")).toMatchObject({
      type: "token",
      secret: BOT.bot_token,
    });
    expect(await read(id, "webhook")).toMatchObject({
      type: "webhook",
      secret: BOT.signing_secret,
    });
    const reader = await read(id, "reader");
    expect(reader?.createdBy).toBe("user_1");
    expect(reader?.createdAt).toEqual(new Date("2026-01-02T03:04:05.000Z"));
    const grant = await credentials.get(reader?.id ?? "");
    expect(grant).toMatchObject({
      accessToken: "access-1",
      refreshToken: "refresh-1",
      clientId: "client-example",
      tokenEndpoint: expect.stringMatching(/\/oauth\/token$/),
    });
    expect(grant?.expiresAt).toEqual(new Date("2030-01-01T00:00:00Z"));
    // A rollback reads the old row.
    expect(
      await database.db
        .selectFrom("channels.connection_credentials")
        .select("connection_id")
        .execute(),
    ).toEqual([{ connection_id: id }]);
  });

  it("stores the old reply settings as the policy of a connection that has none", async () => {
    const limited = await connect("a", {
      ...BOT,
      welcome_message: "Hi, room!",
      allowed_email_domains: "example.com,example.org",
      allowlist_mode: "author",
    });
    const noBot = await connect("b", { allowed_email_domains: "example.com" });
    const newer = await connect("c", {
      ...OTHER_BOT,
      allowed_email_domains: "example.com",
    });
    await channels.setConnectionPolicy(ORG, newer, {
      welcome_message: "Hello!",
    });
    await copy();
    expect(await policy(limited)).toEqual({
      allow: {
        email_domains: ["example.com", "example.org"],
        scope: "author",
      },
      welcome_message: "Hi, room!",
    });
    expect(await policy(noBot)).toEqual({
      allow: { email_domains: ["example.com"] },
    });
    expect(await read(noBot, "api")).toBeNull();
    expect(await policy(newer)).toEqual({ welcome_message: "Hello!" });
  });

  it("copies once, with several pods booting together and on later boots", async () => {
    const id = await connect("a", BOT);
    await Promise.all([copy(), copy(), copy()]);
    const copied = await read(id, "api");
    expect(copied?.secret).toBe(BOT.bot_token);
    await copy();
    expect(await read(id, "api")).toEqual(copied);
    expect(
      await database.db.selectFrom("credentials").select("type").execute(),
    ).toHaveLength(2);
    expect(failures).not.toHaveBeenCalled();
  });

  it("leaves a connection that has credentials", async () => {
    const id = await connect("a", BOT);
    await credentials.saveAccount(
      { organizationId: ORG, connectionId: id },
      OTHER_BOT.bot_id,
      { api: { type: "token", secret: "newer", createdBy: null } },
    );
    await copy();
    expect(await account(id)).toBe(OTHER_BOT.bot_id);
    expect((await read(id, "api"))?.secret).toBe("newer");
    expect(await read(id, "webhook")).toBeNull();
  });

  it("logs a connection it can't copy, and copies the others", async () => {
    const third = await connect("a", OTHER_BOT);
    const unused = await connect("b", BOT, new Date("2026-01-01T00:00:00Z"));
    const inUse = await connect("c", BOT, new Date("2026-01-02T00:00:00Z"));
    await copy();
    // The two saved the same bot: the one with the latest event gets it.
    expect(await account(inUse)).toBe(BOT.bot_id);
    expect(await account(unused)).toBe("bot-b");
    expect(await read(unused, "api")).toBeNull();
    expect(await account(third)).toBe(OTHER_BOT.bot_id);
    expect(failures.mock.calls).toEqual([
      [
        "[copy-chat-credentials] not copied",
        {
          connectionId: unused,
          message: expect.stringContaining("already connected to"),
        },
      ],
    ]);
  });
});
