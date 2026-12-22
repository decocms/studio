/**
 * Migration 319 gives each founder org whose direct chat Dex answers its
 * 9:00 morning as a recurring follow-up, once: none to a paused chat or a
 * simulated founder.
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
import { up as up308 } from "./308-dm-automations";
import { up as up319 } from "./319-morning-follow-ups";
import {
  down as restoreLegacySchema,
  up as dropLegacySchema,
} from "./326-drop-legacy-jira-columns";

const SOURCE_ORG = "org_1";
const DEX = "user_dex";
const NUMBER = "cloud-number-1";
const PHONE = "5511999990000";
const DM = `${PHONE}@s.whatsapp.net`;

describe("migration 319 — founders' morning follow-ups", () => {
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
    const now = new Date().toISOString();
    await sql`
      INSERT INTO "user" (id, email, "emailVerified", name, "createdAt", "updatedAt")
      VALUES (${DEX}, 'dex@deco.bot', true, 'Dex', ${now}, ${now})
    `.execute(database.db);
    const created = await channels.createConnection({
      organizationId: SOURCE_ORG,
      source: "whatsapp",
      externalId: NUMBER,
    });
    if (!created) throw new Error("connection not created");
    source = created.connection.id;
  });

  afterAll(async () => {
    await dropLegacySchema(database.db as unknown as Kysely<unknown>);
    await closeTestPgDatabase(database);
  });

  /** What provisioning left for `phone`'s account mapped to `org`'s
   *  `user`: the labeled chat, the mapping, and a channel over it added by
   *  `addedBy`. */
  const provisioned = async (
    phone: string,
    org: string,
    user: string,
    addedBy = DEX,
  ) => {
    const chat = `${phone}@s.whatsapp.net`;
    const label = await channels.createLabel(SOURCE_ORG, {
      key: "channel-account",
      value: `whatsapp:${phone}`,
    });
    await channels.ensureConversation(SOURCE_ORG, source, {
      id: chat,
      kind: "direct",
    });
    await channels.labelConversation(SOURCE_ORG, {
      connectionId: source,
      conversationId: chat,
      add: [label.value!.id],
      remove: [],
      visibility: "external",
    });
    await sql`
      INSERT INTO member (id, "userId", "organizationId", role, "createdAt")
      VALUES (${`mem-${org}`}, ${user}, ${org}, 'owner', now())
    `.execute(database.db);
    await database.db
      .insertInto("channel_accounts")
      .values({
        channel: "whatsapp",
        account_id: phone,
        user_id: user,
        organization_id: org,
      })
      .execute();
    const channel = await channels.createVirtualConnection({
      organizationId: org,
      source: "whatsapp",
      externalId: `virtual:${source}`,
      createdBy: addedBy,
      encryptedKey: "encrypted",
      originId: source,
    });
    if (!channel) throw new Error("virtual connection not created");
    return channel.id;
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

  const mornings = () =>
    database.db
      .selectFrom("channel_follow_ups as f")
      .innerJoin("automations as a", "a.id", "f.automation_id")
      .select([
        "f.organization_id",
        "f.connection_id",
        "f.conversation_id",
        "f.cron",
        "a.created_by",
        "a.active",
      ])
      .orderBy("f.organization_id")
      .execute();

  it("adds each answered founder chat its morning, once, and none to a paused or simulated one", async () => {
    const channel = await provisioned(PHONE, "org_456", "user_123");
    await provisioned("5511999990001", "org_test", "user_test");
    // A simulated founder (5500…): each morning would be a run for nobody.
    await provisioned("550012345678", "org_123", "test_user");
    await up308(database.db as unknown as Kysely<unknown>);
    await asBefore323();
    // The founder of org_test turned Dex off on their chat.
    await sql`UPDATE automations SET active = false
      WHERE organization_id = 'org_test'`.execute(database.db);

    await up319(database.db as unknown as Kysely<unknown>);
    await up319(database.db as unknown as Kysely<unknown>);

    expect(await mornings()).toEqual([
      {
        organization_id: "org_456",
        connection_id: channel,
        conversation_id: DM,
        cron: "0 12 * * *",
        created_by: DEX,
        active: true,
      },
    ]);
  });
});
