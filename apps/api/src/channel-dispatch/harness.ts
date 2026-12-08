/**
 * The channel dispatcher: for one addressed message in a channel conversation,
 * a short model loop that answers it directly, opens a card for the Super
 * Agent, or follows up on one of the conversation's cards.
 *
 * Stateless and not a registered harness: no thread, run or projector. The
 * caller assembles the context and passes a `runStep` (DBOS's in a workflow)
 * that records each model call and each tool call, so a replay repeats none.
 */

import { generateText, type ModelMessage, type ToolResultPart } from "ai";
import { assertAiBudget } from "@/core/plan-feature-gate";
import { resolveTier } from "@/core/resolve-tier";
import type { StudioContext } from "@/core/studio-context";
import { DISPATCHER_RULES } from "./prompt";
import {
  type CallTool,
  callToolAs,
  DISPATCHER_TOOLS,
  type DispatchScope,
  runDispatcherTool,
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
  | { output: unknown; error: null }
  | { output: null; error: string };

/**
 * Side effects one dispatch may have, so injected channel text can't make one
 * message spam the conversation or the board. Per dispatch only: parallel
 * dispatches in one conversation are not limited.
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
  const system = `${input.system}\n\n${DISPATCHER_RULES}`;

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
          tools: DISPATCHER_TOOLS,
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
      const outcome = await runLimited(call.toolName, used, () =>
        runStep(
          `dispatcher-tool-${round}-${index}-${call.toolName}`,
          (): Promise<ToolOutcome> =>
            runDispatcherTool(call, input, callTool).then(
              (output) => ({ output: output ?? null, error: null }),
              (err: unknown) => ({
                output: null,
                error: err instanceof Error ? err.message : String(err),
              }),
            ),
        ),
      );
      toolCalls.push({
        toolName: call.toolName,
        input: call.input,
        ...outcome,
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

/** Run `run` unless its tool's group is spent; a call that runs counts. */
async function runLimited(
  toolName: string,
  used: Map<string, number>,
  run: () => Promise<ToolOutcome>,
): Promise<ToolOutcome> {
  const limit = LIMITS[toolName];
  if (!limit) return run();
  const count = used.get(limit.group) ?? 0;
  if (count >= limit.max) return { output: null, error: limit.error };
  used.set(limit.group, count + 1);
  return run();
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
