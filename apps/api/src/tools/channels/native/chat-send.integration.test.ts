/**
 * The deco.chat send queue against real Postgres and a real DBOS executor:
 * a room takes 30 lines a minute and the next one waits its turn, while
 * another room isn't held up. The bot's token is read from the connection's
 * stored credential when a line posts. deco.chat is a fake at the network
 * edge.
 */
process.env.ENCRYPTION_KEY ??= Buffer.from("0".repeat(32)).toString("base64");

import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { ChannelRefusal } from "../refusal";
import { DBOS } from "@dbos-inc/dbos-sdk";
import { buildDbosConfig } from "@/dbos/config";
import type { StudioDatabase } from "@/database";
import {
  closeTestPgDatabase,
  connectTestPgDatabase,
  seedCommonTestPgFixtures,
} from "@/database/test-db-pg";
import { CredentialVault } from "@/encryption/credential-vault";
import { getSettings } from "@/settings";
import { ChannelCredentialStorage } from "@/storage/channel-credentials";
import { ChannelsStorage } from "@/storage/channels";
import { chatBotOf } from "./chat";
import { __setDecoChatForTesting } from "./chat-client";
import {
  __stopChatSendQueueForTesting,
  type ChatSend,
  chatSendWorkflowId,
  MAX_WAITING,
  registerChatSendQueue,
  registerChatSendWorkflow,
  sendChatLine,
  setChatSendRuntime,
} from "./chat-send";

const ORG_ID = "org_1";
const BOT_ID = "0123456789abcdef";

describe("the deco.chat send queue (real Postgres, real DBOS)", () => {
  const databaseUrl =
    process.env.DATABASE_URL ??
    "postgresql://postgres:postgres@localhost:5432/postgres";
  let database: StudioDatabase;
  let connectionId: string;
  // Ids of this run, so rows left by earlier runs don't count.
  const run = crypto.randomUUID().slice(0, 8);
  const posted: { room: string; auth: string | null }[] = [];

  beforeAll(async () => {
    database = await connectTestPgDatabase();
    await seedCommonTestPgFixtures(database);
    const credentials = new ChannelCredentialStorage(
      database.db,
      new CredentialVault(getSettings().encryptionKey),
    );
    const connection = await new ChannelsStorage(
      database.db,
    ).createNativeConnection(ORG_ID, {
      source: "chat",
      externalId: `bot-send-${run}`,
      name: "Example bot",
      kind: "bot",
      createdBy: "user_1",
    });
    connectionId = connection.id;
    await credentials.set(ORG_ID, connectionId, {
      bot_id: BOT_ID,
      bot_token: "bot-token-example",
      signing_secret: "example-signing-secret-0123456789abcdefghijk",
    });
    __setDecoChatForTesting({
      origin: "https://chat.example.com",
      fetch: async (url, init) => {
        const room = /\/rooms\/([^/]+)\/post$/.exec(url)?.[1] ?? "";
        posted.push({
          room,
          auth: new Headers(init?.headers).get("authorization"),
        });
        return Response.json({ ok: true, id: posted.length });
      },
    });
    setChatSendRuntime({
      botOf: (target) => chatBotOf(credentials, target),
      systemDatabaseUrl: databaseUrl,
    });
    registerChatSendWorkflow();
    DBOS.setConfig(
      buildDbosConfig({
        systemDatabaseUrl: databaseUrl,
        poolSize: 4,
        executorID: undefined,
      }),
    );
    await DBOS.launch();
    // Polled faster than DBOS's default second, so 30 lines post in seconds.
    await registerChatSendQueue(50);
  });

  afterAll(async () => {
    __stopChatSendQueueForTesting();
    __setDecoChatForTesting(null);
    await DBOS.shutdown();
    await closeTestPgDatabase(database);
  });

  const line = (room: string, i: number): ChatSend => ({
    organizationId: ORG_ID,
    connectionId,
    room,
    line: { text: `line ${i}`, client_id: `t-${run}-${room}-${i}` },
  });
  const noBot = async () => {
    throw new Error("the queue reads the bot itself");
  };

  async function until(done: () => boolean, ms: number) {
    const deadline = Date.now() + ms;
    while (!done() && Date.now() < deadline) {
      await new Promise((resolve) => setTimeout(resolve, 100));
    }
  }

  test("a room takes 30 lines a minute; the 31st waits, another room doesn't", async () => {
    const busy = `room-busy-${run}`;
    const quiet = `room-quiet-${run}`;
    const sends = Array.from({ length: 31 }, (_, i) => line(busy, i));
    for (const send of sends) {
      expect(await sendChatLine(send, { bot: noBot, waitMs: 0 })).toEqual({
        queued: true,
      });
    }
    // Waited for: posted through the queue, as the stored bot.
    const other = await sendChatLine(line(quiet, 0), {
      bot: noBot,
      waitMs: 15_000,
    });
    expect(other).toMatchObject({ repeat: false });
    expect(posted.find((p) => p.room === quiet)?.auth).toBe(
      "Bearer bot-token-example",
    );

    const inBusy = () => posted.filter((p) => p.room === busy).length;
    await until(() => inBusy() >= 30, 20_000);
    // Time for a 31st to start, were the room not capped.
    await new Promise((resolve) => setTimeout(resolve, 1_500));
    expect(inBusy()).toBe(30);
    const statuses = await Promise.all(
      sends.map(
        async (send) =>
          (await DBOS.getWorkflowStatus(chatSendWorkflowId(send)))?.status,
      ),
    );
    expect(statuses.filter((s) => s === "SUCCESS")).toHaveLength(30);
    expect(statuses.filter((s) => s === "ENQUEUED")).toHaveLength(1);
  }, 60_000);

  test("a room holds a bounded backlog: past it a send is refused", async () => {
    const room = `room-flood-${run}`;
    let refused = 0;
    for (let i = 0; i < MAX_WAITING + 60; i++) {
      try {
        await sendChatLine(line(room, i), { bot: noBot, waitMs: 0 });
      } catch (error) {
        expect(error).toBeInstanceOf(ChannelRefusal);
        refused++;
      }
    }
    expect(refused).toBeGreaterThan(0);
    const waiting = await DBOS.listWorkflows({
      workflow_id_prefix: `chat-send:${connectionId}:${room}:`,
      status: ["ENQUEUED", "PENDING", "DELAYED"],
      loadInput: false,
      loadOutput: false,
    });
    expect(waiting.length).toBeLessThanOrEqual(MAX_WAITING);
  }, 60_000);

  test("a line sent again with its client id joins the first send", async () => {
    const room = `room-again-${run}`;
    const first = await sendChatLine(line(room, 0), {
      bot: noBot,
      waitMs: 15_000,
    });
    const again = await sendChatLine(line(room, 0), {
      bot: noBot,
      waitMs: 15_000,
    });
    expect(again).toEqual(first);
    expect(posted.filter((p) => p.room === room)).toHaveLength(1);
  }, 30_000);
});
