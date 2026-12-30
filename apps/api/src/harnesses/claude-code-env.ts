import { CODEX_SUBSCRIPTION_PROVIDER_ID } from "@decocms/shared/harness/codex-models";
/**
 * Model credentials for the sandbox-hosted claude-code harness.
 *
 * The Claude Agent SDK takes its model configuration from the environment, not
 * from an argument, so Studio's resolved credential has to be translated into
 * the variables the SDK reads and pushed to the sandbox before a run.
 *
 * Three supported shapes:
 *  - an Anthropic key, used directly;
 *  - the dispatching user's own Claude subscription, linked over OAuth, which
 *    the CLI takes on its own `CLAUDE_CODE_OAUTH_TOKEN` variable — the run then
 *    bills that person's plan, not the org's API credit;
 *  - an OpenRouter key against OpenRouter's Anthropic-compatible endpoint
 *    ("Anthropic skin"), which speaks the Messages API natively — including
 *    thinking blocks and native tool use — so no translation layer is needed.
 *    `ANTHROPIC_API_KEY` must be explicitly empty there or it wins over
 *    `ANTHROPIC_AUTH_TOKEN` and the run fails on the wrong credential.
 *    `deco` (the Deco AI Gateway) provisions OpenRouter keys used against
 *    openrouter.ai directly, so it takes the same path — as it does in every
 *    other provider switch (`provider-from-secret`, `studio-provider`).
 *  - the dispatching user's own GitHub Copilot plan: their GitHub token as a
 *    bearer against Copilot's Anthropic-compatible `/v1/messages`, which takes
 *    Copilot's own (dotted) Claude model ids.
 *
 * Anything else fails loudly at dispatch. The alternative — provisioning a pod
 * with a credential the SDK cannot use — surfaces as an opaque model error
 * several minutes later, which is much worse than a clear refusal now.
 */

import { isClaudeCodeModel } from "@decocms/shared/harness/claude-code-models";
import { RUN_CLASS_METADATA_KEY } from "@/dispatch-queue/run-priority";
import {
  CLAUDE_OPUS,
  CLAUDE_SONNET,
  claudeDefaultEffort,
  PREVIOUS_CLAUDE_OPUS,
} from "@decocms/shared/sdk/lib/claude-lineup";

/**
 * Pseudo-provider id for a user's own Claude subscription (linked over OAuth,
 * stored per user). Not an `ai-providers` registry id — it never resolves to a
 * model SDK, only to this harness's environment.
 */
export const CLAUDE_SUBSCRIPTION_PROVIDER_ID = "claude-subscription";

/** Pseudo-provider id for a user's own GitHub Copilot plan (stored per user). */
export const GITHUB_COPILOT_PROVIDER_ID = "github-copilot";

/** The user's own plans, which outrank and bypass the org's model keys. */
export function isUserPlanCredential(credentialId: string): boolean {
  return (
    credentialId === CODEX_SUBSCRIPTION_PROVIDER_ID ||
    credentialId === CLAUDE_SUBSCRIPTION_PROVIDER_ID ||
    credentialId === GITHUB_COPILOT_PROVIDER_ID
  );
}

/**
 * The chat model of a run billed to the user's own plan when the org has no
 * model of its own: the user's Claude pick, else the harness's default.
 */
export function claudeSubscriptionChatModel(
  credentialId: string = CLAUDE_SUBSCRIPTION_PROVIDER_ID,
  pickedModelId?: string,
): {
  credentialId: string;
  thinking: { id: string; title: string; provider: string };
} {
  const id =
    pickedModelId && isClaudeCodeModel("anthropic", pickedModelId)
      ? pickedModelId
      : CLAUDE_CODE_MODEL.anthropic.chat;
  return {
    credentialId,
    thinking: { id, title: id, provider: "anthropic" },
  };
}

/** OpenRouter's Anthropic-compatible base. The SDK appends `/v1/messages`. */
const OPENROUTER_ANTHROPIC_BASE_URL = "https://openrouter.ai/api";

/** Copilot's Anthropic-compatible base. The SDK appends `/v1/messages`. */
export const GITHUB_COPILOT_BASE_URL = "https://api.githubcopilot.com";
/** Copilot refuses a personal access token unless the request names Copilot CLI. */
export const COPILOT_INTEGRATION_ID = "copilot-developer-cli";
const COPILOT_INTEGRATION_HEADER = `Copilot-Integration-Id: ${COPILOT_INTEGRATION_ID}`;

/**
 * A chat's Claude model in Copilot's id form: `claude-sonnet-5-5` and
 * `anthropic/claude-sonnet-5.5` both become `claude-sonnet-5.5`. Null when
 * the id is not a Claude model.
 */
export function copilotModelId(modelId: string): string | null {
  // Copilot's ids carry no release date; left on, it reads as the version.
  const id = modelId.replace(/^anthropic\//, "").replace(/-\d{8}$/, "");
  if (!id.startsWith("claude-")) return null;
  const copilotId = id.replace(/-(\d+)-(\d+)$/, "-$1.$2");
  // GitHub keeps Opus 5.6 off on Copilot Business and Enterprise until an admin
  // turns it on, and a model that is off fails the run with a 400.
  return copilotId === CLAUDE_OPUS.copilot
    ? PREVIOUS_CLAUDE_OPUS.copilot
    : copilotId;
}

/**
 * A catalog's Claude model in Anthropic's id form, by the lineup's own naming
 * (`claude-lineup.ts`): `anthropic/claude-sonnet-5.5` becomes
 * `claude-sonnet-5-5`. An id already in Anthropic's form is kept. Null for any
 * other id: a guessed one fails the run, where falling back does not.
 */
function anthropicModelId(modelId: string): string | null {
  if (/^claude-[a-z0-9-]+$/.test(modelId)) return modelId;
  const catalog = /^anthropic\/claude-([a-z]+)-(\d+)\.(\d+)$/.exec(modelId);
  return catalog ? `claude-${catalog[1]}-${catalog[2]}-${catalog[3]}` : null;
}

/**
 * Which model a run gets when the chat did not pick a Claude model itself (see
 * `chosenModel` below) — the SDK drives the `claude` CLI, which only works
 * against Claude models, so any other slot id is not usable here.
 *
 * `default` is a task-board run's builder. `chat` is an interactive chat, which
 * honors the model the chat picked and otherwise runs the builder's model.
 * `automation` is an automation's run and honors its configured model too.
 *
 * `reviewer` is a cheaper tier for the Reviewer, whose job is
 * to read a diff and reach a verdict rather than write the change. Together
 * those two ran MORE threads than the Super Agent on one month of production
 * boards (1,247 vs 707) and took 57% of the spend — all of it at the builder's
 * model. On by default via the `cheap_reviewer_model` flag; an org opts back
 * into reviewing on the builder's model by setting it to exactly `false`.
 *
 * `conflict` is the same cheap tier for a merge-conflict re-run. The change is
 * already written and already approved; the run replays the base branch over it
 * and reconciles two known texts. That is not the work the builder's model is
 * priced for, and it is a class of its own rather than `reviewer` so the run
 * metadata says what the run actually was.
 */
export type ClaudeCodeModelClass =
  | "default"
  | "chat"
  | "automation"
  | "reviewer"
  | "conflict";

const CLAUDE_CODE_MODEL: Record<
  "anthropic" | "openrouter" | "copilot",
  Record<ClaudeCodeModelClass, string>
> = {
  anthropic: {
    default: CLAUDE_OPUS.anthropic,
    chat: CLAUDE_OPUS.anthropic,
    automation: CLAUDE_OPUS.anthropic,
    reviewer: CLAUDE_SONNET.anthropic,
    conflict: CLAUDE_SONNET.anthropic,
  },
  openrouter: {
    default: CLAUDE_OPUS.openrouter,
    chat: CLAUDE_OPUS.openrouter,
    automation: CLAUDE_OPUS.openrouter,
    reviewer: CLAUDE_SONNET.openrouter,
    conflict: CLAUDE_SONNET.openrouter,
  },
  // Sonnet even for the builder: Copilot plans gate Opus per account (off on a
  // fresh Pro seat), and an unavailable model fails the run with a 400.
  copilot: {
    default: CLAUDE_SONNET.copilot,
    chat: CLAUDE_SONNET.copilot,
    automation: CLAUDE_SONNET.copilot,
    reviewer: CLAUDE_SONNET.copilot,
    conflict: CLAUDE_SONNET.copilot,
  },
};

/**
 * `runMetadata` key carrying the class from the enqueue to this dispatch. A
 * free-form string on the durable run snapshot, same as `runClass` — adding it
 * changes no schema and no DBOS step I/O.
 */
export const MODEL_CLASS_METADATA_KEY = "claudeCodeModelClass";

/** Thread metadata key holding a task run's `appendInstructions`, reused by
 *  every later turn on that thread. */
export const TASK_RUN_INSTRUCTIONS_KEY = "taskRunInstructions";

/** Narrow an untrusted `runMetadata` value to a class. Pure — unit-tested. */
export function modelClassFromMetadata(
  value: string | undefined,
): ClaudeCodeModelClass {
  if (value === "reviewer") return "reviewer";
  if (value === "conflict") return "conflict";
  if (value === "automation") return "automation";
  return "default";
}

/**
 * Per-response output ceiling for the CLI, in tokens.
 *
 * Unset, the SDK asks for the model's own maximum (64k on Opus), and OpenRouter
 * rejects the WHOLE request with a 402 unless the balance covers that ceiling —
 * even though a turn almost never emits a fraction of it. That was the single
 * biggest killer of production runs: 28 of 36 fatal thread errors across six
 * orgs read `requires more credits … requested up to 64000 tokens, but can only
 * afford 47750`, and every one of them forced a fresh retry that re-read the
 * whole context.
 *
 * 32k is above any turn we have observed and halves the balance a run must hold
 * to start. It bounds the REQUEST, not the work: a turn that needs more output
 * continues in the next one.
 */
export const CLAUDE_CODE_MAX_OUTPUT_TOKENS = 32_000;

/**
 * Per-run turn ceiling, by class. `null` means "the SDK's own default", which
 * is what the Super Agent keeps — capping the role that writes the change would
 * strand half-finished work on a branch.
 *
 * A reviewer is capped because its cost is superlinear in turns: every turn
 * re-reads the whole context, so a 150k-token review at 52 turns bills ~7.9M
 * input tokens. 60 is a backstop, not a squeeze — it sits just above the worst
 * review measured (52) so a runaway is bounded while a normal one is untouched.
 * The run is TOLD its budget (see the harness runner), so the saving comes from
 * it planning against the cap rather than from the cap cutting it off.
 */
const CLAUDE_CODE_MAX_TURNS: Record<ClaudeCodeModelClass, number | null> = {
  default: null,
  chat: null,
  automation: null,
  reviewer: 60,
  conflict: 60,
};

/**
 * Keeps MCP tool schemas OUT of the turn-1 prompt.
 *
 * The harness mounts an org's connections without `alwaysLoad` so their tools
 * stay behind Claude Code's tool search (see `mcpServersFor` in the harness
 * runner) — but that only happens when tool search is ON, and the CLI turns it
 * off by default against a non-first-party `ANTHROPIC_BASE_URL`, which is every
 * OpenRouter and Deco-gateway run. Those runs therefore loaded every mounted
 * tool eagerly: one production org's 22 connections came to ~1.5MB of schemas
 * (VTEX's `tools/list` alone is 990KB) and failed every run on `Prompt is too
 * long` before its first tool call.
 *
 * Set on every shape rather than only the proxied ones: a first-party
 * credential already defers by default, so this is a no-op there, and one code
 * path beats a provider matrix that has to be kept in sync with the CLI's own
 * default.
 *
 * Verified against real OpenRouter rather than assumed, because the mechanism
 * is not what its name suggests. Claude Code does tool search CLIENT-side: it
 * withholds the deferred tools itself and offers an ordinary `ToolSearch`
 * function tool it answers locally. The only thing on the wire is
 * `defer_loading: true` on a single `DeferredToolPlaceholder`, alongside the
 * loaded tools — so none of OpenRouter's server-tool variants
 * (`tool_search_tool_regex_20251119`, and the `bm25` one it rejects) is ever
 * requested. Anthropic models through OpenRouter accept that shape and honour
 * the deferral; the one rule is that at least one tool stay loaded, which the
 * CLI's own always-loaded set satisfies.
 */
const TOOL_SEARCH = "1";

/**
 * Five-minute prompt cache instead of the CLI's default one hour. A 1h write is
 * billed at 2x input against 1.25x for 5m, and a chat turn writes ~200k tokens
 * of prompt that is rarely reused an hour later, so the longer TTL only raised
 * the price of every write.
 */
const PROMPT_CACHE_5M = "1";

/** The subset of a resolved model source this needs. */
export interface ClaudeCodeCredential {
  providerId: string;
  apiKey: string;
  /** Credential-specific override; wins over the provider default. */
  baseUrl?: string;
}

export class UnsupportedClaudeCodeProviderError extends Error {
  constructor(providerId: string) {
    super(
      `the claude-code harness needs an Anthropic, OpenRouter, Deco or GitHub Copilot model ` +
        `credential; this run's model resolves to "${providerId}". Point the ` +
        `agent's thinking model at one of those, or run it with Decopilot.`,
    );
    this.name = "UnsupportedClaudeCodeProviderError";
  }
}

/**
 * Environment for one run. Values are secrets — never log the result.
 *
 * `null` deletes a variable on the daemon's config channel, which is how a
 * sandbox that previously ran with a different credential shape stops carrying
 * the stale one (a leftover `ANTHROPIC_API_KEY` would silently outrank an
 * OpenRouter auth token).
 */
export function claudeCodeEnvFromCredential(
  credential: ClaudeCodeCredential,
  modelClass: ClaudeCodeModelClass = "default",
  /** The model a chat picked or an automation was configured with; the other
   *  classes run their own. */
  chosenModel?: string,
): Record<string, string | null> {
  const { providerId, apiKey, baseUrl } = credential;
  const honoredModel =
    modelClass === "chat" || modelClass === "automation" ? chosenModel : null;
  const modelFor = (shape: "anthropic" | "openrouter") => {
    const classModel = CLAUDE_CODE_MODEL[shape][modelClass];
    if (!honoredModel) return classModel;
    // The org catalog's id form is not the one a linked Claude plan takes.
    if (modelClass === "automation" && shape === "anthropic") {
      return anthropicModelId(honoredModel) ?? classModel;
    }
    return isClaudeCodeModel(
      shape === "anthropic" ? shape : providerId,
      honoredModel,
    )
      ? honoredModel
      : classModel;
  };
  /** Properties of the run, not of the credential — so every shape carries them.
   *  `null` deletes the turn cap, so a sandbox that last ran a reviewer does not
   *  carry that cap into a Super Agent run. */
  const maxTurns = CLAUDE_CODE_MAX_TURNS[modelClass];
  const budget = {
    CLAUDE_CODE_MAX_OUTPUT_TOKENS: `${CLAUDE_CODE_MAX_OUTPUT_TOKENS}`,
    CLAUDE_CODE_MAX_TURNS: maxTurns === null ? null : `${maxTurns}`,
    ENABLE_TOOL_SEARCH: TOOL_SEARCH,
    FORCE_PROMPT_CACHING_5M: PROMPT_CACHE_5M,
    // Only Copilot sets it; null clears a previous Copilot run's header.
    ANTHROPIC_CUSTOM_HEADERS: null,
  };
  const modelEnv = (model: string) => ({
    CLAUDE_CODE_MODEL: model,
    CLAUDE_CODE_EFFORT: claudeDefaultEffort(model),
  });
  if (providerId === "anthropic") {
    return {
      ...budget,
      ...modelEnv(modelFor("anthropic")),
      ANTHROPIC_API_KEY: apiKey,
      ANTHROPIC_AUTH_TOKEN: null,
      CLAUDE_CODE_OAUTH_TOKEN: null,
      ANTHROPIC_BASE_URL: baseUrl ?? null,
    };
  }
  if (providerId === CLAUDE_SUBSCRIPTION_PROVIDER_ID) {
    // A user's own Claude plan, linked over OAuth. The CLI reads the OAuth
    // token from its own variable; both key variables must be cleared or a
    // leftover one outranks it and the run bills the org's API credit instead.
    return {
      ...budget,
      ...modelEnv(modelFor("anthropic")),
      CLAUDE_CODE_OAUTH_TOKEN: apiKey,
      ANTHROPIC_API_KEY: null,
      ANTHROPIC_AUTH_TOKEN: null,
      ANTHROPIC_BASE_URL: null,
    };
  }
  if (providerId === "openrouter" || providerId === "deco") {
    return {
      ...budget,
      ...modelEnv(modelFor("openrouter")),
      // Empty, not absent: a non-empty API key takes precedence over the auth
      // token and would be sent to OpenRouter as an Anthropic key.
      ANTHROPIC_API_KEY: "",
      ANTHROPIC_AUTH_TOKEN: apiKey,
      CLAUDE_CODE_OAUTH_TOKEN: null,
      ANTHROPIC_BASE_URL: baseUrl ?? OPENROUTER_ANTHROPIC_BASE_URL,
    };
  }
  if (providerId === GITHUB_COPILOT_PROVIDER_ID) {
    const chosen = honoredModel ? copilotModelId(honoredModel) : null;
    return {
      ...budget,
      ...modelEnv(chosen ?? CLAUDE_CODE_MODEL.copilot[modelClass]),
      // Empty, not absent, for the same reason as OpenRouter above.
      ANTHROPIC_API_KEY: "",
      ANTHROPIC_AUTH_TOKEN: apiKey,
      CLAUDE_CODE_OAUTH_TOKEN: null,
      ANTHROPIC_BASE_URL: GITHUB_COPILOT_BASE_URL,
      // Copilot refuses a personal access token ("not supported for this
      // endpoint") unless the request names Copilot CLI's integration.
      ANTHROPIC_CUSTOM_HEADERS: COPILOT_INTEGRATION_HEADER,
    };
  }
  throw new UnsupportedClaudeCodeProviderError(providerId);
}

/**
 * Environment for one run, from how it was started. A classed run (the board's,
 * a trigger's) runs the model class it names, the builder's when it names none.
 * An unclassed run is a chat, unless it is an automation someone ran by hand.
 */
export function claudeCodeEnvForRun(
  credential: ClaudeCodeCredential,
  runMetadata: Record<string, string> | undefined,
  chosenModel?: string,
): Record<string, string | null> {
  const named = modelClassFromMetadata(runMetadata?.[MODEL_CLASS_METADATA_KEY]);
  const modelClass =
    runMetadata?.[RUN_CLASS_METADATA_KEY] || named === "automation"
      ? named
      : "chat";
  return claudeCodeEnvFromCredential(credential, modelClass, chosenModel);
}
