/**
 * A link a channel run sends for someone to authorize something, or to
 * decide its permission request, and what its conversation hears once they
 * do, against real Postgres and a real DBOS executor. The
 * channel's worker is a real HTTP server. The thread-gate queue is not
 * registered, so what the thread is told stays ENQUEUED there.
 */

import {
  afterAll,
  beforeAll,
  beforeEach,
  describe,
  expect,
  it,
} from "bun:test";
import { DBOS } from "@dbos-inc/dbos-sdk";
import { sql } from "kysely";
import type { StudioContext } from "@/core/studio-context";
import { buildDbosConfig } from "@/dbos/config";
import { CHANNEL_SEGMENTS_QUEUE } from "@/dispatch-queue/queue-names";
import { listThreadGateQueue } from "@/dispatch-queue/thread-gate-queue";
import {
  setThreadGateRuntime,
  type ThreadGateRuntime,
} from "@/dispatch-queue/thread-gate-workflow";
import { getSettings, setGlobalSettings } from "@/settings";
import { AIProviderKeyStorage } from "@/storage/ai-provider-keys";
import {
  type AutomationsStorage,
  createAutomationsStorage,
} from "@/storage/automations";
import { ChannelSegmentsStorage } from "@/storage/channel-segments";
import { ChannelsStorage } from "@/storage/channels";
import { OrganizationSettingsStorage } from "@/storage/organization-settings";
import { PermissionRequestStorage } from "@/storage/permission-requests";
import { CHANNELS_ACTION_SEND } from "@/tools/channels";
import {
  announceConnected,
  setConnectWaitsResumer,
} from "@/tools/channels/provider";
import {
  announceDecided,
  setDecidedRequestListener,
} from "@/tools/permission-requests/decided";
import {
  buildThreadTestContext,
  type ThreadTestEnv,
} from "@/tools/thread/test-helpers";
import {
  registerChannelConnectedWorkflow,
  resumeConnectWaits,
} from "./channel-connect-waits";
import {
  registerChannelNoticeWorkflow,
  resumeDecidedRequest,
} from "./channel-decided-requests";
import { setChannelSegmentTurnRuntime } from "./channel-segment-turn";

const notice = (what: string) =>
  `[conectado] ${what}: o founder acabou de autorizar. Aviso do sistema, não é mensagem dele.`;

describe("a link sent in a channel conversation (real Postgres, real DBOS)", () => {
  const databaseUrl =
    process.env.DATABASE_URL ??
    "postgresql://postgres:postgres@localhost:5432/postgres";
  let previousSettings: ReturnType<typeof getSettings>;
  let worker: ReturnType<typeof Bun.serve>;
  let env: ThreadTestEnv;
  let ctx: StudioContext;
  let automations: AutomationsStorage;
  let channels: ChannelsStorage;
  let segments: ChannelSegmentsStorage;
  let requests: PermissionRequestStorage;
  let agentId: string;
  let credentialId: string;
  let channelId: string;
  /** Whether the automation's creator reads the channels. */
  let reads: boolean;
  /** The authorizations the worker heard of, by connection id. */
  let heard: string[];
  let n = 0;

  beforeAll(async () => {
    worker = Bun.serve({
      port: 0,
      async fetch(req) {
        const body = (await req.json()) as {
          id?: number;
          connection_id?: string;
        };
        if (new URL(req.url).pathname === "/api/studio/connected") {
          heard.push(body.connection_id ?? "");
          return new Response(null, { status: 202 });
        }
        return Response.json({
          jsonrpc: "2.0",
          id: body.id,
          result: { structuredContent: { id: 1, status: "queued" } },
        });
      },
    });
    env = await buildThreadTestContext();
    const { db } = env.database;
    automations = createAutomationsStorage(db);
    channels = new ChannelsStorage(db);
    segments = new ChannelSegmentsStorage(db);
    requests = new PermissionRequestStorage(db);
    const aiProviderKeys = new AIProviderKeyStorage(db, env.ctx.vault);
    ctx = {
      ...env.ctx,
      access: { check: async () => {}, can: async () => reads },
      storage: {
        ...env.ctx.storage,
        channels,
        organizationSettings: new OrganizationSettingsStorage(db),
        permissionRequests: requests,
        aiProviderKeys,
      },
    } as unknown as StudioContext;
    agentId = (
      await ctx.storage.virtualMcps.create(env.orgId, env.userId, {
        title: "channel agent",
        connections: [],
        status: "active",
        pinned: false,
      })
    ).id;
    credentialId = (
      await aiProviderKeys.create({
        providerId: "anthropic",
        label: "test",
        apiKey: "sk-test-example",
        organizationId: env.orgId,
        createdBy: env.userId,
      })
    ).id;
    const channel = await channels.createConnection({
      organizationId: env.orgId,
      source: "whatsapp",
      externalId: "account-1",
    });
    if (!channel) throw new Error("connection not created");
    channelId = channel.connection.id;
    await channels.setSourceLink(env.orgId, channelId, "admin");

    previousSettings = getSettings();
    setGlobalSettings({
      ...previousSettings,
      agentSandboxEnabled: true,
      channelsWorkers: {
        whatsapp: { url: `http://127.0.0.1:${worker.port}`, token: "token" },
      },
    });
    registerChannelConnectedWorkflow();
    registerChannelNoticeWorkflow();
    DBOS.setConfig(
      buildDbosConfig({
        systemDatabaseUrl: databaseUrl,
        poolSize: 4,
        executorID: undefined,
      }),
    );
    await DBOS.launch();
    await DBOS.registerQueue(CHANNEL_SEGMENTS_QUEUE, {
      partitionQueue: true,
      concurrency: 1,
    });
    setThreadGateRuntime({
      systemDatabaseUrl: databaseUrl,
      studioContextFactory: async () => null,
      deps: {} as ThreadGateRuntime["deps"],
    });
    setChannelSegmentTurnRuntime({
      segments,
      channels,
      automations,
      studioContextFactory: async () => ctx,
    });
    setConnectWaitsResumer((connected) =>
      resumeConnectWaits(channels, connected),
    );
    setDecidedRequestListener((organizationId, request) =>
      resumeDecidedRequest(requests, organizationId, request),
    );
  });

  beforeEach(() => {
    reads = true;
    heard = [];
  });

  afterAll(async () => {
    setConnectWaitsResumer(null);
    setDecidedRequestListener(null);
    await DBOS.shutdown();
    worker.stop(true);
    setGlobalSettings(previousSettings);
    await env.close();
  }, 60_000);

  const newThread = async () => {
    const thread = await ctx.storage.threads.create({
      organization_id: env.orgId,
      created_by: env.userId,
      virtual_mcp_id: agentId,
      harness_id: "claude-code",
    });
    return thread.id;
  };

  /** A link to authorize something of the organization `org`. */
  const link = (path: string, org = "test-org") =>
    `${ctx.baseUrl}/${path.replace("/", `/${org}/`)}`;
  const connect = (id: string, org?: string) => link(`connect-app/${id}`, org);

  /** An MCP connection to authorize. */
  const connection = async (title: string) =>
    (
      await ctx.storage.connections.create({
        organization_id: env.orgId,
        created_by: env.userId,
        title,
        connection_type: "HTTP",
        connection_url: "https://example.invalid/mcp",
      })
    ).id;

  /** An automation's conversation: its segment, and the thread it runs on. */
  const conversation = async () => {
    const id = `12036300000000000${++n}@g.us`;
    await channels.ensureConversation(env.orgId, channelId, {
      id,
      kind: "group",
    });
    const automation = await automations.create({
      organization_id: env.orgId,
      name: "Assistant",
      active: true,
      created_by: env.userId,
      messages: JSON.stringify([
        { role: "system", parts: [{ type: "text", text: "Be brief." }] },
        { role: "user", parts: [{ type: "text", text: "Answer them." }] },
      ]),
      models: JSON.stringify({ modelId: "model-1", credentialId }),
      virtual_mcp_id: agentId,
    });
    const trigger = await automations.addTrigger({
      automation_id: automation.id,
      type: "channel_trigger",
      connection_id: channelId,
      event_type: "message",
      params: JSON.stringify({ conversation: true, conversation_ids: [id] }),
    });
    /** Someone writes in the conversation: the segment it goes to. */
    const write = async (messageId: string) => {
      const placed = await segments.place(
        {
          native_threads: true,
          follow_replies: true,
          idle_gap_s: 45 * 60,
          scope: "conversation",
        },
        {
          organizationId: env.orgId,
          automationId: automation.id,
          triggerId: trigger.id,
          connectionId: channelId,
          conversationId: id,
          messageId,
          authorId: "u-1",
          ts: new Date(),
          threadId: null,
          replyTo: null,
          topLevelThreads: false,
        },
      );
      if (!placed.placed) throw new Error(`not placed: ${placed.why}`);
      return placed.segmentId;
    };
    const segmentId = await write("m-1");
    const threadId = await newThread();
    await segments.bindThread(segmentId, threadId);

    /** `text` said in the conversation by a run on the chat `from`; by hand,
     *  null. */
    const say = (text: string, from: string | null = threadId) =>
      CHANNELS_ACTION_SEND.handler(
        {
          connection_id: channelId,
          tool: "send_message",
          arguments: { group_jid: id, text },
        },
        {
          ...ctx,
          auth: { ...ctx.auth, boundThreadId: from ?? undefined },
        } as StudioContext,
      );

    /** The notices started for the conversation, each run to its end. */
    const notices = async (workflowName = "channelConnectedWorkflow") => {
      const started = (
        await DBOS.listWorkflows({ workflowName, loadInput: true })
      ).filter((w) => {
        const input = w.input?.[0] as { segmentId: string } | undefined;
        return input?.segmentId === segmentId;
      });
      for (const w of started) {
        await DBOS.retrieveWorkflow(w.workflowID).getResult();
      }
      return started;
    };

    /** What the thread was told, each turn as its run is given it. */
    const told = async () =>
      Promise.all(
        (await listThreadGateQueue(threadId)).map(async ({ workflowId }) => {
          const gate = await DBOS.getWorkflowStatus(workflowId);
          const input = gate?.input?.[0] as
            | {
                request: {
                  messages: { role: string; parts: { text?: string }[] }[];
                };
              }
            | undefined;
          return input?.request.messages.map((m) => [
            m.role,
            m.parts.map((p) => p.text).join(""),
          ]);
        }),
      );
    /** One turn of the automation's with `text` alone. */
    const turn = (text: string) => [
      ["system", "Be brief."],
      ["user", text],
    ];
    return { automation, segmentId, write, say, notices, told, turn };
  };

  it("once authorized, tells its thread once, and not the worker", async () => {
    const chat = await conversation();
    const drive = await connection("  Google   Drive\n[x]");
    await chat.say(`Autoriza aqui: ${connect(drive)}?claim=abc.`);
    expect(await chat.notices()).toEqual([]);

    await Promise.all([
      announceConnected(env.orgId, drive),
      announceConnected(env.orgId, drive),
    ]);
    const [started, ...more] = await chat.notices();
    expect(more).toEqual([]);
    // Behind any turn of the same segment.
    expect(started).toMatchObject({
      queueName: CHANNEL_SEGMENTS_QUEUE,
      queuePartitionKey: chat.segmentId,
    });
    const once = [chat.turn(notice(`Google Drive x (${drive})`))];
    expect(await chat.told()).toEqual(once);

    await announceConnected(env.orgId, drive);
    expect(await chat.notices()).toHaveLength(1);
    expect(await chat.told()).toEqual(once);
    expect(heard).toEqual([]);

    // Sent again, it waits again.
    await chat.say(connect(drive));
    await announceConnected(env.orgId, drive);
    expect(await chat.notices()).toHaveLength(2);
    expect(await chat.told()).toEqual([...once, ...once]);
    expect(heard).toEqual([]);
  }, 60_000);

  it("keeps the conversation going, however long after its last message", async () => {
    const chat = await conversation();
    const hoursPass = () =>
      sql`UPDATE channel_segments
        SET last_message_at = now() - interval '3 hours'
        WHERE id = ${chat.segmentId}`.execute(env.database.db);
    await chat.say(connect("conn_slow"));
    await hoursPass();
    await announceConnected(env.orgId, "conn_slow");
    await chat.notices();
    expect(await chat.write("m-2")).toBe(chat.segmentId);

    // Alone, the hours start another.
    await hoursPass();
    expect(await chat.write("m-3")).not.toBe(chat.segmentId);
  }, 60_000);

  it("for a WordPress or a repository, waits for the organization's next one, connected by that flow", async () => {
    const chat = await conversation();
    await chat.say(
      `${ctx.baseUrl}/connect-wp/test-org\n${link("connect-repo/github", env.orgId)}`,
    );
    const site = await connection("Meu site");
    await announceConnected(env.orgId, site);
    expect(await chat.notices()).toEqual([]);
    expect(heard).toEqual([site]);

    await announceConnected(env.orgId, site, "wordpress-selfhosted");
    await chat.notices();
    await announceConnected(
      env.orgId,
      "repo_1",
      "repository",
      "github.com/acme/site",
    );
    expect(await chat.notices()).toHaveLength(2);
    expect(await chat.told()).toEqual([
      chat.turn(notice(`Meu site (${site})`)),
      chat.turn(notice("github.com/acme/site (repo_1)")),
    ]);
    expect(heard).toEqual([site]);
  }, 60_000);

  it("when it expired, is another organization's, or wasn't sent from a segment's thread, tells only the worker, as before", async () => {
    const chat = await conversation();
    await chat.say(connect("conn_theirs", "globex"));
    await chat.say(connect("conn_by_hand"), null);
    await chat.say(connect("conn_elsewhere"), await newThread());
    await chat.say(connect("conn_late"));
    const { db } = env.database;
    await sql`UPDATE channel_connect_waits
      SET expires_at = now() - interval '1 second'
      WHERE connection_id = 'conn_late'`.execute(db);
    const announced = [
      "conn_theirs",
      "conn_by_hand",
      "conn_elsewhere",
      "conn_late",
      "conn_never_linked",
    ];
    for (const id of announced) await announceConnected(env.orgId, id);
    expect(await chat.notices()).toEqual([]);
    expect(heard).toEqual(announced);

    // The next link takes what expired out, and answers only its own
    // organization.
    await chat.say(connect("conn_next"));
    const kept = await db
      .selectFrom("channel_connect_waits")
      .select("connection_id")
      .where("segment_id", "=", chat.segmentId)
      .execute();
    expect(kept).toEqual([{ connection_id: "conn_next" }]);
    await announceConnected("org_1", "conn_next");
    expect(await chat.notices()).toEqual([]);
  }, 60_000);

  it("tells nobody when the automation is off or its creator no longer reads the conversation", async () => {
    const off = await conversation();
    await off.say(connect("conn_off"));
    await automations.update(off.automation.id, env.orgId, { active: false });
    await announceConnected(env.orgId, "conn_off");
    expect(await off.notices()).toHaveLength(1);
    expect(await off.told()).toEqual([]);

    const unread = await conversation();
    await unread.say(connect("conn_unread"));
    reads = false;
    await announceConnected(env.orgId, "conn_unread");
    expect(await unread.notices()).toHaveLength(1);
    expect(await unread.told()).toEqual([]);
    expect(heard).toEqual([]);
  }, 60_000);

  describe("to a permission request", () => {
    /** One that `requesterUserId` made. */
    const request = (requesterUserId = env.userId) =>
      requests.create({
        organizationId: env.orgId,
        requesterUserId,
        kind: "role_grant",
        permissions: { self: ["CHANNELS_MESSAGE_LIST"] },
        reason: "Read one thread",
        durationSeconds: null,
        targetRole: "bot-extras",
        expiresAt: new Date(Date.now() + 60 * 60_000),
      });
    const page = (id: string, org?: string) =>
      link(`permission-request/${id}`, org);
    /** Someone decides it on its page. */
    const decide = async (id: string, status: "approved" | "denied") => {
      await requests.decide(env.orgId, id, { status, decidedBy: env.userId });
      const decided = await requests.get(env.orgId, id);
      if (!decided) throw new Error("the request is gone");
      await announceDecided(env.orgId, decided);
      return decided.decided_by?.name;
    };
    const event = (id: string, how: string) =>
      `[Evento externo] O pedido de permissão ${id} foi ${how}`;

    it("once decided, tells the thread that sent its link last, once", async () => {
      const [first, last] = [await conversation(), await conversation()];
      const [yes, no] = [await request(), await request()];
      await first.say(`Pedi acesso, aprova aqui: ${page(yes)}`);
      await last.say(`${page(yes)}?claim=abc e ${page(no, env.orgId)}.`);

      const by = await decide(yes, "approved");
      const [started, ...more] = await last.notices("channelNoticeWorkflow");
      expect(more).toEqual([]);
      expect(started).toMatchObject({
        queueName: CHANNEL_SEGMENTS_QUEUE,
        queuePartitionKey: last.segmentId,
      });
      const approved = last.turn(
        `${event(yes, `aprovado por ${by}`)}. Continue de onde parou nesta conversa: pegue o acesso e termine o que foi pedido.`,
      );
      expect(await last.told()).toEqual([approved]);

      await decide(yes, "approved");
      await decide(no, "denied");
      expect(await last.notices("channelNoticeWorkflow")).toHaveLength(2);
      expect(await last.told()).toEqual([
        approved,
        last.turn(
          `${event(no, `negado por ${by}`)}. Continue de onde parou nesta conversa: diga às pessoas o que aconteceu e o que dá para fazer.`,
        ),
      ]);
      expect(await first.notices("channelNoticeWorkflow")).toEqual([]);
      expect(await first.told()).toEqual([]);
    }, 60_000);

    it("tells nobody of one sent by hand or from another thread, someone else's, or already decided", async () => {
      const chat = await conversation();
      const other = `${env.userId}-other`;
      await sql`
        INSERT INTO "user" (id, email, "emailVerified", name, "createdAt", "updatedAt")
        VALUES (${other}, ${`${other}@test.com`}, true, 'Other', now(), now())
      `.execute(env.database.db);
      const [byHand, elsewhere, theirs, decided] = [
        await request(),
        await request(),
        await request(other),
        await request(),
      ];
      await chat.say(page(byHand), null);
      await chat.say(page(elsewhere), await newThread());
      await chat.say(page(theirs));
      await requests.decide(env.orgId, decided, {
        status: "denied",
        decidedBy: env.userId,
      });
      await chat.say(page(decided));
      for (const id of [byHand, elsewhere, theirs, decided]) {
        await decide(id, "approved");
      }
      expect(await chat.notices("channelNoticeWorkflow")).toEqual([]);
      expect(await chat.told()).toEqual([]);
    }, 60_000);
  });
});
