/**
 * Studio sends a founder the final text of each turn of Dex's DM automation,
 * and the question it stopped on, through the chat's channel as Dex: what the
 * channels worker does for the runs it posts, and what Dex's instructions
 * assume.
 *
 * Only Studio's own turns (`chmsg-…`): a run the channels worker posted on
 * the thread (an event, a replay) is the worker's to deliver. A failed run
 * keeps its notice (`noticeDmRunFailed`).
 *
 * Sent once per turn, across retries and pods (`sendOnce`).
 */

import { createHash } from "node:crypto";
import { synthesizedErrorMessageId } from "@/api/routes/decopilot/message-ids";
import type { RunEndStatus } from "@/api/routes/decopilot/run-notify";
import { dexUserId } from "@/auth/bot-role";
import { readLiveMessageIds } from "@/harnesses/live-message-part";
import { liveRunIdOf } from "@/harnesses/live-messages";
import { createAutomationsStorage } from "@/storage/automations";
import { SqlThreadMessagePartStorage } from "@/storage/thread-message-parts";
import {
  dexDmChat,
  DM_RUN_FAILED_TEXT,
  dmAnswerKey,
  type DmNoticeDeps,
  type DmTurnTarget,
  noticeDmRunFailed,
  refusedKey,
  RETRY_FOR_MS,
  sendToDm,
} from "./dm-channel";

/** "Nothing more to say" (the worker's `noDataOf`, apps/whatsapp/src/ask.ts).
 *  What follows it is for the team, never for the founder. */
const QUIET = /\[sem-dados\]/i;

const cutQuiet = (text: string) => text.split(QUIET, 1)[0]!.trim();

/** The channel's limit on one send is 4096. */
const MAX_SEND_CHARS = 4_000;

interface AnswerPart {
  type: string;
  text?: string;
  state?: string;
  input?: unknown;
}

const record = (value: unknown): Record<string, unknown> =>
  value && typeof value === "object" ? (value as Record<string, unknown>) : {};

const isPendingAsk = (part: AnswerPart) =>
  part.type === "tool-user_ask" && part.state === "input-available";

/** The arguments of what the turn sent to this chat itself, by a direct call
 *  the channel took. */
function sentBy(
  part: AnswerPart,
  chat: string,
): Record<string, unknown> | null {
  if (part.type !== "tool-CHANNELS_ACTION_SEND") return null;
  if (part.state !== "output-available") return null;
  const args = record(record(part.input).arguments);
  return args.group_jid === chat || args.chat === chat ? args : null;
}

/** The actions that put words or an image in the chat (not a reaction, or a
 *  link made for the text to carry). */
const SAYS = /\b(send_message|bot_say|daily_ready)\b/;

const SHELL_SEND = /\bdecocms tools call\s[^;&|]*\bCHANNELS_ACTION_SEND\b/;

/** The action the part ran on this chat, or the whole command that ran it;
 *  null for neither. A command that is only the call renders as the tool
 *  itself; one that does more stays a command, and counts when it names the
 *  chat. */
function actedOn(part: AnswerPart, chat: string): string | null {
  const { tool, command } = record(part.input);
  if (sentBy(part, chat)) return String(tool);
  return part.type === "tool-bash" &&
    part.state === "output-available" &&
    typeof command === "string" &&
    SHELL_SEND.test(command) &&
    command.includes(chat)
    ? command
    : null;
}

/** The question the turn stopped on, its choices as the channel's buttons. */
function questionOf(part: AnswerPart | undefined): string {
  const { prompt, type, options } = record(part?.input);
  if (typeof prompt !== "string" || !prompt.trim()) return "";
  const choices =
    type === "confirm"
      ? ["Sim", "Não"]
      : type === "choice" && Array.isArray(options)
        ? options.filter((o): o is string => typeof o === "string")
        : [];
  return [prompt.trim(), ...choices.map((c) => `[opção] ${c}`)].join("\n");
}

const spaced = (text: string) => text.replace(/\s+/g, " ").trim();

/** The texts of `parts`, without one written again before another message was
 *  read: a run told twice that its background work ended says so twice. */
function unrepeated(parts: readonly AnswerPart[]): string[] {
  const texts: string[] = [];
  const seen = new Set<string>();
  for (const part of parts) {
    if (readLiveMessageIds([part]).length > 0) seen.clear();
    if (part.type !== "text" || !part.text?.trim()) continue;
    const text = spaced(part.text);
    if (!seen.has(text)) texts.push(part.text);
    seen.add(text);
  }
  return texts;
}

/**
 * What Studio sends for a turn, from its parts; null for nothing.
 *
 * As the worker reads an answer: the text written after the last tool call,
 * cut at `[sem-dados]`, then the question it stopped on. With neither, the
 * last text it wrote, unless it sent the chat something after it. A turn that
 * wrote nothing and sent nothing to the chat tells the founder it failed, as
 * a failed run does.
 *
 * Only a text the turn sent word for word itself is not sent again: whether
 * something else it sent was already the answer is the model's to say, with
 * `[sem-dados]`.
 *
 * `said`: what Studio sent already while the run went on (`onRunAnswer`),
 * taken out of the text as the worker does. `joined`: its answers to messages
 * that joined the run, left out only when one is the whole text again. Not
 * even then when the text came after another message that joined: it answers
 * that one.
 */
export function dmAnswerOf(
  parts: readonly AnswerPart[],
  chat: string,
  said: readonly string[] = [],
  joined: readonly string[] = [],
): string | null {
  const texts = (from: number) =>
    parts
      .slice(from)
      .flatMap((p) => (p.type === "text" && p.text?.trim() ? [p.text] : []));
  const lastTool = parts.findLastIndex(
    (p) => p.type.startsWith("tool-") && !isPendingAsk(p),
  );
  const question = questionOf(parts.findLast(isPendingAsk));
  const acted = parts.map((p) => actedOn(p, chat));
  const lastText = parts.findLastIndex(
    (p) => p.type === "text" && p.text?.trim(),
  );
  const saidAfter = acted.slice(lastText + 1).some((a) => a && SAYS.test(a));
  const final = unrepeated(parts.slice(lastTool + 1)).join("\n");
  const written =
    final || (question || saidAfter ? "" : (texts(0).at(-1) ?? ""));
  const left = said.reduce((text, t) => text.replace(t, ""), cutQuiet(written));
  const answersAnother =
    final && readLiveMessageIds(parts.slice(lastTool + 1)).length > 0;
  const unsaid =
    !answersAnother && joined.some((t) => spaced(t) === spaced(left))
      ? ""
      : left;

  const repeated = new Set(
    parts.flatMap((p) => {
      const text = sentBy(p, chat)?.text;
      return typeof text === "string" ? [spaced(text)] : [];
    }),
  );
  const answer = [unsaid.trim(), question]
    .filter((text) => text && !repeated.has(spaced(text)))
    .join("\n\n");
  if (answer) return answer;
  return question || texts(0).length > 0 || acted.some(Boolean)
    ? null
    : DM_RUN_FAILED_TEXT;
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

/** The claim of the `place`-th pod (from 0) to send the message `key`. */
const placeKey = (key: string, place: number) =>
  place === 0 ? key : `${key}:again${place === 1 ? "" : place}`;

/**
 * Sends `text` once for `key`, the worker's idempotency key (`sendToDm`). A
 * pod that finds it claimed was started again after another died: it sends
 * with the same key, and the worker tells what went already.
 *
 * False only for a message that didn't go in all the time it was tried, and
 * that no pod is still sending: each claims its place in line, and only the
 * last one gives up, marking it so (`refusedKey`). True when it went, may
 * have, or a later pod has it.
 */
async function sendOnce(
  deps: DmNoticeDeps,
  chat: { triggerId: string; to: DmTurnTarget },
  key: string,
  text: string,
): Promise<boolean> {
  const fires = createAutomationsStorage(deps.db);
  const sentKey = `${key}:sent`;
  /** Whether it went or was given up; null while neither is known. */
  const outcome = async () => {
    if (await fires.triggerFired(chat.triggerId, sentKey)) return true;
    return (await fires.triggerFired(chat.triggerId, refusedKey(key)))
      ? false
      : null;
  };
  const before = await outcome();
  if (before !== null) return before;
  // Before the claim: a failure here leaves the message to be sent.
  const ctx = await deps.contextOf(chat.to.organizationId, chat.to.userId);
  if (!ctx) throw new Error("no context for the chat's user");
  let place = 0;
  while (
    !(await fires.claimTriggerFire(chat.triggerId, placeKey(key, place)))
  ) {
    place++;
  }
  if (place > 0) {
    // Given up just before this pod took its place.
    const now = await outcome();
    if (now !== null) return now;
  }
  try {
    await sendToDm(deps, ctx, chat.to, key, text, {
      again: place > 0,
      // Longer than the pod before, by its last try: the last in line ends last.
      forMs: (deps.retryForMs ?? RETRY_FOR_MS) * (1 + place / 2),
    });
  } catch (err) {
    console.error("[channels] direct chat answer not sent", err);
    if ((await outcome()) === true) return true;
    // In one go: a pod that comes next sees both, or neither.
    const last = await deps.db.transaction().execute(async (trx) => {
      const marks = createAutomationsStorage(trx);
      const next = placeKey(key, place + 1);
      if (!(await marks.claimTriggerFire(chat.triggerId, next))) return false;
      await marks.claimTriggerFire(chat.triggerId, refusedKey(key));
      return true;
    });
    return !last;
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

/** A text sent while the run went on; `toJoined`: to a message that joined it. */
interface Said {
  text: string;
  toJoined: boolean;
}

/** The projector's hooks for Dex's DM automation. None throws. */
export function createDmAnswerer(
  deps: DmNoticeDeps & {
    /** "typing…" in the chat, on the message being answered (`showDmTyping`). */
    showTyping: (chat: string, messageId: string) => Promise<void>;
  },
): {
  /** The run is working: "typing…" on the chat's newest message it took. */
  onRunProgress: (run: DmRun) => Promise<void>;
  /** A turn the run goes on from (it waits on background work) ended with
   *  this text: sent now, and not again at the end, as the worker does
   *  (`early`, apps/whatsapp/src/run-wait.ts). So is what a turn still
   *  working answered the founder's message that joined it
   *  (`liveMessageId`); not its answer to anything else that did. `readId`:
   *  the message the ended turn read before this text, so the same words to
   *  another message are sent too. */
  onRunAnswer: (
    run: DmRun & { text: string; liveMessageId?: string; readId?: string },
  ) => void;
  onRunEnded: (run: DmRun & { status: RunEndStatus }) => Promise<void>;
} {
  const messageParts = new SqlThreadMessagePartStorage(deps.db);
  /** Per run, what `onRunAnswer` sent; the end waits for it. */
  const saying = new Map<string, Promise<Said[]>>();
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

  const answer = async (run: DmRun, said: Said[]) => {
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
    const text = dmAnswerOf(
      parts,
      chat.to.conversationId,
      said.filter((s) => !s.toJoined).map((s) => s.text),
      said.filter((s) => s.toJoined).map((s) => s.text),
    );
    if (!text) return;
    const key = dmAnswerKey(run.turnId);
    for (const [i, send] of channelSends(text).entries()) {
      if (await sendOnce(deps, chat, i ? `${key}:${i}` : key, send)) continue;
      // In order: a piece that didn't go keeps the rest from being sent.
      // With none of it there, the founder hears it failed.
      if (i === 0) await noticeDmRunFailed(deps, run);
      return;
    }
  };

  return {
    onRunProgress: async (run) => {
      try {
        const chat = await chatOf(run);
        if (!chat) return;
        const newest = await deps.db
          .selectFrom("channel_segment_messages as m")
          .innerJoin("channel_segments as s", "s.id", "m.segment_id")
          .select("m.message_id")
          .where("s.thread_id", "=", run.runId)
          .where("s.trigger_id", "=", chat.triggerId)
          .orderBy("m.created_at", "desc")
          .limit(1)
          .executeTakeFirst();
        if (!newest) return;
        await deps.showTyping(chat.to.conversationId, newest.message_id);
      } catch (err) {
        // Told again in a few seconds.
        console.warn("[channels] direct chat typing not shown", err);
      }
    },
    onRunAnswer: (run) => {
      if (!run.turnId?.startsWith("chmsg-")) return;
      if (run.liveMessageId && !run.liveMessageId.startsWith("chmsg-")) return;
      const key = runKey(run);
      const before = saying.get(key) ?? Promise.resolve<Said[]>([]);
      saying.set(
        key,
        before.then(async (said) => {
          try {
            const text = cutQuiet(run.text);
            const chat = text ? await chatOf(run) : null;
            if (!chat) return said;
            // Two messages can have the same answer: each gets its own.
            const id =
              run.liveMessageId ??
              createHash("sha256")
                .update(run.readId ? `${run.readId}\n${text}` : text)
                .digest("hex")
                .slice(0, 16);
            for (const [i, send] of channelSends(text).entries()) {
              const sendKey = `${dmAnswerKey(run.turnId!)}:said:${id}:${i}`;
              if (!(await sendOnce(deps, chat, sendKey, send))) return said;
            }
            return [...said, { text, toJoined: !!run.liveMessageId }];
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
