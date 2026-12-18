/**
 * Every line the deco.chat bot posts goes through one queue: `send_message`
 * (an agent's reply, a member's line, a share key's) and the welcome. It is
 * a DBOS queue partitioned by room (`<connection>:<room>`), one send at a
 * time, and at most 30 sends started a minute per partition: DBOS counts
 * `rateLimit` per partition, in the system database, so the cap holds
 * across replicas. A line past the 30 waits in the queue; none is dropped.
 *
 * The workflow carries the line and the connection, never the bot's token:
 * its step reads the credential when it posts, so a rotated token is used.
 * Each line has a `client_id`, so a post retried after a lost answer is
 * posted once. A 429 or a 5xx is tried again after a durable sleep (what
 * `Retry-After` asked, else a backoff); any other refusal ends the send.
 *
 * A room holds at most `MAX_WAITING` lines waiting: past that a send is
 * refused, so a burst (a share key's, say) can't push the room's own
 * replies hours back.
 *
 * Scripts and tests that never launch DBOS have no queue: a line is posted
 * at once there.
 */
import { DBOS, DBOSClient } from "@dbos-inc/dbos-sdk";
import { exponentialBackoffWithJitter, sleep } from "@decocms/shared/std";
import { CHAT_SENDS_QUEUE } from "@/dispatch-queue/queue-names";
import { ChannelRefusal } from "../refusal";
import type { ChannelTarget } from "../provider";
import { type BotPost, botPost, DecoChatRefusal } from "./chat-client";

/** Lines a room takes from the bot a minute: deco.chat's own pace. */
export const CHAT_SENDS_PER_MINUTE = 30;

export const CHAT_SENDS_QUEUE_PARAMS = {
  partitionQueue: true,
  // One line at a time per room, so a room reads them in the order sent.
  concurrency: 1,
  rateLimit: { limitPerPeriod: CHAT_SENDS_PER_MINUTE, periodSec: 60 },
} as const;

/** The queue partition of a room: the cap is per bot and room. */
export const chatSendPartition = (connectionId: string, room: string) =>
  `${connectionId}:${room}`;

export interface ChatBot {
  id: string;
  token: string;
}

/** One line for a room, as the queue records it: no token. */
export interface ChatSend extends ChannelTarget {
  room: string;
  line: BotPost & { client_id: string };
}

type ChatPosted = { id: string; repeat: boolean };

/** Posted, or still waiting its turn in the room's queue. */
type ChatSent = ChatPosted | { queued: true };

/** What a post came to: recorded by its step, so only ids and deco.chat's short words. */
type ChatPostOutcome =
  | { status: "posted"; id: string; repeat: boolean }
  | { status: "retry"; delayMs: number; detail: string }
  | { status: "refused"; detail: string };

/** Tries of one line, the first included. */
const MAX_ATTEMPTS = 5;
const MIN_RETRY_MS = 5_000;
/** A retry holds the room's one slot: a minute at most, so the room isn't stuck long. */
const MAX_RETRY_MS = 60_000;

/** How long a send waits for its line to be posted before it answers `queued`. */
const SEND_WAIT_MS = 20_000;
const POLL_MS = 1_000;
/** Lines a room may hold waiting: two minutes of its pace. */
export const MAX_WAITING = 2 * CHAT_SENDS_PER_MINUTE;

interface ChatSendRuntime {
  /** The connection's bot, read from its credential when the line posts. */
  botOf(target: ChannelTarget): Promise<ChatBot>;
  /** The DBOS system database, for an enqueue from inside a workflow. */
  systemDatabaseUrl: string;
}

let runtime: ChatSendRuntime | null = null;
let registered: typeof chatSendWorkflowFn | null = null;
let queueReady = false;

/** Wire the step's reads. Safe before `DBOS.launch()`. */
export function setChatSendRuntime(rt: ChatSendRuntime): void {
  runtime = rt;
}

/** One post of the line, folded to an outcome: the step never throws. */
export async function postChatLine(
  botOf: ChatSendRuntime["botOf"],
  send: ChatSend,
  attempt: number,
): Promise<ChatPostOutcome> {
  const backoff = () =>
    exponentialBackoffWithJitter(
      MAX_RETRY_MS,
      MIN_RETRY_MS,
      attempt - 1,
      2,
      0.2,
    );
  try {
    const bot = await botOf(send);
    const posted = await botPost(bot, send.room, send.line);
    return { status: "posted", ...posted };
  } catch (err) {
    if (err instanceof DecoChatRefusal) {
      if (err.status === 429 || err.status >= 500) {
        return {
          status: "retry",
          delayMs: Math.min(
            MAX_RETRY_MS,
            Math.max(backoff(), (err.retryAfterS ?? 0) * 1000),
          ),
          detail: err.detail,
        };
      }
      return { status: "refused", detail: err.detail };
    }
    if (err instanceof ChannelRefusal) {
      return { status: "refused", detail: err.detail };
    }
    // A timeout or a dropped connection: the same `client_id` posts once.
    return {
      status: "retry",
      delayMs: backoff(),
      detail: err instanceof Error ? err.message.slice(0, 200) : "error",
    };
  }
}

async function chatSendWorkflowFn(send: ChatSend): Promise<ChatPostOutcome> {
  const rt = runtime;
  if (!rt) {
    throw new Error(
      "[chat-send] runtime not initialized: setChatSendRuntime() must run before the workflow fires",
    );
  }
  for (let attempt = 1; ; attempt++) {
    const outcome = await DBOS.runStep(
      () => postChatLine(rt.botOf, send, attempt),
      { name: "postChatLine" },
    );
    if (outcome.status === "retry" && attempt < MAX_ATTEMPTS) {
      await DBOS.sleep(outcome.delayMs);
      continue;
    }
    if (outcome.status !== "posted") {
      console.warn(
        JSON.stringify({
          event: "channels_chat_send_failed",
          connection_id: send.connectionId,
          detail: outcome.detail.slice(0, 300),
        }),
      );
    }
    return outcome;
  }
}

const WORKFLOW_NAME = "chatSendWorkflow";

/** The send's workflow id: a retry with the same `client_id` joins the first. */
export const chatSendWorkflowId = (send: ChatSend) =>
  `chat-send:${send.connectionId}:${send.room}:${send.line.client_id}`;

interface Handle {
  getStatus(): Promise<{ status: string } | null>;
  getResult(): Promise<ChatPostOutcome>;
}

/** A send's statuses while it may still post. */
const WAITING = new Set(["ENQUEUED", "PENDING", "DELAYED"]);

/** The outcome when the workflow ends within `waitMs`; null while it waits. */
async function settled(
  handle: Handle,
  waitMs: number,
): Promise<ChatPostOutcome | null> {
  const deadline = Date.now() + waitMs;
  for (;;) {
    const status = (await handle.getStatus())?.status;
    if (status === "SUCCESS") return handle.getResult();
    if (status && !WAITING.has(status)) {
      // ERROR, CANCELLED, past its recovery attempts: it won't post.
      return {
        status: "refused",
        detail: `The line wasn't posted (${status}).`,
      };
    }
    if (Date.now() + POLL_MS > deadline) return null;
    await sleep(POLL_MS);
  }
}

type Lister = Pick<typeof DBOS, "listWorkflows">;

/** Refuses the send while the room already holds `MAX_WAITING` lines. */
async function makeRoom(list: Lister, send: ChatSend): Promise<void> {
  const waiting = await list.listWorkflows({
    queueName: CHAT_SENDS_QUEUE,
    workflow_id_prefix: `chat-send:${send.connectionId}:${send.room}:`,
    status: ["ENQUEUED", "PENDING", "DELAYED"],
    limit: MAX_WAITING,
    loadInput: false,
    loadOutput: false,
  });
  if (waiting.length >= MAX_WAITING) {
    throw new ChannelRefusal(
      `This deco.chat room already has ${MAX_WAITING} lines waiting to be posted (30 a minute). Try again in a few minutes.`,
    );
  }
}

/** A send's answer: an ended workflow's `retry` is its last try, given up. */
const answer = (outcome: ChatPostOutcome | null): ChatSent => {
  if (!outcome) return { queued: true };
  if (outcome.status !== "posted") throw new ChannelRefusal(outcome.detail);
  return { id: outcome.id, repeat: outcome.repeat };
};

/**
 * Post a line in a room through the room's queue, waiting up to `waitMs`
 * for it: its id once posted, `queued` while it waits its turn (it is
 * posted then), a `ChannelRefusal` when deco.chat refused it. Without the
 * queue it posts at once, as `bot`.
 */
export async function sendChatLine(
  send: ChatSend,
  opts: { bot: () => Promise<ChatBot>; waitMs?: number },
): Promise<ChatSent> {
  const waitMs = opts.waitMs ?? SEND_WAIT_MS;
  const rt = runtime;
  if (!registered || !queueReady || !rt) {
    return botPost(await opts.bot(), send.room, send.line);
  }
  const workflowID = chatSendWorkflowId(send);
  const queuePartitionKey = chatSendPartition(send.connectionId, send.room);
  if (!DBOS.isWithinWorkflow()) {
    await makeRoom(DBOS, send);
    const handle = await DBOS.startWorkflow(registered, {
      workflowID,
      queueName: CHAT_SENDS_QUEUE,
      enqueueOptions: { queuePartitionKey },
    })(send);
    return answer(waitMs > 0 ? await settled(handle, waitMs) : null);
  }
  // An agent's tool call runs inside its run's step, where the in-process
  // API refuses to start a workflow: the queue row is written by a client.
  const client = await DBOSClient.create({
    systemDatabaseUrl: rt.systemDatabaseUrl,
    systemDatabaseSchemaName: "dbos",
    systemDatabasePoolSize: 1,
  });
  try {
    await makeRoom(client, send);
    const handle = await client.enqueue<typeof chatSendWorkflowFn>(
      {
        workflowName: WORKFLOW_NAME,
        queueName: CHAT_SENDS_QUEUE,
        queuePartitionKey,
        workflowID,
      },
      send,
    );
    return answer(waitMs > 0 ? await settled(handle, waitMs) : null);
  } finally {
    await client.destroy();
  }
}

/**
 * Must run before DBOS.launch(). Guarded so HMR repeats don't re-register.
 *
 * ⚠️ Durable DBOS workflow. Changing its STEP SEQUENCE (add/remove/reorder a
 * step, or change a step's recorded I/O) requires bumping
 * DBOS_WORKFLOW_VERSION — see apps/api/src/dbos/workflow-version.ts.
 */
export function registerChatSendWorkflow(): void {
  if (registered) return;
  registered = DBOS.registerWorkflow(chatSendWorkflowFn, {
    name: WORKFLOW_NAME,
  });
}

/**
 * After `DBOS.launch()`: the queue exists, and sends go through it. Tests
 * poll it faster than DBOS's default second.
 */
export async function registerChatSendQueue(
  minPollingIntervalMs?: number,
): Promise<void> {
  await DBOS.registerQueue(CHAT_SENDS_QUEUE, {
    ...CHAT_SENDS_QUEUE_PARAMS,
    ...(minPollingIntervalMs ? { minPollingIntervalMs } : {}),
  });
  queueReady = true;
}

/** A test that shut DBOS down: sends post at once again. */
export function __stopChatSendQueueForTesting(): void {
  queueReady = false;
}
