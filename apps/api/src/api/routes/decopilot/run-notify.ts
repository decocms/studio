/**
 * Run-end notify: a caller that posts a message with `notify: { url, secret }`
 * gets one signed POST when that message's run ends (completed,
 * requires_action, failed), so it need not poll the thread. The body carries
 * ids and the status only; the caller reads the result with its own token.
 *
 * While the run works, streaming or silent, the same target also gets
 * `in_progress` about every PROGRESS_EVERY_MS, never retried (a chat shows
 * "typing…" from it). A receiver that doesn't know it can ignore
 * it.
 *
 * An `in_progress` with `text` is the answer of a turn the run goes on from
 * (it waits on a background task, or took a message sent meanwhile): what the
 * model wrote after its last tool call, to be said now rather than at the
 * run's end. Retried like the end, sent in order, and the end waits for them.
 *
 * Signature: `x-studio-signature: sha256=<hex HMAC-SHA256(secret,
 * "<x-studio-timestamp>.<raw body>")>`. The timestamp (unix seconds) is signed
 * so a receiver can refuse a replayed delivery.
 */

import { createHmac } from "node:crypto";
import { retry, sleep } from "@decocms/shared/std";
import type { Kysely } from "kysely";
import { readLiveMessageIds } from "@/harnesses/live-message-part";
import { guardAgainstPrivateUrl } from "@/mcp-clients/url-security";
import { RunNotifyStorage } from "@/storage/run-notify";
import type { Database } from "@/storage/types";

/** The notify target as the thread gate carries it: the secret encrypted. */
export interface ArmedRunNotify {
  url: string;
  encryptedSecret: string;
}

export type RunEndStatus = "completed" | "requires_action" | "failed";

/** Why `url` may not receive notifications, or null. https, public hosts only. */
export async function refuseNotifyUrl(
  url: string,
  guard: (url: string) => Promise<string | null> = guardAgainstPrivateUrl,
): Promise<string | null> {
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    return "notify.url is not a URL";
  }
  if (parsed.protocol !== "https:") return "notify.url must be https";
  if (parsed.username || parsed.password) {
    return "notify.url must not carry credentials";
  }
  return guard(url);
}

export function signRunNotify(
  secret: string,
  timestamp: string,
  body: string,
): string {
  return createHmac("sha256", secret)
    .update(`${timestamp}.${body}`)
    .digest("hex");
}

export interface RunNotifyPayload {
  thread_id: string;
  message_id: string;
  status: RunEndStatus | "in_progress";
  org: string;
  /** With `in_progress`: a turn's answer. */
  text?: string;
}

class PermanentNotifyError extends Error {}

export interface SendRunNotifyDeps {
  fetch?: (url: string | URL, init?: RequestInit) => Promise<Response>;
  guard?: (url: string) => Promise<string | null>;
  now?: () => number;
  /** First retry delay; the next ones double. */
  minTimeoutMs?: number;
  /** Tries in all (4). */
  attempts?: number;
}

/**
 * POST `payload` to `url`, retrying network errors, 5xx, 408 and 429 a few
 * times. The URL is vetted again here: its DNS may have changed since the
 * message was accepted. Throws when it gives up.
 */
export async function sendRunNotify(
  target: { url: string; secret: string },
  payload: RunNotifyPayload,
  deps: SendRunNotifyDeps = {},
): Promise<void> {
  const refused = await refuseNotifyUrl(target.url, deps.guard);
  if (refused) throw new PermanentNotifyError(refused);
  const post = deps.fetch ?? fetch;
  const now = deps.now ?? Date.now;
  const body = JSON.stringify(payload);
  await retry(
    async () => {
      const timestamp = String(Math.floor(now() / 1000));
      const res = await post(target.url, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "x-studio-timestamp": timestamp,
          "x-studio-signature": `sha256=${signRunNotify(target.secret, timestamp, body)}`,
        },
        body,
        // A redirect could point anywhere the guard above did not vet: it
        // fails the delivery like any other refusal.
        redirect: "manual",
        signal: AbortSignal.timeout(10_000),
      });
      await res.body?.cancel().catch(() => {});
      if (res.ok) return;
      const transient =
        res.status >= 500 || res.status === 408 || res.status === 429;
      const err = new Error(`notify answered ${res.status}`);
      throw transient ? err : new PermanentNotifyError(err.message);
    },
    {
      maxAttempts: deps.attempts ?? 4,
      minTimeout: deps.minTimeoutMs ?? 1_000,
      maxTimeout: 8_000,
      isRetriable: (err) => !(err instanceof PermanentNotifyError),
    },
  );
}

/**
 * The projector's hook when a run ends. Claims that run's notify target (once,
 * by its fence, across retries and pods) and delivers it in the background:
 * the run's end never waits on the receiver. At most once: a pod that dies
 * mid-delivery loses it, so the receiver keeps a slow poll. The status is the
 * thread's when it is still this run's (a cancel's force-fail lands first).
 */
export function createRunEndNotifier(deps: {
  db: Kysely<Database>;
  vault: { decrypt(ciphertext: string): Promise<string> };
  send?: typeof sendRunNotify;
}): (run: {
  runId: string;
  fenceToken: string;
  status: RunEndStatus;
}) => Promise<void> {
  const storage = new RunNotifyStorage(deps.db);
  const send = deps.send ?? sendRunNotify;
  return async ({ runId: threadId, fenceToken, status }) => {
    try {
      // The run's turn answers go first: a receiver never hears the end
      // before an answer written before it.
      await answering.get(runKey(threadId, fenceToken));
      const target = await storage.claim(threadId, fenceToken);
      if (!target) return;
      const settled = target.threadStatus;
      const sent: RunEndStatus =
        settled === "completed" ||
        settled === "failed" ||
        settled === "requires_action"
          ? settled
          : status;
      const secret = await deps.vault.decrypt(target.encryptedSecret);
      send(
        { url: target.url, secret },
        {
          thread_id: target.threadId,
          message_id: target.messageId,
          status: sent,
          org: target.organizationId,
        },
      ).catch((err: unknown) => {
        const last = err instanceof Error && err.cause ? err.cause : err;
        console.warn("[decopilot:run-notify] delivery failed", {
          threadId,
          status,
          error: last instanceof Error ? last.message : String(last),
        });
      });
    } catch (err) {
      console.error("[decopilot:run-notify] claim failed", {
        threadId,
        error: err instanceof Error ? err.message : String(err),
      });
    }
  };
}

/**
 * How often a working run tells its notify target so. WhatsApp drops
 * "typing…" after 25 s, or at once when the run sends the chat something:
 * one missed, or a message midway, must not leave it off for long.
 */
export const PROGRESS_EVERY_MS = 10_000;

/**
 * Calls `tell` now and every `everyMs` until `signal` aborts: on a clock, not
 * on the run's chunks, since one long tool call is silent for minutes.
 */
export async function whileWorking(
  tell: () => void,
  signal: AbortSignal,
  everyMs = PROGRESS_EVERY_MS,
): Promise<void> {
  while (!signal.aborted) {
    try {
      tell();
    } catch {
      // A missed "still working" is nothing to fail a run on.
    }
    await sleep(everyMs, { signal }).catch(() => {});
  }
}

/**
 * The projector's hook while a run works (`whileWorking`): tells the run's
 * notify target `in_progress`, at most every PROGRESS_EVERY_MS per run, once
 * and in the background (a lost one is a missed "typing…", nothing more).
 * The target is read and its secret decrypted once per run.
 */
export function createRunProgressNotifier(deps: {
  db: Kysely<Database>;
  vault: { decrypt(ciphertext: string): Promise<string> };
  send?: typeof sendRunNotify;
  now?: () => number;
}): (run: { runId: string; fenceToken: string }) => void {
  const storage = new RunNotifyStorage(deps.db);
  const send = deps.send ?? sendRunNotify;
  const now = deps.now ?? Date.now;
  /** Per run (thread and fence): when it was last told, and its target. */
  const runs = new Map<
    string,
    {
      at: number;
      target: Promise<{
        url: string;
        secret: string;
        payload: RunNotifyPayload;
      } | null>;
    }
  >();
  return ({ runId: threadId, fenceToken }) => {
    const t = now();
    // ponytail: runs never say they ended here; one idle past a few minutes
    // is forgotten on the next call, so the map stays small.
    for (const [k, v] of runs)
      if (t - v.at > 10 * PROGRESS_EVERY_MS) runs.delete(k);
    const key = `${threadId}\u0000${fenceToken}`;
    const seen = runs.get(key);
    if (seen && t - seen.at < PROGRESS_EVERY_MS) return;
    const target =
      seen?.target ??
      storage.peek(threadId, fenceToken).then(async (row) =>
        row
          ? {
              url: row.url,
              secret: await deps.vault.decrypt(row.encryptedSecret),
              payload: {
                thread_id: row.threadId,
                message_id: row.messageId,
                status: "in_progress" as const,
                org: row.organizationId,
              },
            }
          : null,
      );
    runs.set(key, { at: t, target });
    target
      .then((to) =>
        to
          ? send({ url: to.url, secret: to.secret }, to.payload, {
              attempts: 1,
            })
          : undefined,
      )
      .catch((err: unknown) => {
        console.warn("[decopilot:run-notify] progress not sent", {
          threadId,
          error: err instanceof Error ? err.message : String(err),
        });
      });
  };
}

const runKey = (threadId: string, fenceToken: string) =>
  `${threadId}\u0000${fenceToken}`;

/** Per run, its turn answers still being sent: the end waits for them. */
const answering = new Map<string, Promise<void>>();

/** Longest turn answer sent; the receiver splits it for its channel. */
const MAX_TURN_ANSWER_CHARS = 16_000;

/**
 * The projector's hook when a turn the run goes on from ends: sends its
 * answer to the run's notify target as `in_progress` with `text`, after the
 * run's answers before it, retried like the end. A run posted without notify
 * sends nothing.
 */
export function createRunAnswerNotifier(deps: {
  db: Kysely<Database>;
  vault: { decrypt(ciphertext: string): Promise<string> };
  send?: typeof sendRunNotify;
}): (run: { runId: string; fenceToken: string; text: string }) => void {
  const storage = new RunNotifyStorage(deps.db);
  const send = deps.send ?? sendRunNotify;
  return ({ runId: threadId, fenceToken, text }) => {
    const key = runKey(threadId, fenceToken);
    const next = (answering.get(key) ?? Promise.resolve())
      .then(async () => {
        const row = await storage.peek(threadId, fenceToken);
        if (!row) return;
        await send(
          {
            url: row.url,
            secret: await deps.vault.decrypt(row.encryptedSecret),
          },
          {
            thread_id: row.threadId,
            message_id: row.messageId,
            status: "in_progress",
            org: row.organizationId,
            text: text.slice(0, MAX_TURN_ANSWER_CHARS),
          },
        );
      })
      .catch((err: unknown) => {
        const last = err instanceof Error && err.cause ? err.cause : err;
        console.warn("[decopilot:run-notify] turn answer not sent", {
          threadId,
          error: last instanceof Error ? last.message : String(last),
        });
      })
      .finally(() => {
        if (answering.get(key) === next) answering.delete(key);
      });
    answering.set(key, next);
  };
}

/**
 * Reads a run's stream for the answer of each turn it goes on from
 * (`data-turn-end`, from the harness runner): the text written after the
 * turn's last tool call, joined as a channel reads a run's answer.
 *
 * Also, with the live message's id, what the model wrote right after it read
 * one and before its next tool call: its answer to that message, in a turn
 * that goes on. A turn that ends there says which message it read (`readId`).
 */
export function createTurnAnswerTap(
  onAnswer: (text: string, liveMessageId?: string, readId?: string) => void,
): (chunk: {
  type: string;
  id?: string;
  delta?: string;
  data?: unknown;
}) => void {
  let texts: string[] = [];
  const open = new Map<string, string>();
  /** The live message read last, while nothing was written or run since. */
  let asked: string | undefined;
  return (chunk) => {
    const [read] = readLiveMessageIds([chunk]);
    if (read) {
      asked = read;
    } else if (chunk.type.startsWith("tool-")) {
      const text = texts.join("\n").trim();
      if (asked && text) onAnswer(text, asked);
      // An earlier call's output can still come before the answer.
      if (text || chunk.type.startsWith("tool-input")) asked = undefined;
      texts = [];
      open.clear();
    } else if (chunk.type === "text-start" && chunk.id) {
      open.set(chunk.id, "");
    } else if (chunk.type === "text-delta" && chunk.id) {
      open.set(chunk.id, (open.get(chunk.id) ?? "") + (chunk.delta ?? ""));
    } else if (chunk.type === "text-end" && chunk.id) {
      const text = open.get(chunk.id);
      open.delete(chunk.id);
      if (text?.trim()) texts.push(text);
    } else if (chunk.type === TURN_END_CHUNK) {
      const text = texts.join("\n").trim();
      const readId = asked;
      texts = [];
      asked = undefined;
      if (text) onAnswer(text, undefined, readId);
    }
  };
}

/** The harness runner's mark of a turn the run goes on from (transient). */
const TURN_END_CHUNK = "data-turn-end";
