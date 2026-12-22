/**
 * Migration 325 gives an enabled Jira integration's board to its channel
 * connection, moves what names a `channel_message` row to its migration-323
 * copy (making the copy a row the deploy missed), then deletes the
 * `channel_message` rows and the `jira_transition` rows 324 left.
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
import { CredentialVault } from "../src/encryption/credential-vault";
import {
  type AutomationsStorage,
  createAutomationsStorage,
} from "../src/storage/automations";
import { ChannelsStorage } from "../src/storage/channels";
import { JiraIntegrationStorage } from "../src/storage/jira-integrations";
import { copiedTriggerId, up as up323 } from "./323-channel-trigger";
import { up as up325 } from "./325-retire-legacy-triggers";
import {
  down as restoreLegacySchema,
  up as dropLegacySchema,
} from "./326-drop-legacy-jira-columns";

const ORG = "org_1";

describe("migration 325 — retire the legacy triggers", () => {
  let database: StudioDatabase;
  let automations: AutomationsStorage;
  let channels: ChannelsStorage;
  let jira: JiraIntegrationStorage;

  beforeEach(async () => {
    database ??= await connectTestPgDatabase();
    // The schema before migration 326, which this migration ran on.
    await restoreLegacySchema(database.db as unknown as Kysely<unknown>);
    automations = createAutomationsStorage(database.db);
    channels = new ChannelsStorage(database.db);
    jira = new JiraIntegrationStorage(
      database.db,
      new CredentialVault("0".repeat(64)),
    );
    await resetTestPgDatabase(database);
    await seedCommonTestPgFixtures(database);
  });

  afterAll(async () => {
    await dropLegacySchema(database.db as unknown as Kysely<unknown>);
    await closeTestPgDatabase(database);
  });

  const migrate = () => up325(database.db as unknown as Kysely<unknown>);

  const connection = async (source: string, external: string) => {
    const created = await channels.createConnection({
      organizationId: ORG,
      source,
      externalId: external,
    });
    if (!created) throw new Error("connection not created");
    return created.connection.id;
  };

  const automation = () =>
    automations.create({
      organization_id: ORG,
      name: "An automation",
      created_by: "user_1",
      messages: "[]",
      models: "{}",
      virtual_mcp_id: `decopilot_${ORG}`,
    });

  /** A `channel_message` row, as the release before 323 stored one. */
  const legacyRow = async (params: string) => {
    const { id: automationId } = await automation();
    const id = crypto.randomUUID();
    await sql`
      INSERT INTO automation_triggers (id, automation_id, type, params,
        created_at)
      VALUES (${id}, ${automationId}, 'channel_message', ${params},
        '2026-01-02T00:00:00.000Z')
    `.execute(database.db);
    return { id, automationId };
  };

  const trigger = (id: string) =>
    database.db
      .selectFrom("automation_triggers")
      .select(["id", "automation_id", "type", "connection_id", "event_type"])
      .select("params")
      .where("id", "=", id)
      .executeTakeFirst();

  const typeCount = async (type: string) => {
    const { rows } = await sql<{ n: string }>`
      SELECT count(*) AS n FROM automation_triggers WHERE type = ${type}
    `.execute(database.db);
    return Number(rows[0]?.n);
  };

  describe("the Jira board", () => {
    const integration = async (values: {
      enabled: boolean;
      boardId: string | null;
    }) => {
      const saved = await jira.connectSite({
        organizationId: ORG,
        siteUrl: "https://example.atlassian.net",
        email: "bot@example.com",
        apiToken: "token",
        externalId: "example.atlassian.net",
        createdBy: "user_1",
      });
      await sql`
        UPDATE org_jira_integrations
           SET enabled = ${values.enabled}, board_id = ${values.boardId},
               board_name = 'Board'
         WHERE id = ${saved.id}
      `.execute(database.db);
      return saved.connectionId ?? "";
    };

    it("becomes the enabled integration's selection, once", async () => {
      const connectionId = await integration({ enabled: true, boardId: "42" });
      await migrate();
      await migrate();
      expect(await jira.selectedBoardIds(ORG, connectionId)).toEqual(["42"]);
      expect(await jira.listWithBoardsIds()).toHaveLength(1);
    });

    it("is picked again when it was deleted", async () => {
      const connectionId = await integration({ enabled: true, boardId: "42" });
      await channels.ensureConversation(ORG, connectionId, {
        id: "board:42",
        kind: "scrum",
        title: "Team board",
      });
      await channels.setConversationsDeleted(
        ORG,
        connectionId,
        ["board:42"],
        true,
      );
      await migrate();
      expect(await jira.selectedBoardIds(ORG, connectionId)).toEqual(["42"]);
      const [row] = await channels.listConversationRaws(ORG, connectionId);
      expect(row?.id).toBe("board:42");
    });

    it("is left alone on a disabled integration", async () => {
      const connectionId = await integration({ enabled: false, boardId: "42" });
      await migrate();
      expect(await jira.selectedBoardIds(ORG, connectionId)).toEqual([]);
    });
  });

  describe("the channel_message rows", () => {
    it("points a segment, a thread and its fire claims at the 323 copy, then deletes the old row", async () => {
      const whatsapp = await connection("whatsapp", "+550000000001");
      const legacy = await legacyRow(
        JSON.stringify({ connection_ids: [whatsapp] }),
      );
      await up323(database.db as unknown as Kysely<unknown>);
      const copyId = copiedTriggerId(legacy.id, whatsapp);
      expect(await trigger(copyId)).toBeDefined();

      const now = new Date().toISOString();
      await database.db
        .insertInto("threads")
        .values({
          id: "thrd_legacy",
          organization_id: ORG,
          title: "A run",
          description: null,
          status: "completed",
          virtual_mcp_id: "vir_org_1",
          hidden: false,
          created_at: now,
          updated_at: now,
          created_by: "user_1",
          updated_by: null,
          trigger_id: legacy.id,
        })
        .execute();
      await sql`
        INSERT INTO channel_segments (id, organization_id, automation_id,
          trigger_id, segment_key, connection_id, conversation_id,
          anchor_message_id, last_message_at)
        VALUES ('chs_legacy', ${ORG}, ${legacy.automationId}, ${legacy.id},
          'conversation:group-1', ${whatsapp}, 'group-1', 'm-1', now())
      `.execute(database.db);
      await automations.claimTriggerFire(legacy.id, "msg:m-1");

      await migrate();
      await migrate();

      expect(await trigger(legacy.id)).toBeUndefined();
      expect(await typeCount("channel_message")).toBe(0);
      const segment = await database.db
        .selectFrom("channel_segments")
        .select("trigger_id")
        .where("id", "=", "chs_legacy")
        .executeTakeFirstOrThrow();
      expect(segment.trigger_id).toBe(copyId);
      const thread = await database.db
        .selectFrom("threads")
        .select("trigger_id")
        .where("id", "=", "thrd_legacy")
        .executeTakeFirstOrThrow();
      expect(thread.trigger_id).toBe(copyId);
      expect(await automations.triggerFired(copyId, "msg:m-1")).toBe(true);
    });

    it("copies a row 323 missed onto its connection's conversational event, conversation on", async () => {
      const whatsapp = await connection("whatsapp", "+550000000002");
      const site = await connection("jira", "one.example.net");
      const legacy = await legacyRow(
        JSON.stringify({
          connection_ids: [whatsapp, site],
          addressed: "mention_or_reply",
        }),
      );
      await migrate();
      expect(await trigger(legacy.id)).toBeUndefined();
      const copies = await database.db
        .selectFrom("automation_triggers")
        .select(["id", "type", "connection_id", "event_type", "params"])
        .where("automation_id", "=", legacy.automationId)
        .orderBy("event_type")
        .execute();
      const params = JSON.stringify({
        addressed: "mention_or_reply",
        conversation: true,
      });
      expect(copies).toEqual([
        {
          id: copiedTriggerId(legacy.id, site),
          type: "channel_trigger",
          connection_id: site,
          event_type: "comment_created",
          params,
        },
        {
          id: copiedTriggerId(legacy.id, whatsapp),
          type: "channel_trigger",
          connection_id: whatsapp,
          event_type: "message",
          params,
        },
      ]);
    });

    it("copies two missed rows on one connection: a copy made here isn't the org's trigger", async () => {
      const whatsapp = await connection("whatsapp", "+550000000004");
      const params = JSON.stringify({ connection_ids: [whatsapp] });
      const first = await legacyRow(params);
      const second = await legacyRow(params);
      await migrate();
      for (const row of [first, second]) {
        expect(await trigger(copiedTriggerId(row.id, whatsapp))).toMatchObject({
          automation_id: row.automationId,
        });
      }
    });

    it("copies nothing where the org already has a conversation trigger on the connection, and deletes a row that doesn't parse", async () => {
      const whatsapp = await connection("whatsapp", "+550000000003");
      const { id: other } = await automation();
      await automations.addTrigger({
        automation_id: other,
        type: "channel_trigger",
        connection_id: whatsapp,
        event_type: "message",
        params: JSON.stringify({ conversation: true }),
      });
      const legacy = await legacyRow(
        JSON.stringify({ connection_ids: [whatsapp] }),
      );
      const broken = await legacyRow("{not json");
      await migrate();
      expect(await trigger(copiedTriggerId(legacy.id, whatsapp))).toBe(
        undefined,
      );
      expect(await trigger(broken.id)).toBeUndefined();
      expect(await typeCount("channel_message")).toBe(0);
      const onWhatsapp = await database.db
        .selectFrom("automation_triggers")
        .select("automation_id")
        .where("connection_id", "=", whatsapp)
        .execute();
      expect(onWhatsapp).toEqual([{ automation_id: other }]);
    });
  });

  it("deletes the jira_transition rows 324 left, and drops their CHECK", async () => {
    const { id: automationId } = await automation();
    await sql`
      INSERT INTO automation_triggers (id, automation_id, type, column_key,
        from_kind, from_statuses)
      VALUES (${crypto.randomUUID()}, ${automationId}, 'jira_transition',
        'Doing', 'any', '{}')
    `.execute(database.db);
    await migrate();
    expect(await typeCount("jira_transition")).toBe(0);
    const { rows } = await sql<{ n: string }>`
      SELECT count(*) AS n FROM pg_constraint
       WHERE conname = 'chk_jira_transition_trigger'
    `.execute(database.db);
    expect(Number(rows[0]?.n)).toBe(0);
  });
});
