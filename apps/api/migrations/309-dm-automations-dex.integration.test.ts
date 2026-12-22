/**
 * Migration 309 makes the automation that answers an account's direct chat
 * Dex's, on, starting at the cutover, in the org the account is mapped to:
 * those made before as the account's user are made again, a missing one is
 * added, and a second run changes nothing.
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
import { createAutomationsStorage } from "../src/storage/automations";
import { ChannelsStorage } from "../src/storage/channels";
import {
  DM_CUTOVER_AT,
  DM_CUTOVER_PENDING,
  setDmCutoverForTest,
  triggerStartsAt,
} from "../src/tools/channel-accounts/dm-channel";
import { up as up309 } from "./309-dm-automations-dex";
import { up as up310 } from "./310-dm-automations-again";

const SOURCE_ORG = "org_1";
const DEX = "user_dex";
const NUMBER = "cloud-number-1";

describe("migration 309 — direct chat automations act as Dex", () => {
  let database: StudioDatabase;
  let channels: ChannelsStorage;
  let source: string;
  let n = 0;

  beforeEach(async () => {
    // As when the migration ran: before the cutover.
    setDmCutoverForTest(Date.now() + 60_000);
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
    setDmCutoverForTest(null);
    await closeTestPgDatabase(database);
  });

  const member = (org: string, user: string) =>
    sql`
      INSERT INTO member (id, "userId", "organizationId", role, "createdAt")
      VALUES (${`mem-${++n}`}, ${user}, ${org}, 'owner', now())
    `.execute(database.db);

  /** What provisioning left for `phone`'s account, mapped to `mappedTo`:
   *  the labeled chat, and a channel over it Dex added to `org`, with Dex a
   *  member there. */
  const provisioned = async (phone: string, org: string, mappedTo = org) => {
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
    await member(org, DEX);
    await database.db
      .insertInto("channel_accounts")
      .values({
        channel: "whatsapp",
        account_id: phone,
        user_id: "user_123",
        organization_id: mappedTo,
      })
      .execute();
    const channel = await channels.createVirtualConnection({
      organizationId: org,
      source: "whatsapp",
      externalId: `virtual:${source}`,
      createdBy: DEX,
      encryptedKey: "encrypted",
      originId: source,
    });
    if (!channel) throw new Error("virtual connection not created");
    return { channel: channel.id, chat };
  };

  /** The automation provisioning or 308 made before: the account's user's,
   *  off, on `chat`, its trigger as migration 323 copied it (with `legacy`,
   *  also the `channel_message` row it kept). With `trigger` false, one
   *  whose trigger a takeover removed. */
  const before = async (
    org: string,
    channel: string,
    chat: string,
    {
      trigger = true,
      legacy = false,
      active = false,
      name = "Dex on WhatsApp",
    } = {},
  ) => {
    const automations = createAutomationsStorage(database.db);
    const automation = await automations.create({
      organization_id: org,
      name,
      active,
      created_by: "user_123",
      messages: "[]",
      models: JSON.stringify({ tier: "smart" }),
      virtual_mcp_id: `decopilot_${org}`,
    });
    const config = {
      conversation_ids: [chat],
      thread_id: crypto.randomUUID(),
      segmentation: { idle_gap_s: null },
    };
    if (trigger) {
      await automations.addTrigger({
        automation_id: automation.id,
        type: "channel_trigger",
        connection_id: channel,
        event_type: "message",
        params: JSON.stringify({ ...config, conversation: true }),
      });
    }
    if (legacy) {
      // The retired type, as the release before 323 stored it.
      await sql`INSERT INTO automation_triggers (id, automation_id, type,
          params)
        VALUES (${crypto.randomUUID()}, ${automation.id}, 'channel_message',
          ${JSON.stringify({ connection_ids: [channel], ...config })})`.execute(
        database.db,
      );
    }
    return automation.id;
  };

  const automations = (org: string) =>
    database.db
      .selectFrom("automations as a")
      .leftJoin("automation_triggers as t", "t.automation_id", "a.id")
      .select([
        "a.id",
        "a.active",
        "a.created_by",
        "a.messages",
        "t.type",
        "t.connection_id",
        "t.params",
        "t.created_at",
      ])
      .where("a.organization_id", "=", org)
      .orderBy("a.created_at")
      .execute();

  /** As the migrator runs it: inside its transaction. */
  const migrate = () =>
    database.db
      .transaction()
      .execute((trx) => up309(trx as unknown as Kysely<unknown>));

  it("makes the automation made before Dex's, on, from the cutover, with the chat's context", async () => {
    const { channel, chat } = await provisioned("5511999990000", "org_456");
    const old = await before("org_456", channel, chat, { legacy: true });

    await migrate();

    const [automation, ...others] = await automations("org_456");
    expect(others).toEqual([]);
    expect(automation?.id).not.toBe(old);
    expect(automation).toMatchObject({
      active: true,
      created_by: DEX,
      type: "channel_trigger",
      connection_id: channel,
      created_at: DM_CUTOVER_PENDING,
    });
    expect(JSON.parse(automation?.params ?? "null")).toMatchObject({
      conversation_ids: [chat],
      per_conversation_per_minute: 30,
    });
    const [system, ...rest] = JSON.parse(automation?.messages ?? "[]");
    expect(rest).toEqual([]);
    expect(system.role).toBe("system");
    expect(system.parts[0].text).toContain(
      `"connection_id": "${channel}", "tool": "send_message", "arguments": {"group_jid": "${chat}"`,
    );
    expect(system.parts[0].text).toContain("dex-startups%2Fprompt.md");
  });

  it("adds one where there is none, also beside one a takeover left without its trigger", async () => {
    // The mapped user isn't a member (308 skipped it); Dex is.
    const { channel, chat } = await provisioned("5511999990001", "org_456");
    const left = await before("org_456", channel, chat, { trigger: false });

    await migrate();

    const rows = await automations("org_456");
    expect(rows).toHaveLength(2);
    expect(rows.find((r) => r.id === left)).toMatchObject({
      active: false,
      params: null,
    });
    expect(rows.find((r) => r.id !== left)).toMatchObject({
      active: true,
      created_by: DEX,
    });
  });

  it("leaves an org the account is no longer mapped to as it was", async () => {
    const { channel, chat } = await provisioned(
      "5511999990002",
      "org_456",
      "org_test",
    );
    const old = await before("org_456", channel, chat);

    await migrate();

    expect(await automations("org_456")).toMatchObject([
      { id: old, active: false, created_by: "user_123" },
    ]);
  });

  it("keeps one a person turned on, and a person's own automation on the chat", async () => {
    const { channel, chat } = await provisioned("5511999990004", "org_456");
    const on = await before("org_456", channel, chat, { active: true });
    const own = await before("org_456", channel, chat, { name: "Mine" });
    // As made, but Dex's couldn't take its place beside the person's own.
    const exact = await before("org_456", channel, chat);

    await migrate();

    const rows = await automations("org_456");
    expect(rows.map((r) => [r.id, r.active, r.created_by]).sort()).toEqual(
      [
        [on, true, "user_123"],
        [own, false, "user_123"],
        [exact, false, "user_123"],
      ].sort(),
    );
  });

  it("keeps one changed in any way since an earlier release made it", async () => {
    const { channel, chat } = await provisioned("5511999990006", "org_456");
    const changes = [
      (id: string) =>
        sql`UPDATE automations SET updated_at = now() WHERE id = ${id}`,
      (id: string) =>
        sql`UPDATE automations SET messages = '[{"role":"user"}]',
          updated_at = created_at WHERE id = ${id}`,
      (id: string) =>
        sql`UPDATE automation_triggers
          SET params = (params::jsonb || '{"per_conversation_per_minute": 2}')::text
          WHERE automation_id = ${id}`,
      (id: string) =>
        sql`INSERT INTO automation_triggers (id, automation_id, type, cron_expression, created_at)
          VALUES (${crypto.randomUUID()}, ${id}, 'cron', '0 * * * *', now())`,
    ];
    for (const change of changes) {
      const id = await before("org_456", channel, chat);
      await change(id).execute(database.db);
      await migrate();
      expect((await automations("org_456")).map((r) => r.id)).toContain(id);
      await database.db
        .deleteFrom("automations")
        .where("organization_id", "=", "org_456")
        .execute();
    }
  });

  it("310 makes Dex's one an earlier release added after 309 ran", async () => {
    const { channel, chat } = await provisioned("5511999990005", "org_456");
    await migrate();
    // A pod still on the earlier release provisions the account again.
    await database.db
      .deleteFrom("automations")
      .where("organization_id", "=", "org_456")
      .execute();
    const old = await before("org_456", channel, chat);

    await database.db
      .transaction()
      .execute((trx) => up310(trx as unknown as Kysely<unknown>));

    const [automation, ...others] = await automations("org_456");
    expect(others).toEqual([]);
    expect(automation?.id).not.toBe(old);
    expect(automation).toMatchObject({
      active: true,
      created_by: DEX,
      created_at: DM_CUTOVER_PENDING,
    });

    // One a person deleted since stays deleted.
    await database.db
      .deleteFrom("automations")
      .where("organization_id", "=", "org_456")
      .execute();
    await database.db
      .transaction()
      .execute((trx) => up310(trx as unknown as Kysely<unknown>));
    expect(await automations("org_456")).toEqual([]);
  });

  it("a trigger stamped pending starts at the cutover the code names now", () => {
    setDmCutoverForTest(null);
    expect(triggerStartsAt(DM_CUTOVER_PENDING)).toBe(Date.parse(DM_CUTOVER_AT));
    expect(triggerStartsAt("2026-01-02T03:04:05.000Z")).toBe(
      Date.parse("2026-01-02T03:04:05.000Z"),
    );
  });

  it("changes nothing on a second run", async () => {
    const { channel, chat } = await provisioned("5511999990003", "org_456");
    await before("org_456", channel, chat);
    await migrate();
    const first = await automations("org_456");
    await migrate();
    expect(await automations("org_456")).toEqual(first);
  });
});
