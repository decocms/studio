/**
 * Studio sends a founder the answer of each turn of Dex's DM automation: the
 * text the turn ends with, or the question it stopped on, through the chat's
 * channel as Dex. Without this, a model that just answers in text leaves the
 * founder hearing nothing.
 *
 * Only Studio's own turns (`chmsg-…`): a run the channels worker posted on
 * the thread (an event, a replay) is the worker's to deliver. A failed run
 * keeps its notice (`noticeDmRunFailed`).
 *
 * Sent once per turn, across retries and pods (`sendOnce`).
 */

import { createHash } from "node:crypto";
import { retry, sleep } from "@decocms/shared/std";
import { synthesizedErrorMessageId } from "@/api/routes/decopilot/message-ids";
import type { RunEndStatus } from "@/api/routes/decopilot/run-notify";
import { dexUserId } from "@/auth/bot-role";
import { liveRunIdOf } from "@/harnesses/live-messages";
import { createAutomationsStorage } from "@/storage/automations";
import { SqlThreadMessagePartStorage } from "@/storage/thread-message-parts";
import { CHANNEL_REFUSED } from "@/tools/channels/refusal";
import {
  dexDmChat,
  DM_RUN_FAILED_TEXT,
  dmAnswerKey,
  type DmNoticeDeps,
  type DmTurnTarget,
  noticeDmRunFailed,
} from "./dm-channel";

/** What the worker reads in an answer (apps/whatsapp/src/ask.ts): the line
 *  that says nothing is to be said, choices, a link button, a new message. */
const QUIET = /^[ \t]*\[sem-dados\]/im;
const CHOICE = /^\s*\[(?:opção|opcao|option)\]/im;
const BUTTON = /^\s*\[(?:opção|opcao|option|link)\]/im;
const NEW_MESSAGE = /^[ \t]*---[ \t]*$/m;

/** The channel's limit on one send is 4096. */
const MAX_SEND_CHARS = 4_000;

/** Shorter than this, text found inside another is a coincidence. */
const MIN_REPEAT_CHARS = 20;

interface AnswerPart {
  type: string;
  text?: string;
  state?: string;
  input?: unknown;
}

const record = (value: unknown): Record<string, unknown> =>
  value && typeof value === "object" ? (value as Record<string, unknown>) : {};

/** The words alone, so quoting, markdown and escaped newlines don't count. */
const words = (text: string) =>
  text
    .replace(/\\n/g, " ")
    .toLowerCase()
    .replace(/[^\p{L}\p{N}]/gu, "");

/** A message the turn sent to this chat itself, as a call of its own. */
function sentBy(
  part: AnswerPart,
  chat: string,
): { text: string; image: boolean } | null {
  if (part.type !== "tool-CHANNELS_ACTION_SEND") return null;
  if (part.state !== "output-available") return null;
  const input = record(part.input);
  const args = record(input.arguments);
  if (input.tool !== "send_message" || args.group_jid !== chat) return null;
  return {
    text: typeof args.text === "string" ? args.text : "",
    image: !!args.image_path,
  };
}

/** Anything sent through a channel: alone, or inside a larger command. */
const sentAnything = (part: AnswerPart) =>
  part.state === "output-available" &&
  (part.type === "tool-CHANNELS_ACTION_SEND" ||
    /tools call[^;&|]*CHANNELS_ACTION_SEND/.test(
      JSON.stringify(part.input ?? ""),
    ));

/** The question the turn stopped on, its choices as the channel's buttons. */
function questionOf(part: AnswerPart | undefined): string | null {
  const { prompt, type, options } = record(part?.input);
  if (typeof prompt !== "string" || !prompt.trim()) return null;
  const choices =
    type === "confirm"
      ? ["Sim", "Não"]
      : type === "choice" && Array.isArray(options)
        ? options.filter((o): o is string => typeof o === "string")
        : [];
  return [prompt.trim(), ...choices.map((c) => `[opção] ${c}`)].join("\n");
}

/**
 * What Studio still has to send for a turn, from its parts; null when there
 * is nothing.
 *
 * The answer is what the model wrote after its last tool call, as the worker
 * reads it, cut at a `[sem-dados]` line: that one says to stay quiet, and
 * what follows is for the team. What the turn already sent decides the rest:
 *
 * - A message repeated in the final text is taken out of it.
 * - The final text is dropped when the turn already answered by itself: it
 *   sent choices, or its last act was sending a text at least as long as
 *   what it wrote next ("Respondi ao founder."). A final text with buttons
 *   of its own is an answer whatever came before.
 * - Otherwise what was sent was said on the way (a note before the work, an
 *   image), and the final text is the answer.
 *
 * A turn that ends without text says the last thing it wrote since it last
 * sent something; one that neither wrote nor sent anything tells the founder
 * it failed, as a failed run does.
 *
 * `said`: what Studio sent already for the turn (`createDmAnswerer`).
 */
export function dmAnswerOf(
  parts: readonly AnswerPart[],
  chat: string,
  said: readonly string[] = [],
): string | null {
  const isText = (p: AnswerPart) => p.type === "text" && !!p.text?.trim();
  const isAsk = (p: AnswerPart) =>
    p.type === "tool-user_ask" && p.state === "input-available";
  const isTool = (p: AnswerPart) => p.type.startsWith("tool-") && !isAsk(p);

  const sent = parts.flatMap((p) => sentBy(p, chat) ?? []);
  const heard = [...said, ...sent.map((s) => s.text)].map(words);
  // A message sent inside a larger command is only known by its words there.
  const commands = parts
    .filter((p) => sentAnything(p) && !sentBy(p, chat))
    .map((p) => words(JSON.stringify(p.input)));
  const repeated = (text: string) => {
    const w = words(text);
    if (!w) return false;
    return (
      heard.includes(w) ||
      (w.length >= MIN_REPEAT_CHARS &&
        [...heard, ...commands].some((h) => h.includes(w)))
    );
  };
  const fresh = (texts: string[]) =>
    texts
      .map((text) =>
        text
          .split(NEW_MESSAGE)
          .filter((message) => message.trim() && !repeated(message))
          .join("\n---\n"),
      )
      .filter(Boolean)
      .join("\n")
      .trim();

  const lastTool = parts.findLastIndex(isTool);
  const after = parts.slice(lastTool + 1).filter(isText);
  const written = after.map((p) => p.text!).join("\n");
  const quiet = written.search(QUIET);
  let answer = fresh(
    quiet < 0 ? after.map((p) => p.text!) : [written.slice(0, quiet)],
  );

  const asked = questionOf(parts.findLast(isAsk));
  if (asked) {
    const question = repeated(asked) ? "" : asked;
    return [answer, question].filter(Boolean).join("\n\n") || null;
  }

  const lastCall = parts[lastTool];
  const last = lastCall ? sentBy(lastCall, chat) : null;
  if (
    answer &&
    !BUTTON.test(answer) &&
    (sent.some((s) => CHOICE.test(s.text)) ||
      (last && !last.image && answer.length <= last.text.length))
  ) {
    answer = "";
  }
  if (answer || quiet >= 0 || after.length > 0) return answer || null;

  const lastSent = parts.findLastIndex(sentAnything);
  const earlier = parts.slice(lastSent + 1).findLast(isText)?.text ?? "";
  const cut = earlier.search(QUIET);
  if (cut >= 0) return fresh([earlier.slice(0, cut)]) || null;
  return (
    fresh([earlier]) ||
    (lastSent >= 0 || said.length > 0 ? null : DM_RUN_FAILED_TEXT)
  );
}

/** A turn's parts: what the assistant wrote after its message, up to the
 *  next one a person's (one that joined the run is part of it). */
export function turnParts(
  messages: readonly {
    id: string;
    role: string;
    parts: readonly unknown[];
    metadata?: unknown;
  }[],
  turnId: string,
  errorMessageId: string,
): AnswerPart[] | null {
  const at = messages.findIndex((m) => m.id === turnId);
  if (at < 0) return null;
  const parts: AnswerPart[] = [];
  for (const m of messages.slice(at + 1)) {
    if (m.role === "user" && !liveRunIdOf(m.metadata)) break;
    // The projector's own "Error: …" is not an answer.
    if (m.role === "assistant" && m.id !== errorMessageId) {
      parts.push(...(m.parts as AnswerPart[]));
    }
  }
  return parts;
}

/** A long answer in sends the channel takes, cut between paragraphs, lines
 *  or words. */
export function channelSends(text: string, max = MAX_SEND_CHARS): string[] {
  const sends: string[] = [];
  let rest = text.trim();
  while (rest.length > max) {
    const head = rest.slice(0, max);
    const at =
      ["\n\n", "\n", " "]
        .map((gap) => head.lastIndexOf(gap))
        .find((i) => i > max / 2) ?? max;
    sends.push(rest.slice(0, at).trim());
    rest = rest.slice(at).trim();
  }
  return rest ? [...sends, rest] : sends;
}

interface DmAnswerDeps extends DmNoticeDeps {
  /** How long a claimed message with no outcome may still be going out: past
   *  the send's own timeout (30 s). */
  settleMs?: number;
  /** First wait before sending again what the channel refused. */
  retryMs?: number;
}

/**
 * Sends `text` once for `key`: claimed before it goes out, marked after. An
 * attempt that finds the claim without the mark was started again after a pod
 * died in between: it waits out a send that may still be going, then sends in
 * its place, once. Only a refusal is tried again: after a timeout or a broken
 * connection the message may have gone out. Whether it went, or may have.
 *
 * ponytail: a pod that dies between the channel taking the message and the
 * mark leaves one that is sent twice; an idempotency key at the channels
 * worker would close that.
 */
async function sendOnce(
  deps: DmAnswerDeps,
  chat: { triggerId: string; to: DmTurnTarget },
  key: string,
  text: string,
): Promise<boolean> {
  const fires = createAutomationsStorage(deps.db);
  const sentKey = `${key}:sent`;
  // Before the claim: a failure here leaves the message to be sent.
  const ctx = await deps.contextOf(chat.to.organizationId, chat.to.userId);
  if (!ctx) throw new Error("no context for the chat's user");
  if (!(await fires.claimTriggerFire(chat.triggerId, key))) {
    if (await fires.triggerFired(chat.triggerId, sentKey)) return true;
    await sleep(deps.settleMs ?? 45_000);
    if (await fires.triggerFired(chat.triggerId, sentKey)) return true;
    if (!(await fires.claimTriggerFire(chat.triggerId, `${key}:again`))) {
      return true;
    }
  }
  const refused = (err: unknown) =>
    err instanceof Error && err.message === CHANNEL_REFUSED;
  try {
    await retry(
      () =>
        deps.send(ctx, {
          connection_id: chat.to.connectionId,
          tool: "send_message",
          arguments: { group_jid: chat.to.conversationId, text },
        }),
      {
        maxAttempts: 3,
        minTimeout: deps.retryMs ?? 1_000,
        isRetriable: refused,
      },
    );
  } catch (err) {
    const cause = err instanceof Error && err.cause ? err.cause : err;
    console.error("[channels] direct chat answer not sent", cause);
    if (refused(cause)) return false;
  }
  await fires
    .claimTriggerFire(chat.triggerId, sentKey)
    .catch((err) =>
      console.error("[channels] direct chat answer not marked sent", err),
    );
  return true;
}

interface DmRun {
  /** The thread. */
  runId: string;
  fenceToken: string;
  /** The message the run answers. */
  turnId?: string;
}

/** The projector's two hooks for Dex's DM automation. Neither throws. */
export function createDmAnswerer(deps: DmAnswerDeps): {
  /** A turn the run goes on from (it waits on background work) ended with
   *  this text: sent now, not when the work ends. */
  onRunAnswer: (run: DmRun & { text: string }) => void;
  onRunEnded: (run: DmRun & { status: RunEndStatus }) => Promise<void>;
} {
  const messageParts = new SqlThreadMessagePartStorage(deps.db);
  /** Per run, what `onRunAnswer` sent; the end waits for it. */
  const saying = new Map<string, Promise<string[]>>();
  const runKey = (run: DmRun) => `${run.runId}\u0000${run.fenceToken}`;

  const chatOf = async (run: DmRun) => {
    if (!run.turnId?.startsWith("chmsg-")) return null;
    const dexId = await dexUserId(deps.db);
    return dexId ? dexDmChat(deps.db, dexId, { threadId: run.runId }) : null;
  };

  /** This run's thread was settled as failed, whatever its stream ended on
   *  (a cancel or the reaper lands first). */
  const settledFailed = async (run: DmRun) => {
    const thread = await deps.db
      .selectFrom("threads")
      .select("id")
      .where("id", "=", run.runId)
      .where("run_fence_token", "=", run.fenceToken)
      .where("status", "=", "failed")
      .executeTakeFirst();
    return !!thread;
  };

  const answer = async (run: DmRun, said: string[]) => {
    const chat = await chatOf(run);
    if (!chat || !run.turnId) return;
    const { messages } = await messageParts.loadWindow(run.runId, {
      limit: 100,
      includeInFlight: true,
      excludeSubtasks: true,
    });
    const parts = turnParts(
      messages,
      run.turnId,
      synthesizedErrorMessageId(run.runId, run.fenceToken),
    );
    if (!parts) throw new Error("the turn's message is not in its thread");
    const text = dmAnswerOf(parts, chat.to.conversationId, said);
    if (!text) return;
    const key = dmAnswerKey(run.turnId);
    for (const [i, send] of channelSends(text).entries()) {
      // In order: what the channel refused keeps the rest from being sent.
      if (!(await sendOnce(deps, chat, i ? `${key}:${i}` : key, send))) return;
    }
  };

  return {
    onRunAnswer: (run) => {
      if (!run.turnId?.startsWith("chmsg-")) return;
      const key = runKey(run);
      const before = saying.get(key) ?? Promise.resolve<string[]>([]);
      saying.set(
        key,
        before.then(async (said) => {
          try {
            const quiet = run.text.search(QUIET);
            const text = (
              quiet < 0 ? run.text : run.text.slice(0, quiet)
            ).trim();
            const chat = text ? await chatOf(run) : null;
            if (!chat) return said;
            const id = createHash("sha256")
              .update(text)
              .digest("hex")
              .slice(0, 16);
            for (const [i, send] of channelSends(text).entries()) {
              const sendKey = `${dmAnswerKey(run.turnId!)}:said:${id}:${i}`;
              if (!(await sendOnce(deps, chat, sendKey, send))) return said;
            }
            return [...said, text];
          } catch (err) {
            console.error("[channels] direct chat turn answer not sent", err);
            return said;
          }
        }),
      );
    },
    onRunEnded: async (run) => {
      try {
        const key = runKey(run);
        const said = (await saying.get(key)) ?? [];
        saying.delete(key);
        if (!run.turnId?.startsWith("chmsg-")) return;
        if (run.status === "failed" || (await settledFailed(run))) {
          await noticeDmRunFailed(deps, run);
        } else {
          await answer(run, said);
        }
      } catch (err) {
        console.error("[channels] direct chat run end not told", err);
        // Nothing was sent (a sent answer keeps the notice back): say so.
        await noticeDmRunFailed(deps, run).catch(() => {});
      }
    },
  };
}
