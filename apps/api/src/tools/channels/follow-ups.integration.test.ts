import { afterAll, beforeAll, describe, expect, it } from "bun:test";
import { sql } from "kysely";
import { getDecopilotId } from "@decocms/shared/sdk";
import {
  getCachedBuiltinRoleStatements,
  resolveBuiltinRolePermission,
} from "../../auth/builtin-role-permission";
import { AccessControl } from "../../core/access-control";
import type { BoundAuthClient, StudioContext } from "../../core/studio-context";
import type { StudioDatabase } from "../../database";
import {
  closeTestPgDatabase,
  connectTestPgDatabase,
  resetTestPgDatabase,
  seedCommonTestPgFixtures,
} from "../../database/test-db-pg";
import { createAutomationsStorage } from "../../storage/automations";
import { ChannelsStorage } from "../../storage/channels";
import { OrganizationSettingsStorage } from "../../storage/organization-settings";
import { followUpContext } from "./dbos-follow-ups";
import { CHANNELS_FOLLOW_UP_SCHEDULE } from "./index";

const ORG_ID = "org_123";
const USER_ID = "user_1";
const CONVERSATION = "5500000000001@s.whatsapp.net";
const HOUR = 60 * 60 * 1000;

describe("CHANNELS_FOLLOW_UP_SCHEDULE", () => {
  let database: StudioDatabase;
  let channels: ChannelsStorage;
  let automations: ReturnType<typeof createAutomationsStorage>;
  let connectionId: string;
  let threads: Record<string, { virtual_mcp_id: string }>;

  const ctx = (threadId?: string): StudioContext =>
    ({
      auth: { user: { id: USER_ID, role: "owner" }, boundThreadId: threadId },
      organization: { id: ORG_ID, slug: ORG_ID, name: ORG_ID },
      access: new AccessControl(
        USER_ID,
        "CHANNELS_FOLLOW_UP_SCHEDULE",
        {
          isApiKeyPrincipal: false,
          hasPermission: async (
            p: Parameters<BoundAuthClient["hasPermission"]>[0],
          ) =>
            resolveBuiltinRolePermission(
              "owner",
              p,
              getCachedBuiltinRoleStatements(),
            ) === "grant",
        } as unknown as BoundAuthClient,
        "owner",
        "self",
        undefined,
        ORG_ID,
      ),
      storage: {
        channels,
        automations,
        organizationSettings: new OrganizationSettingsStorage(database.db),
        threads: { get: async (id: string) => threads[id] ?? null },
      },
      db: database.db,
    }) as unknown as StudioContext;

  const schedule = (
    input: Partial<{ conversation_id: string; at: string; note: string }> = {},
    threadId?: string,
  ) =>
    CHANNELS_FOLLOW_UP_SCHEDULE.handler(
      {
        connection_id: connectionId,
        conversation_id: CONVERSATION,
        at: new Date(Date.now() + 9 * HOUR).toISOString(),
        note: "The idea for the launch",
        ...input,
      },
      ctx(threadId),
    );

  const pending = async () =>
    (
      await sql<{ n: number }>`
        SELECT count(*)::int AS n FROM channel_follow_ups
        WHERE fired_at IS NULL AND organization_id = ${ORG_ID}
      `.execute(database.db)
    ).rows[0]?.n;

  beforeAll(async () => {
    database = await connectTestPgDatabase();
    await resetTestPgDatabase(database);
    await seedCommonTestPgFixtures(database);
    channels = new ChannelsStorage(database.db);
    automations = createAutomationsStorage(database.db);
    await new OrganizationSettingsStorage(database.db).upsert(ORG_ID, {
      flags: { channels_enabled: true },
    });
    const created = await channels.createConnection({
      organizationId: ORG_ID,
      source: "whatsapp",
      externalId: "account-1",
    });
    if (!created) throw new Error("connection not created");
    connectionId = created.connection.id;
    await channels.ingest(ORG_ID, connectionId, [
      {
        type: "message.upsert",
        message: {
          id: "m-1",
          conversation_id: CONVERSATION,
          ts: new Date("2026-12-17T03:50:00Z"),
          text: "manda amanhã",
        },
      },
    ]);
    threads = { thrd_dm: { virtual_mcp_id: "vir_dex" } };
  });

  afterAll(async () => {
    await closeTestPgDatabase(database);
  });

  it("stores the follow-up and an automation of the chat's agent that carries the note", async () => {
    const at = new Date(Date.now() + 9 * HOUR);
    const out = await schedule({ at: at.toISOString() }, "thrd_dm");
    expect(out.at).toBe(at.toISOString());
    const automation = await automations.findById(out.automation_id, ORG_ID);
    expect(automation?.virtual_mcp_id).toBe("vir_dex");
    expect(automation?.created_by).toBe(USER_ID);
    expect(JSON.stringify(automation?.messages)).toContain(
      "The idea for the launch",
    );

    expect(await channels.dueFollowUps(new Date(), 10)).toEqual([]);
    const due = await channels.dueFollowUps(new Date(at.getTime() + 1), 10);
    expect(due).toEqual([
      {
        id: out.id,
        organizationId: ORG_ID,
        automationId: out.automation_id,
        createdBy: USER_ID,
        connectionId,
        conversationId: CONVERSATION,
        fireAt: at.toISOString(),
      },
    ]);
    await channels.markFollowUpFired(out.id);
    expect(await channels.dueFollowUps(new Date(at.getTime() + 1), 10)).toEqual(
      [],
    );
  });

  it("runs on Decopilot when scheduled outside a chat", async () => {
    const out = await schedule();
    const automation = await automations.findById(out.automation_id, ORG_ID);
    expect(automation?.virtual_mcp_id).toBe(getDecopilotId(ORG_ID));
  });

  it("refuses a time under a minute or over 30 days away", async () => {
    for (const ms of [-HOUR, 10_000, 31 * 24 * HOUR]) {
      await expect(
        schedule({ at: new Date(Date.now() + ms).toISOString() }),
      ).rejects.toThrow("between a minute and 30 days");
    }
  });

  it("refuses an offset-less time and a conversation the connection doesn't hold", async () => {
    expect(
      CHANNELS_FOLLOW_UP_SCHEDULE.inputSchema.safeParse({
        connection_id: connectionId,
        conversation_id: CONVERSATION,
        at: "2026-12-18T09:00:00",
        note: "x",
      }).success,
    ).toBe(false);
    await expect(
      schedule({ conversation_id: "nobody@s.whatsapp.net" }),
    ).rejects.toThrow("can't read that conversation");
  });

  it("holds 5 pending per conversation and leaves no automation behind a refusal", async () => {
    await sql`DELETE FROM channel_follow_ups`.execute(database.db);
    for (let i = 0; i < 5; i++) await schedule();
    const before = (await automations.list(ORG_ID)).length;
    await expect(schedule()).rejects.toThrow("5 follow-ups pending");
    expect((await automations.list(ORG_ID)).length).toBe(before);
    expect(await pending()).toBe(5);
  });

  it("is cancelled with its automation", async () => {
    await sql`DELETE FROM channel_follow_ups`.execute(database.db);
    const out = await schedule();
    await automations.delete(out.automation_id, ORG_ID);
    expect(await pending()).toBe(0);
  });

  it("starts its turn with the conversation, its latest messages and where a reply goes", () => {
    const [event] = followUpContext(
      { connectionId: "chan_1", conversationId: CONVERSATION },
      [
        { id: "m-1", ts: "2026-12-17T03:49:00Z", author: "P", text: "oi" },
        { id: "m-2", ts: "2026-12-17T03:50:00Z", author: "P", text: "amanhã" },
      ],
    );
    expect(event?.parts[0]).toMatchObject({
      type: "data-trigger-event",
      data: {
        source: "channels",
        data: {
          conversation_id: CONVERSATION,
          reply: { message_id: "m-2" },
          messages: [{ id: "m-1" }, { id: "m-2" }],
        },
      },
    });
    const [none] = followUpContext(
      { connectionId: "chan_1", conversationId: CONVERSATION },
      [],
    );
    expect(none?.parts[0]).toMatchObject({ data: { data: { reply: null } } });
  });
});
