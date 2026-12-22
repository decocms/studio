/**
 * Migration 321 merges the change request tools into the `bot-extras` role
 * of each founder org Dex is a bot member of, keeping what the role held,
 * once: none to an org where Dex is admin or one with no founder's chat.
 */
import { afterAll, beforeEach, describe, expect, it } from "bun:test";
import { type Kysely, sql } from "kysely";
import type { StudioDatabase } from "../src/database";
import {
  closeTestPgDatabase,
  connectTestPgDatabase,
  resetTestPgDatabase,
  seedCommonTestPgFixtures,
} from "../src/database/test-db-pg";
import { ChannelsStorage } from "../src/storage/channels";
import { ensureDmAutomation } from "../src/tools/channel-accounts/dm-channel";
import { up as up321 } from "./321-founder-dex-pr-tools";
import {
  down as restoreLegacySchema,
  up as dropLegacySchema,
} from "./326-drop-legacy-jira-columns";

const SOURCE_ORG = "org_1";
const DEX = "user_dex";
const TOOLS = [
  "CHANGE_REQUEST_OPEN",
  "REPOSITORY_COMMIT_FILES",
  "REPOSITORY_READ_FILE",
];

describe("migration 321 — Dex's change request tools in founder orgs", () => {
  let database: StudioDatabase;
  let channels: ChannelsStorage;
  let source: string;

  beforeEach(async () => {
    database ??= await connectTestPgDatabase();
    // The schema before migration 326, which this migration ran on.
    await restoreLegacySchema(database.db as unknown as Kysely<unknown>);
    channels = new ChannelsStorage(database.db);
    await resetTestPgDatabase(database);
    await seedCommonTestPgFixtures(database);
    await sql`
      INSERT INTO "user" (id, email, "emailVerified", name, "createdAt", "updatedAt")
      VALUES (${DEX}, 'dex@deco.bot', true, 'Dex', now(), now())
    `.execute(database.db);
    // `channels` isn't truncated between tests: a number of its own each run.
    const created = await channels.createConnection({
      organizationId: SOURCE_ORG,
      source: "whatsapp",
      externalId: `cloud-number-${crypto.randomUUID()}`,
    });
    if (!created) throw new Error("connection not created");
    source = created.connection.id;
  });

  afterAll(async () => {
    await dropLegacySchema(database.db as unknown as Kysely<unknown>);
    await closeTestPgDatabase(database);
  });

  /** `org` with Dex as `dexRole` and its `bot-extras` holding `extras` (no
   *  row when null), and, with `phone`, what provisioning leaves for that
   *  founder's account: the mapping, Dex's channel over the chat and the
   *  automation answering it. */
  const org = async (
    id: string,
    opts: {
      dexRole?: string;
      extras?: Record<string, string[]> | null | string;
      phone?: string;
    },
  ) => {
    const { dexRole = "bot,bot-extras", extras = {}, phone } = opts;
    await sql`
      INSERT INTO member (id, "userId", "organizationId", role, "createdAt")
      VALUES (${`mem-dex-${id}`}, ${DEX}, ${id}, ${dexRole}, now())
    `.execute(database.db);
    if (extras !== null) {
      await sql`
        INSERT INTO "organizationRole" (id, "organizationId", role, permission, "createdAt")
        VALUES (${`role-${id}`}, ${id}, 'bot-extras',
          ${typeof extras === "string" ? extras : JSON.stringify(extras)}, now())
      `.execute(database.db);
    }
    if (!phone) return;
    await database.db
      .insertInto("channel_accounts")
      .values({
        channel: "whatsapp",
        account_id: phone,
        user_id: "user_1",
        organization_id: id,
      })
      .execute();
    const channel = await channels.createVirtualConnection({
      organizationId: id,
      source: "whatsapp",
      externalId: `virtual:${source}`,
      createdBy: DEX,
      encryptedKey: "encrypted",
      originId: source,
    });
    if (!channel) throw new Error("virtual connection not created");
    const added = await ensureDmAutomation(database.db, {
      organizationId: id,
      dexId: DEX,
      connectionId: channel.id,
      account: { channel: "whatsapp", accountId: phone },
    });
    if (added !== "added") throw new Error(`automation ${added}`);
    await asBefore323();
  };

  /** The DM automations' triggers as stored before migration 323, which is
   *  what this migration read: `channel_message` rows naming their
   *  connection. */
  const asBefore323 = () =>
    sql`UPDATE automation_triggers
      SET type = 'channel_message',
        params = ((params::jsonb - 'conversation') || jsonb_build_object(
          'connection_ids', jsonb_build_array(connection_id)))::text,
        connection_id = NULL, event_type = NULL
      WHERE type = 'channel_trigger'`.execute(database.db);

  const extras = async () =>
    Object.fromEntries(
      (
        await database.db
          .selectFrom("organizationRole")
          .select(["organizationId", "permission"])
          .where("role", "=", "bot-extras")
          .execute()
      ).map((row) => [row.organizationId, row.permission]),
    );

  const migrate = () => up321(database.db as unknown as Kysely<unknown>);

  it("merges the tools into each founder org's bot-extras, once, keeping its grants", async () => {
    await org("org_456", { phone: "5511999990001" });
    await org("org_test", {
      phone: "5511999990002",
      extras: { conn_granted: ["*"], self: ["MONITORING_STATS"] },
    });
    // Dex was made admin there: it needs nothing.
    await org("org_123", {
      phone: "5511999990003",
      dexRole: "bot,bot-extras,admin",
    });
    // A customer org: Dex is a bot member, but no founder's chat.
    await sql`
      INSERT INTO "organization" (id, name, slug, "createdAt")
      VALUES ('org_customer', 'Customer', 'org_customer', now())
    `.execute(database.db);
    await org("org_customer", { extras: { conn_customer: ["*"] } });

    await migrate();
    const once = await extras();
    await migrate();

    expect(await extras()).toEqual(once);
    expect(once).toEqual({
      org_456: JSON.stringify({ self: TOOLS }),
      org_test: JSON.stringify({
        conn_granted: ["*"],
        self: [...TOOLS, "MONITORING_STATS"].sort(),
      }),
      org_123: "{}",
      org_customer: JSON.stringify({ conn_customer: ["*"] }),
    });
  });

  it("keeps a paused chat's org, makes a missing row, and leaves an unreadable one", async () => {
    await org("org_456", { phone: "5511999990001", extras: null });
    await org("org_test", { phone: "5511999990002", extras: "not json" });
    await sql`UPDATE automations SET active = false`.execute(database.db);

    await migrate();

    expect(await extras()).toEqual({
      org_456: JSON.stringify({ self: TOOLS }),
      org_test: "not json",
    });
  });

  it("skips an account mapped to an org where Dex answers no chat", async () => {
    await org("org_456", { phone: "5511999990001" });
    await database.db
      .insertInto("channel_accounts")
      .values({
        channel: "whatsapp",
        account_id: "5511999990009",
        user_id: "user_123",
        organization_id: "org_test",
      })
      .execute();
    await org("org_test", {});

    await migrate();

    expect((await extras()).org_test).toBe("{}");
  });
});
