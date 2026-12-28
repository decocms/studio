/**
 * Real-Postgres coverage for which connections Dex's two runs in a founder's
 * direct chat reach: a turn of the DM automation and the morning follow-up,
 * each as the real code starts it (`buildStreamRequest`,
 * `createAutomationRunThread`), get the org's as its home chat does; every
 * run that only looks like one keeps its agent's own.
 */
import { afterAll, beforeEach, describe, expect, test } from "bun:test";
import { getDecopilotId } from "@decocms/shared/sdk";
import { sql } from "kysely";
import { buildStreamRequest } from "@/automations/build-stream-request";
import type { StudioContext } from "@/core/studio-context";
import type { StudioDatabase } from "@/database";
import {
  closeTestPgDatabase,
  connectTestPgDatabase,
  resetTestPgDatabase,
  seedCommonTestPgFixtures,
} from "@/database/test-db-pg";
import { CredentialVault } from "@/encryption/credential-vault";
import { createAutomationsStorage } from "@/storage/automations";
import { ChannelsStorage } from "@/storage/channels";
import { ConnectionStorage } from "@/storage/connection";
import { TaskBoardStorage } from "@/storage/task-board";
import { SqlThreadStorage } from "@/storage/threads";
import type { Automation } from "@/storage/types";
import {
  DM_SOURCE_CONNECTION_ENV,
  ensureDmAutomation,
  ensureMorningFollowUp,
} from "@/tools/channel-accounts/dm-channel";
import { SandboxDispatchClient } from "./sandbox-dispatch-client";

const SOURCE_ORG = "org_1";
const ORG = "org_456";
const DEX = "user_dex";
const FOUNDER = "user_1";
const PHONE = "5511999990000";
const CHAT = `${PHONE}@s.whatsapp.net`;

describe("connections of Dex's runs in a founder's direct chat", () => {
  let database: StudioDatabase;
  let automations: ReturnType<typeof createAutomationsStorage>;
  let channels: ChannelsStorage;
  let source: string;
  let channel: string;
  let connection: string;
  const envBefore = process.env[DM_SOURCE_CONNECTION_ENV];

  beforeEach(async () => {
    database ??= await connectTestPgDatabase();
    await resetTestPgDatabase(database);
    await seedCommonTestPgFixtures(database);
    automations = createAutomationsStorage(database.db);
    channels = new ChannelsStorage(database.db);
    await sql`
      INSERT INTO "user" (id, email, "emailVerified", name, "createdAt", "updatedAt")
      VALUES (${DEX}, 'dex@deco.bot', true, 'Dex', now(), now())
    `.execute(database.db);
    // `channels` isn't truncated between tests: a number of its own each.
    source = await number();
    process.env[DM_SOURCE_CONNECTION_ENV] = source;
    channel = await channelOver(source, DEX);
    const input = {
      organizationId: ORG,
      dexId: DEX,
      connectionId: channel,
      account: { channel: "whatsapp", accountId: PHONE } as const,
    };
    expect(await ensureDmAutomation(database.db, input)).toBe("added");
    expect(await ensureMorningFollowUp(database.db, input)).toBe("added");
    connection = (
      await new ConnectionStorage(
        database.db,
        new CredentialVault(CredentialVault.generateKey()),
      ).create({
        organization_id: ORG,
        created_by: FOUNDER,
        title: "Analytics",
        connection_type: "HTTP",
        connection_url: "https://mcp.example.com/mcp",
        status: "active",
      })
    ).id;
  });

  afterAll(async () => {
    if (envBefore === undefined) delete process.env[DM_SOURCE_CONNECTION_ENV];
    else process.env[DM_SOURCE_CONNECTION_ENV] = envBefore;
    await closeTestPgDatabase(database);
  });

  const number = async () => {
    const created = await channels.createConnection({
      organizationId: SOURCE_ORG,
      source: "whatsapp",
      externalId: `number-${crypto.randomUUID()}`,
    });
    if (!created) throw new Error("connection not created");
    return created.connection.id;
  };

  const channelOver = async (originId: string, createdBy: string) => {
    const created = await channels.createVirtualConnection({
      organizationId: ORG,
      source: "whatsapp",
      externalId: `virtual:${originId}:${createdBy}`,
      createdBy,
      encryptedKey: "encrypted",
      originId,
    });
    if (!created) throw new Error("virtual connection not created");
    return created.id;
  };

  const named = async (name: string) => {
    const row = await database.db
      .selectFrom("automations")
      .select("id")
      .where("organization_id", "=", ORG)
      .where("name", "=", name)
      .executeTakeFirstOrThrow();
    return (await automations.findById(row.id, ORG)) as Automation;
  };

  /** The DM's trigger: on the chat's connection, beside the built-in's own
   *  on every connection. */
  const triggerOf = (automation: Automation) =>
    database.db
      .selectFrom("automation_triggers")
      .selectAll()
      .where("automation_id", "=", automation.id)
      .where("connection_id", "is not", null)
      .executeTakeFirstOrThrow();

  const catchAllOf = (automation: Automation) =>
    database.db
      .selectFrom("automation_triggers")
      .selectAll()
      .where("automation_id", "=", automation.id)
      .where("connection_id", "is", null)
      .executeTakeFirstOrThrow();

  /** An automation as a person or Dex makes it through the tools. */
  const automationBy = (createdBy: string) =>
    automations.create({
      organization_id: ORG,
      name: "Dex on WhatsApp",
      active: true,
      created_by: createdBy,
      messages: "[]",
      models: "{}",
      virtual_mcp_id: getDecopilotId(ORG),
    });

  /** What a run `automation` starts by `triggerId` (null: a follow-up, a
   *  manual Run) reaches, dispatched as production does. */
  const reaches = async (
    automation: Automation,
    triggerId: string | null,
    opts: {
      userId?: string;
      runMetadata?: Record<string, string>;
      settings?: {
        flags?: Record<string, unknown>;
        coding_agent_mcp_excluded?: string[];
      };
    } = {},
  ) => {
    const threadId = await automations.createAutomationRunThread(
      automation,
      triggerId,
      "claude-code",
    );
    const request = buildStreamRequest(
      automation,
      triggerId,
      threadId,
      { credentialId: "cred", thinking: { id: "model" } },
      opts.runMetadata,
      "claude-code",
    );
    const ctx = {
      db: database.db,
      metadata: { runMetadata: request.runMetadata },
      storage: {
        connections: new ConnectionStorage(
          database.db,
          new CredentialVault(CredentialVault.generateKey()),
        ),
        taskBoard: new TaskBoardStorage(database.db),
      },
    } as unknown as StudioContext;
    const client = new SandboxDispatchClient({
      ctx,
      harnessId: "claude-code",
      virtualMcpId: request.agent.id,
      branch: `thread:${threadId}`,
      triggerId: request.triggerId,
      fenceToken: "fence",
      credential: null,
    });
    const { candidates } = await client["orgMcpConnections"](
      { id: ORG, slug: "org-456" },
      opts.userId ?? request.userId,
      Promise.resolve(null),
      Promise.resolve((opts.settings ?? null) as never),
      new SqlThreadStorage(database.db).get(threadId, ORG),
    );
    return candidates.map((c) => c.id);
  };

  const dm = () => named("Dex");
  const morning = () => named("Melhoria da manhã (9h)");

  test("a turn of the DM automation and the morning run reach the org's connections", async () => {
    const dexDm = await dm();
    expect(dexDm.system_key).toBe("dex");
    expect(await reaches(dexDm, (await triggerOf(dexDm)).id)).toEqual([
      connection,
    ]);
    expect(await reaches(await morning(), null)).toEqual([connection]);
  });

  test("a turn of Dex's trigger on every channel reaches none", async () => {
    const dex = await dm();
    expect(await reaches(dex, (await catchAllOf(dex)).id)).toEqual([]);
  });

  test("still do after a person renamed and edited them, and never an excluded connection", async () => {
    const runs: [Automation, string | null][] = [
      [await dm(), (await triggerOf(await dm())).id],
      [await morning(), null],
    ];
    for (const [automation, triggerId] of runs) {
      const edited = await automations.update(automation.id, ORG, {
        name: "Renamed",
        messages: "[]",
      });
      expect(await reaches(edited, triggerId)).toEqual([connection]);
      expect(
        await reaches(edited, triggerId, {
          settings: { coding_agent_mcp_excluded: [connection] },
        }),
      ).toEqual([]);
      expect(
        await reaches(edited, triggerId, {
          settings: { flags: { home_chat_org_connections: false } },
        }),
      ).toEqual([]);
    }
  });

  test("a person's automation, though shaped and named as Dex's, reaches none", async () => {
    const dexTrigger = await triggerOf(await dm());
    const own = await automationBy(FOUNDER);
    const trigger = await automations.addTrigger({
      automation_id: own.id,
      type: "channel_trigger",
      connection_id: dexTrigger.connection_id,
      event_type: dexTrigger.event_type,
      params: dexTrigger.params,
    });
    expect(await reaches(own, trigger.id)).toEqual([]);
    expect(await reaches(own, null)).toEqual([]);
  });

  test("a webhook or cron trigger a person adds to Dex's automations reaches none, whatever its metadata", async () => {
    const dexDm = await dm();
    const params = (await triggerOf(dexDm)).params;
    for (const automation of [dexDm, await morning()]) {
      for (const type of ["webhook", "cron"] as const) {
        const trigger = await automations.addTrigger({
          automation_id: automation.id,
          type,
          ...(type === "cron" ? { cron_expression: "0 12 * * *" } : {}),
          params,
        });
        expect(
          await reaches(automation, trigger.id, {
            runMetadata: {
              runClass: "",
              triggerId: (await triggerOf(dexDm)).id,
              automation_id: (await morning()).id,
            },
          }),
        ).toEqual([]);
      }
    }
  });

  test("a trigger of Dex's on other chats, or on a channel that is not the founder's, reaches none", async () => {
    const dexTrigger = await triggerOf(await dm());
    const config = JSON.parse(dexTrigger.params ?? "{}");
    const elsewhere = await channelOver(await number(), DEX);
    const persons = await channelOver(source, FOUNDER);
    const theirs = dexTrigger.connection_id;
    for (const [change, connectionId] of [
      [{ thread_id: undefined }, theirs],
      [{ conversation_ids: [CHAT, "group-1"] }, theirs],
      [{ conversation_ids: undefined }, theirs],
      [{}, elsewhere],
      [{}, persons],
      [{}, source],
    ] as const) {
      const automation = await automationBy(DEX);
      const trigger = await automations.addTrigger({
        automation_id: automation.id,
        type: "channel_trigger",
        connection_id: connectionId,
        event_type: "message",
        params: JSON.stringify({ ...config, ...change }),
      });
      expect(await reaches(automation, trigger.id)).toEqual([]);
    }
  });

  test("another follow-up Dex schedules in the chat, and the DM automation's manual Run, reach none", async () => {
    expect(await reaches(await dm(), null)).toEqual([]);
    for (const cron of [null, "0 12 * * *", "0 15 * * *"]) {
      const automation = await automationBy(DEX);
      await channels.createFollowUp({
        organizationId: ORG,
        automationId: automation.id,
        connectionId: channel,
        conversationId: CHAT,
        fireAt: new Date(),
        cron,
        maxPending: 10,
        maxRecent: 10,
        recentSince: new Date(0),
      });
      expect(await reaches(automation, null)).toEqual([]);
      if (cron !== "0 15 * * *") continue;
      // Nor once the chat has no morning one before it.
      await database.db
        .deleteFrom("automations")
        .where("organization_id", "=", ORG)
        .where("id", "!=", automation.id)
        .execute();
      expect(await reaches(automation, null)).toEqual([]);
    }
  });

  test("a person writing in the morning run's chat, or a deployment with no number, gets none this way", async () => {
    expect(await reaches(await morning(), null, { userId: FOUNDER })).toEqual(
      [],
    );
    delete process.env[DM_SOURCE_CONNECTION_ENV];
    const dexDm = await dm();
    expect(await reaches(dexDm, (await triggerOf(dexDm)).id)).toEqual([]);
    expect(await reaches(await morning(), null)).toEqual([]);
  });
});
