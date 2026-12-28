/**
 * Migration 308 gives the orgs that already have an account's direct chat
 * as a channel the automation that answers it, once, and no other org one.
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
import { dmThreadId } from "../src/tools/channel-accounts/dm-channel";
import { up as up308 } from "./308-dm-automations";

const SOURCE_ORG = "org_1";
const DEX = "user_dex";
const NUMBER = "cloud-number-1";
const PHONE = "5511999990000";
const DM = `${PHONE}@s.whatsapp.net`;

describe("migration 308 — direct chat automations", () => {
  let database: StudioDatabase;
  let channels: ChannelsStorage;
  let source: string;

  beforeEach(async () => {
    database ??= await connectTestPgDatabase();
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

  const automations = () =>
    database.db
      .selectFrom("automations as a")
      .innerJoin("automation_triggers as t", "t.automation_id", "a.id")
      .select([
        "a.organization_id",
        "a.active",
        "a.created_by",
        "a.virtual_mcp_id",
        "t.connection_id",
        "t.event_type",
        "t.params",
      ])
      .where("t.type", "=", "channel_trigger")
      // Not the trigger Dex's built-in has on every connection.
      .where("t.connection_id", "is not", null)
      .execute();

  it("adds Dex's automation to each such org, once", async () => {
    const channel = await provisioned(PHONE, "org_456", "user_123");
    // A channel someone else added over the same number gets none.
    await provisioned("5511999990001", "org_test", "user_test", "user_1");

    await up308(database.db as unknown as Kysely<unknown>);
    await up308(database.db as unknown as Kysely<unknown>);

    const [automation, ...others] = await automations();
    expect(others).toEqual([]);
    expect(automation).toMatchObject({
      organization_id: "org_456",
      active: true,
      created_by: DEX,
      virtual_mcp_id: "decopilot_org_456",
      connection_id: channel,
      event_type: "message",
    });
    expect(JSON.parse(automation?.params ?? "null")).toEqual({
      conversation: true,
      conversation_ids: [DM],
      thread_id: dmThreadId({
        bot: NUMBER,
        phone: PHONE,
        chat: DM,
        organizationId: "org_456",
      }),
      segmentation: { idle_gap_s: null },
      per_conversation_per_minute: 30,
    });
  });

  it("matches the worker's thread id for the chat", () => {
    expect(
      dmThreadId({
        bot: "cloud_100200300",
        phone: PHONE,
        chat: DM,
        organizationId: "org_abc",
      }),
    ).toBe("bdd9b50e-3da3-576e-a81c-c74b3d0c990c");
  });
});
