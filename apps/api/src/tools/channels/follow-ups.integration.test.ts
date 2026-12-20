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
import { ChannelsStorage, paceFollowUps } from "../../storage/channels";
import { OrganizationSettingsStorage } from "../../storage/organization-settings";
import { followUpContext, planFire } from "./dbos-follow-ups";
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

  /** An owner, or with `without`, a custom role holding every tool but it. */
  const ctx = (threadId?: string, without?: string): StudioContext =>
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
            without
              ? !Object.values(p).flat().includes(without)
              : resolveBuiltinRolePermission(
                  "owner",
                  p,
                  getCachedBuiltinRoleStatements(),
                ) === "grant",
        } as unknown as BoundAuthClient,
        without ? "sender" : "owner",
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
    input: Partial<{
      connection_id: string;
      conversation_id: string;
      at: string;
      every: string;
      note: string;
    }> = {},
    threadId?: string,
    without?: string,
  ) =>
    CHANNELS_FOLLOW_UP_SCHEDULE.handler(
      {
        connection_id: connectionId,
        conversation_id: CONVERSATION,
        ...(input.every
          ? {}
          : { at: new Date(Date.now() + 9 * HOUR).toISOString() }),
        note: "The idea for the launch",
        ...input,
      },
      ctx(threadId, without),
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
        cron: null,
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

  it("ends a chain: 10 scheduled in a week, even all fired, and the next is refused", async () => {
    await sql`DELETE FROM channel_follow_ups`.execute(database.db);
    for (let i = 0; i < 10; i++) {
      await channels.markFollowUpFired((await schedule()).id);
    }
    expect(await pending()).toBe(0);
    await expect(schedule()).rejects.toThrow(
      "10 follow-ups scheduled this week",
    );
    await sql`UPDATE channel_follow_ups SET created_at = now() - interval '8 days'`.execute(
      database.db,
    );
    await schedule();
  });

  it("refuses a caller who couldn't cancel it, leaving nothing behind", async () => {
    await sql`DELETE FROM channel_follow_ups`.execute(database.db);
    const before = (await automations.list(ORG_ID)).length;
    await expect(schedule({}, undefined, "AUTOMATION_DELETE")).rejects.toThrow(
      "permission to delete automations",
    );
    expect((await automations.list(ORG_ID)).length).toBe(before);
    expect(await pending()).toBe(0);
    await schedule({}, undefined, "AUTOMATION_RUN");
  });

  it("a recurring one is due to the sweep at each run, which moves it on once", async () => {
    await sql`DELETE FROM channel_follow_ups`.execute(database.db);
    const out = await schedule({ every: "0 12 * * *" }, "thrd_dm");
    expect(new Date(out.at).getUTCHours()).toBe(12);
    // No cron trigger: the sweep is what runs it, so it can wait for silence.
    expect(await automations.listTriggers(out.automation_id)).toEqual([]);
    const automation = await automations.findById(out.automation_id, ORG_ID);
    expect(automation?.virtual_mcp_id).toBe("vir_dex");
    expect(JSON.stringify(automation?.messages)).toContain(CONVERSATION);
    const [due] = await channels.dueFollowUps(
      new Date(Date.now() + 2 * 24 * HOUR),
      10,
    );
    expect(due).toMatchObject({ id: out.id, cron: "0 12 * * *" });
    const next = new Date(Date.parse(out.at) + 24 * HOUR);
    await channels.rescheduleFollowUp(out.id, new Date(out.at), next);
    // A second tick that read the same run moves nothing.
    await channels.rescheduleFollowUp(
      out.id,
      new Date(out.at),
      new Date(Date.parse(out.at) + 48 * HOUR),
    );
    const [moved] = await channels.dueFollowUps(
      new Date(Date.now() + 40 * 24 * HOUR),
      10,
    );
    expect(moved?.fireAt).toBe(next.toISOString());
    // Never fired: it counts toward the conversation's 5.
    expect(await pending()).toBe(1);
  });

  it("fires a one-off once, and a recurring one at each run unless the person was silent a week", () => {
    const now = new Date("2026-12-18T12:00:30Z");
    const fireAt = "2026-12-18T12:00:00.000Z";
    expect(planFire({ id: "chfu_1", fireAt, cron: null }, null, now)).toEqual({
      fire: true,
      key: "chfu_1",
      next: null,
    });
    const daily = { id: "chfu_2", fireAt, cron: "0 12 * * *" };
    const wrote = (daysAgo: number) => now.getTime() - daysAgo * 24 * HOUR;
    expect(planFire(daily, wrote(1), now)).toEqual({
      fire: true,
      key: `chfu_2:${fireAt}`,
      next: new Date("2026-12-19T12:00:00Z"),
    });
    expect(planFire(daily, wrote(6.9), now).fire).toBe(true);
    expect(planFire(daily, wrote(7.1), now)).toMatchObject({
      fire: false,
      next: new Date("2026-12-19T12:00:00Z"),
    });
    // Never wrote: silent. Unread: not known silent, so it runs.
    expect(planFire(daily, null, now).fire).toBe(false);
    expect(planFire(daily, undefined, now).fire).toBe(true);
  });

  it("fires every one-off due in a tick, but one recurring one, each in its turn", () => {
    const once = [
      { id: "once_1", cron: null },
      { id: "once_2", cron: null },
    ];
    const daily = ["a", "b", "c"].map((id) => ({ id, cron: "0 12 * * *" }));
    const at = (minute: number) =>
      new Date(Date.parse("2026-12-18T12:00:00Z") + minute * 60_000);
    const ids = (minute: number, due = [...once, ...daily]) =>
      paceFollowUps(due, at(minute)).map((f) => f.id);
    expect(ids(0)).toHaveLength(3);
    expect(ids(0).slice(0, 2)).toEqual(["once_1", "once_2"]);
    // One that stays due (it keeps failing) doesn't keep the turn.
    expect([0, 1, 2].map((m) => ids(m, daily)[0]).sort()).toEqual([
      "a",
      "b",
      "c",
    ]);
    expect(paceFollowUps([], at(0))).toEqual([]);
    expect(ids(0, once)).toEqual(["once_1", "once_2"]);
  });

  it("refuses a recurring one more often than every 12 hours, or not a cron, leaving nothing", async () => {
    await sql`DELETE FROM channel_follow_ups`.execute(database.db);
    const before = (await automations.list(ORG_ID)).length;
    await expect(schedule({ every: "0 */6 * * *" })).rejects.toThrow(
      "at most every 12 hours",
    );
    await expect(schedule({ every: "every day at 9" })).rejects.toThrow(
      "isn't a cron expression",
    );
    expect((await automations.list(ORG_ID)).length).toBe(before);
    const parse = (extra: object) =>
      CHANNELS_FOLLOW_UP_SCHEDULE.inputSchema.safeParse({
        connection_id: connectionId,
        conversation_id: CONVERSATION,
        note: "x",
        ...extra,
      }).success;
    expect(parse({})).toBe(false);
    expect(
      parse({ at: "2026-12-19T09:00:00-03:00", every: "0 12 * * *" }),
    ).toBe(false);
  });

  it("drops a follow-up and its automation a day after it fired", async () => {
    await sql`DELETE FROM channel_follow_ups`.execute(database.db);
    const old = await schedule();
    const recent = await schedule();
    await channels.markFollowUpFired(old.id);
    await channels.markFollowUpFired(recent.id);
    await sql`UPDATE channel_follow_ups SET fired_at = now() - interval '2 days' WHERE id = ${old.id}`.execute(
      database.db,
    );
    expect(
      await channels.dropFiredFollowUps(new Date(Date.now() - 24 * HOUR), 50),
    ).toBe(1);
    expect(await automations.findById(old.automation_id, ORG_ID)).toBeNull();
    expect(
      await automations.findById(recent.automation_id, ORG_ID),
    ).not.toBeNull();
    const { rows } = await sql<{ id: string }>`
      SELECT id FROM channel_follow_ups`.execute(database.db);
    expect(rows.map((r) => r.id)).toEqual([recent.id]);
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
