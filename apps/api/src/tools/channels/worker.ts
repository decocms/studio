/**
 * Studio's way to each channel worker's own actions (pairing a number,
 * connecting a bot, sending a message), which stay on the workers where the
 * sessions live. Each worker's MCP (`<origin>/api/mcp`) accepts its
 * CHANNELS_WORKER_<SOURCE>_TOKEN as admin for every account it holds, so who
 * may run what, and on which account, is decided before this is called
 * (`action-binding.ts`); the worker is only told who acts (`_viewer`) and,
 * when that is someone else's name, who asked (`_on_behalf_of`).
 * Arguments and results carry message content: never log them.
 */
import { DEX_EMAIL } from "@decocms/shared/auth/bot-account";
import { z } from "zod";
import { type ChannelWorkerSource, getSettings } from "@/settings";
import { ChannelRefusal } from "./refusal";

const WorkerTool = z.object({
  name: z.string(),
  description: z.string().optional(),
  inputSchema: z.unknown().optional(),
});

export type WorkerTool = z.infer<typeof WorkerTool>;

/** Fields only Studio writes; whatever a caller sent in them is dropped. */
const STAMPED = [
  "_viewer",
  "_org",
  "_member",
  "_owner",
  "_access",
  "_on_behalf_of",
];

const TIMEOUT_MS = 30_000;
const MAX_RESPONSE_BYTES = 4 * 1024 * 1024;

/**
 * Who the worker is told acts (`viewer`, an email) and, when that person is
 * not the caller, who asked and from which org (`onBehalfOf`), which the
 * worker only records next to what it sends.
 */
export interface WorkerActor {
  viewer: string;
  onBehalfOf?: string;
}

/** The caller's arguments, with only Studio saying who acts. */
export function forwardedArguments(
  args: Record<string, unknown>,
  { viewer, onBehalfOf }: WorkerActor,
): Record<string, unknown> {
  const forward = { ...args };
  for (const key of STAMPED) delete forward[key];
  forward._viewer = viewer;
  if (onBehalfOf) forward._on_behalf_of = onBehalfOf;
  return forward;
}

type RpcMessage = {
  id?: unknown;
  result?: Record<string, unknown>;
  error?: { message?: string };
};

const isRpcMessage = (v: unknown): v is RpcMessage =>
  typeof v === "object" &&
  v !== null &&
  ("result" in v || "error" in v) &&
  !Array.isArray(v);

/**
 * The JSON-RPC answer in a Streamable HTTP body: plain JSON, or SSE events
 * whose `data:` lines hold messages (notifications may come before it).
 */
export function rpcMessageOf(body: string): RpcMessage {
  const events = body
    .split(/\r?\n\r?\n/)
    .map((event) =>
      event
        .split(/\r?\n/)
        .filter((line) => line.startsWith("data:"))
        .map((line) => line.slice(5).trimStart())
        .join("\n"),
    )
    .filter(Boolean);
  for (const data of events.length ? events : [body]) {
    const msg: unknown = JSON.parse(data);
    if (isRpcMessage(msg)) return msg;
  }
  throw new Error("The channel worker sent no answer.");
}

/** A tool result's payload (structured, else its text as JSON or as text). */
export function payloadOf(result: Record<string, unknown>): unknown {
  const content = Array.isArray(result.content)
    ? (result.content as { type?: string; text?: string }[])
    : [];
  const text = content.find((c) => c.type === "text")?.text;
  if (result.isError) {
    throw new ChannelRefusal(text ?? "The channel refused the call.");
  }
  if (result.structuredContent !== undefined) return result.structuredContent;
  try {
    return text ? JSON.parse(text) : null;
  } catch {
    return text;
  }
}

async function readCapped(res: Response): Promise<string> {
  if (Number(res.headers.get("content-length")) > MAX_RESPONSE_BYTES)
    throw new Error("The channel worker's answer is too large.");
  if (!res.body) return "";
  const decoder = new TextDecoder();
  let text = "";
  let size = 0;
  for await (const chunk of res.body) {
    size += chunk.byteLength;
    if (size > MAX_RESPONSE_BYTES) {
      throw new Error("The channel worker's answer is too large.");
    }
    text += decoder.decode(chunk, { stream: true });
  }
  return text + decoder.decode();
}

/**
 * Where `source`'s worker answers and the token it takes. Throws when this
 * Studio has no worker for `source`, so an action can say so before it
 * checks the caller's arguments.
 */
export function workerOf(source: string): { origin: string; token: string } {
  const workers = getSettings().channelsWorkers;
  const worker = Object.hasOwn(workers, source)
    ? workers[source as ChannelWorkerSource]
    : undefined;
  if (worker) return { origin: worker.url, token: worker.token };
  if (Object.keys(workers).length === 0) {
    throw new Error("Channel actions aren't configured on this Studio.");
  }
  throw new Error(`${source} has no worker configured.`);
}

/**
 * One JSON-RPC call to `source`'s worker; the result, or throws. `signal`
 * cuts it short before its own timeout.
 */
async function rpc(
  source: string,
  method: string,
  params: Record<string, unknown>,
  timeoutMs = TIMEOUT_MS,
  signal?: AbortSignal,
): Promise<Record<string, unknown>> {
  const { origin, token } = workerOf(source);
  let text: string;
  let res: Response;
  try {
    res = await fetch(new URL("/api/mcp", origin), {
      method: "POST",
      headers: {
        authorization: `Bearer ${token}`,
        "content-type": "application/json",
        accept: "application/json, text/event-stream",
      },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
      redirect: "error",
      signal: signal
        ? AbortSignal.any([signal, AbortSignal.timeout(timeoutMs)])
        : AbortSignal.timeout(timeoutMs),
    });
    text = await readCapped(res);
  } catch (error) {
    if (error instanceof Error && error.name === "TimeoutError") {
      throw new Error(`${source} didn't answer in time.`);
    }
    throw error;
  }
  if (!res.ok) {
    throw new ChannelRefusal(
      `${source}: ${res.status} ${text.slice(0, 500)}`,
      res.status >= 500,
    );
  }
  const msg = rpcMessageOf(text);
  if (msg.error) throw new ChannelRefusal(`${source}: ${msg.error.message}`);
  return msg.result ?? {};
}

/** Every tool a worker says it has; `action-binding.ts` picks the ones Studio runs. */
export async function listWorkerTools(source: string, timeoutMs?: number) {
  const result = await rpc(source, "tools/list", {}, timeoutMs);
  const tools: unknown[] = Array.isArray(result.tools) ? result.tools : [];
  return tools.flatMap((tool) => {
    const parsed = WorkerTool.safeParse(tool);
    return parsed.success ? [parsed.data] : [];
  });
}

/**
 * Run `tool` on `source`'s worker as `actor` (an email, or an email with who
 * asked). The worker runs whatever it is asked for any account: `tool` and
 * `args` must come from `bindAction`, never straight from a caller.
 */
export async function callWorkerTool(
  source: string,
  tool: string,
  args: Record<string, unknown>,
  actor: string | WorkerActor,
  timeoutMs?: number,
  signal?: AbortSignal,
): Promise<unknown> {
  const who = typeof actor === "string" ? { viewer: actor } : actor;
  return payloadOf(
    await rpc(
      source,
      "tools/call",
      { name: tool, arguments: forwardedArguments(args, who) },
      timeoutMs,
      signal,
    ),
  );
}

/** Past this, what it shows is late. */
const SEEN_TIMEOUT_MS = 5_000;

/**
 * What a WhatsApp bot number shows on a message being answered: in a group,
 * a reaction on it and "typing…"; in a direct chat, the blue ticks and
 * "typing…" (one call on a Cloud number). A person's own number shows
 * nothing: it would say that they read it.
 */
export async function showWhatsappSeen(
  account: { externalId: string; kind: string | null },
  message: { conversationId: string; externalId: string },
): Promise<void> {
  if (account.kind !== "cloud" && account.kind !== "bot") return;
  const on = {
    bot: account.externalId,
    chat: message.conversationId,
    message_id: message.externalId,
  };
  const calls: [tool: string, args: Record<string, unknown>][] = [
    ["typing", on],
  ];
  if (account.kind === "bot") {
    calls.push(
      message.conversationId.endsWith("@g.us")
        ? ["react_message", { ...on, emoji: "👀" }]
        : ["mark_read", on],
    );
  }
  const shown = await Promise.allSettled(
    calls.map(([tool, args]) =>
      callWorkerTool("whatsapp", tool, args, DEX_EMAIL, SEEN_TIMEOUT_MS),
    ),
  );
  for (const result of shown) {
    if (result.status === "rejected") throw result.reason;
  }
}

const NOTIFY_TIMEOUT_MS = 5_000;
const MAX_NOTICE_NAME = 200;

/**
 * What a notice calls the thing connected, without control or invisible
 * characters, at most 200 characters; undefined when nothing is left. A
 * repository linked without an account has whatever path was typed.
 */
function noticeName(name: string | undefined): string | undefined {
  return (
    name
      ?.replace(/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]+/gu, "")
      .slice(0, MAX_NOTICE_NAME) || undefined
  );
}

/**
 * Tells the WhatsApp worker a connection was just authorized (its OAuth
 * token saved, or a connect-wp link finished), or a repository linked, so a
 * conversation that sent its connect link can go on. `app` names the flow
 * that authorized it, when the worker can't tell from the connection, and
 * `name` what the worker shows for it when it isn't a connection. Never
 * throws: nothing is sent when this Studio has no WhatsApp worker, and a
 * failure is logged.
 */
export async function notifyConnected(
  orgId: string,
  connectionId: string,
  app?: string,
  name?: string,
): Promise<void> {
  let worker: { origin: string; token: string };
  try {
    worker = workerOf("whatsapp");
  } catch {
    return;
  }
  try {
    const res = await fetch(new URL("/api/studio/connected", worker.origin), {
      method: "POST",
      headers: {
        authorization: `Bearer ${worker.token}`,
        "content-type": "application/json",
      },
      body: JSON.stringify({
        org_id: orgId,
        connection_id: connectionId,
        token_at: new Date().toISOString(),
        app,
        name: noticeName(name),
      }),
      redirect: "error",
      signal: AbortSignal.timeout(NOTIFY_TIMEOUT_MS),
    });
    await res.body?.cancel();
    if (!res.ok) {
      console.warn(
        `[channels] connected notice: whatsapp answered ${res.status}`,
      );
    }
  } catch (error) {
    console.warn(
      `[channels] connected notice failed: ${error instanceof Error ? error.message : String(error)}`,
    );
  }
}
