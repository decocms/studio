/**
 * Run-end notify: a caller that posts a message with `notify: { url, secret }`
 * gets one signed POST when that message's run ends (completed,
 * requires_action, failed), so it need not poll the thread. The body carries
 * ids and the status only; the caller reads the result with its own token.
 *
 * Signature: `x-studio-signature: sha256=<hex HMAC-SHA256(secret,
 * "<x-studio-timestamp>.<raw body>")>`. The timestamp (unix seconds) is signed
 * so a receiver can refuse a replayed delivery.
 */

import { createHmac } from "node:crypto";
import { retry } from "@decocms/shared/std";
import type { Kysely } from "kysely";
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
  status: RunEndStatus;
  org: string;
}

class PermanentNotifyError extends Error {}

export interface SendRunNotifyDeps {
  fetch?: (url: string | URL, init?: RequestInit) => Promise<Response>;
  guard?: (url: string) => Promise<string | null>;
  now?: () => number;
  /** First retry delay; the next ones double. */
  minTimeoutMs?: number;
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
      maxAttempts: 4,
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
