/**
 * The channel dispatcher: for one addressed message in a channel conversation,
 * a short model loop that answers it directly, opens a card for the Super
 * Agent, or follows up on one of the conversation's cards.
 *
 * Stateless and not a registered harness: no thread, run or projector. The
 * caller assembles the context and passes a `runStep` (DBOS's in a workflow)
 * that records each model call and each tool call; a replay reads recorded
 * steps instead of running them. A step cut off before its record is saved
 * runs again: card writes first look for what they already wrote, and a reply
 * is sent at most once (see `sendOnce`), so it can be lost but never doubled.
 */

import { generateText, type ModelMessage, type ToolResultPart } from "ai";
import { assertAiBudget } from "@/core/plan-feature-gate";
import { resolveTier } from "@/core/resolve-tier";
import type { StudioContext } from "@/core/studio-context";
import { conversationEpicKey } from "./conversation-card";
import { DISPATCHER_RULES } from "./prompt";
import {
  type CallTool,
  callToolAs,
  dispatcherTools,
  type DispatchScope,
  READ_TOOLS,
  runDispatcherTool,
  type ToolDeps,
} from "./tools";

const MAX_ROUNDS = 4;

export type RunStep = <T>(name: string, fn: () => Promise<T>) => Promise<T>;

export interface ChannelDispatchInput extends DispatchScope {
  organizationId: string;
  /** The persona's prompt; the dispatcher's rules are appended to it. */
  system: string;
  /** The conversation context, assembled by the caller. Untrusted. */
  contextText: string;
}

export interface DispatchedToolCall {
  toolName: string;
  input: unknown;
  /** Null when the call failed; `error` says why. */
  output: unknown;
  error: string | null;
}

export interface ChannelDispatchResult {
  /** The model's text in its last round; never sent anywhere. */
  text: string;
  toolCalls: DispatchedToolCall[];
  usage: { inputTokens: number; outputTokens: number };
}

/** One model round, in a shape a step can record. */
interface ModelRound {
  text: string;
  calls: { toolCallId: string; toolName: string; input: unknown }[];
  messages: ModelMessage[];
  inputTokens: number;
  outputTokens: number;
}

type ToolOutcome =
  | { output: unknown; error: null; wrote: boolean }
  | { output: null; error: string; wrote: boolean };

/** Calls past this many in one round get an error and don't run. */
const MAX_CALLS_PER_ROUND = 8;

/**
 * Side effects one dispatch may have, so injected channel text can't make one
 * message spam the conversation or the board. Per dispatch only: parallel
 * dispatches in one conversation are not limited. A call counts once it
 * reaches its write; one refused before that doesn't.
 */
const CARD_LIMIT = {
  group: "card",
  max: 5,
  error: "This message already opened or followed up on 5 cards.",
};
const LIMITS: Record<string, { group: string; max: number; error: string }> = {
  reply: {
    group: "reply",
    max: 1,
    error: "You already replied to this message.",
  },
  open_card: CARD_LIMIT,
  follow_up: CARD_LIMIT,
};

export async function runChannelDispatcher(
  ctx: StudioContext,
  input: ChannelDispatchInput,
  {
    runStep,
    callTool = callToolAs(ctx),
  }: { runStep: RunStep; callTool?: CallTool },
): Promise<ChannelDispatchResult> {
  if (ctx.organization?.id !== input.organizationId) {
    throw new Error("The dispatcher runs in its conversation's organization");
  }
  // The epic bounds every card the tools touch, so it must be this
  // conversation's. Checked in a step: a recovery replays the answer the
  // dispatch started with, even if the epic was replaced since.
  const ownsEpic = await runStep("dispatcher-epic", async () => {
    const epic = await ctx.storage.taskBoard.findByExternalKey(
      input.organizationId,
      conversationEpicKey(input.connectionId, input.conversationId),
    );
    return epic?.id === input.epicId;
  });
  if (!ownsEpic) throw new Error("The epic isn't this conversation's");
  const tools = dispatcherTools(input);
  const system =
    "reply" in tools
      ? `${input.system}\n\n${DISPATCHER_RULES}`
      : `${input.system}\n\n${DISPATCHER_RULES}\n- This conversation can't take a reply yet, so there is no reply tool: delegate.`;
  const opened: string[] = [];
  const deps: ToolDeps = {
    opened,
    callTool,
    setOrigin: (cardId, origin) =>
      ctx.storage.taskBoard.setChannelOrigin(
        input.organizationId,
        cardId,
        origin,
      ),
    getOrigin: (cardId) =>
      ctx.storage.taskBoard.getChannelOrigin(input.organizationId, cardId),
  };

  const messages: ModelMessage[] = [
    { role: "user", content: input.contextText },
  ];
  const toolCalls: DispatchedToolCall[] = [];
  const usage = { inputTokens: 0, outputTokens: 0 };
  const used = new Map<string, number>();
  let text = "";

  for (let round = 1; round <= MAX_ROUNDS; round++) {
    // Budget and model inside the step: each round checks the budget, and a
    // replay reads recorded rounds without asking again.
    const step = await runStep(
      `dispatcher-model-${round}`,
      async (): Promise<ModelRound> => {
        await assertAiBudget(
          ctx,
          input.organizationId,
          "the channel dispatcher",
        );
        const tier = await resolveTier(ctx, "smart");
        const provider = await ctx.aiProviders.activate(
          tier.credentialId,
          input.organizationId,
        );
        const result = await generateText({
          model: provider.aiSdk.languageModel(tier.modelId),
          system,
          messages,
          tools,
        });
        return {
          text: result.text,
          calls: result.toolCalls.map(({ toolCallId, toolName, input }) => ({
            toolCallId,
            toolName,
            input,
          })),
          messages: result.responseMessages,
          inputTokens: result.usage.inputTokens ?? 0,
          outputTokens: result.usage.outputTokens ?? 0,
        };
      },
    );
    text = step.text;
    usage.inputTokens += step.inputTokens;
    usage.outputTokens += step.outputTokens;
    messages.push(...step.messages);
    if (step.calls.length === 0) break;

    // A call the SDK could not parse already has its error in `messages`.
    const answered = answeredCallIds(step.messages);
    const results: ToolResultPart[] = [];
    for (const [index, call] of step.calls.entries()) {
      if (answered.has(call.toolCallId)) {
        toolCalls.push({
          toolName: call.toolName,
          input: call.input,
          output: null,
          error: "The tool input was invalid.",
        });
        continue;
      }
      const limit = LIMITS[call.toolName];
      const refusal =
        index >= MAX_CALLS_PER_ROUND
          ? `At most ${MAX_CALLS_PER_ROUND} tool calls run per round.`
          : limit && (used.get(limit.group) ?? 0) >= limit.max
            ? limit.error
            : null;
      const name = `dispatcher-tool-${round}-${index}-${call.toolName}`;
      const outcome: ToolOutcome = refusal
        ? { output: null, error: refusal, wrote: false }
        : READ_TOOLS.has(call.toolName)
          ? await runRead(runStep, name, () =>
              runDispatcherTool(call, input, deps, { wrote: false }),
            )
          : call.toolName === "reply"
            ? await sendOnce(runStep, name, () => runWrite(call, input, deps))
            : await runStep(name, () => runWrite(call, input, deps));
      const out = outcome.output;
      if (
        call.toolName === "open_card" &&
        typeof out === "object" &&
        out !== null &&
        "card_id" in out &&
        typeof out.card_id === "string"
      ) {
        opened.push(out.card_id);
      }
      if (limit && outcome.wrote) {
        used.set(limit.group, (used.get(limit.group) ?? 0) + 1);
      }
      toolCalls.push({
        toolName: call.toolName,
        input: call.input,
        output: outcome.output,
        error: outcome.error,
      });
      results.push({
        type: "tool-result",
        toolCallId: call.toolCallId,
        toolName: call.toolName,
        output:
          outcome.error === null
            ? {
                type: "json",
                value: JSON.parse(JSON.stringify(outcome.output)),
              }
            : { type: "error-text", value: outcome.error },
      });
    }
    if (results.length > 0) messages.push({ role: "tool", content: results });
  }

  return { text, toolCalls, usage };
}

function errorText(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

/** A read throws inside its step, so the step's retries cover a blip; the
 *  model gets the error once they are spent. */
async function runRead(
  runStep: RunStep,
  name: string,
  read: () => Promise<unknown>,
): Promise<ToolOutcome> {
  try {
    const output = await runStep(name, read);
    return { output: output ?? null, error: null, wrote: false };
  } catch (err) {
    return { output: null, error: errorText(err), wrote: false };
  }
}

/** A write never throws out of its step: a retry could repeat it. */
async function runWrite(
  call: { toolName: string; input: unknown },
  scope: DispatchScope,
  deps: ToolDeps,
): Promise<ToolOutcome> {
  const attempt = { wrote: false };
  try {
    const output = await runDispatcherTool(call, scope, deps, attempt);
    return { output: output ?? null, error: null, wrote: attempt.wrote };
  } catch (err) {
    return { output: null, error: errorText(err), wrote: attempt.wrote };
  }
}

/**
 * A reply is sent at most once. Its intent step is recorded first; finding it
 * already recorded means an earlier process got past it and may have sent the
 * reply before its own step was recorded, so the send is skipped instead.
 */
async function sendOnce(
  runStep: RunStep,
  name: string,
  send: () => Promise<ToolOutcome>,
): Promise<ToolOutcome> {
  let fresh = false;
  await runStep(`${name}-intent`, async () => {
    fresh = true;
    return {};
  });
  if (fresh) return runStep(name, send);
  return runStep(
    name,
    async (): Promise<ToolOutcome> => ({
      output: { skipped: "possibly_sent" },
      error: null,
      wrote: true,
    }),
  );
}
function answeredCallIds(messages: ModelMessage[]): Set<string> {
  const ids = new Set<string>();
  for (const message of messages) {
    if (message.role !== "tool") continue;
    for (const part of message.content) {
      if (part.type === "tool-result") ids.add(part.toolCallId);
    }
  }
  return ids;
}
