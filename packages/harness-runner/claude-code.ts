/**
 * The `claude-code` harness: one Studio dispatch → one Claude Agent SDK turn.
 *
 * Runs inside the sandbox pod, next to the checkout the daemon already cloned.
 * Studio hands over a `HarnessStreamInputWire`; this returns the turn's whole
 * `UIMessageChunk[]`, which is all a turn ever is here — the SDK reports
 * nothing Studio can render until `result`. That is also what makes the
 * assistant `messageId` derivable (the Anthropic message id of the turn, so a
 * re-delivered turn dedupes).
 *
 * Tools come from three places and none needs configuring here: Claude Code's
 * built-ins operate on the checkout, Studio's own tools arrive over MCP from the
 * endpoint minted for this run (or, with `studioCli`, through the `decocms` CLI
 * holding that run's key), and the org's MCP connections arrive as one
 * server each (`orgMcps`, when the org opted in). Permissions are bypassed —
 * the pod is the isolation boundary. The only prompts that still reach Studio
 * are the user's own questions and plans (see `interactiveToolHook`).
 */

import { existsSync } from "node:fs";
import { isAbsolute, join } from "node:path";
import {
  forkSession,
  getSessionMessages,
  query,
} from "@anthropic-ai/claude-agent-sdk";
import { BackgroundTasks } from "./background-tasks";
import { type ImageBlock, imageBlocksFromUserMessage } from "./image-blocks";
import type {
  CanUseTool,
  HookCallbackMatcher,
  Options,
  SDKMessage,
  SDKResultMessage,
  SDKUserMessage,
  Settings,
} from "@anthropic-ai/claude-agent-sdk";
import type { HarnessStreamInputWire } from "@decocms/sandbox/dispatch/schemas";
import {
  liveMessageChunk,
  LiveMessageTurn,
  mergeTurnResults,
  type LiveMessageInbox,
} from "./live-messages";
import {
  buildRunContext,
  capRunContext,
  readToolState,
  type InitFacts,
  type RunContext,
  type ToolState,
} from "./run-context";
import {
  isPlainObject,
  processStudioCliHome,
  studioCliEnv,
  studioCliInstruction,
  studioMcpInstruction,
  studioCliPluginDir,
  studioToolCall,
  writeStudioCliSession,
} from "./studio-cli";
import {
  turnFinishChunks,
  turnStartChunks,
  UiChunkTranslator,
  type SdkResultMessage,
} from "./to-ui-chunks";

const ENVS = {
  STUDIO_MCP_SERVER_NAME: "studio",
  MODEL_ENV: "CLAUDE_CODE_MODEL",
  EXECUTABLE_ENV: "CLAUDE_CODE_PATH",
  // Absolute plugin dirs the sandbox daemon prefetched the org's skills into,
  // colon-separated. Set by the daemon, not by Studio: it is the daemon that
  // knows where it wrote them, and the value must not outlive that pod.
  PLUGIN_DIRS_ENV: "CLAUDE_CODE_PLUGIN_DIRS",
  MAX_TURNS_ENV: "CLAUDE_CODE_MAX_TURNS",
  EFFORT_ENV: "CLAUDE_CODE_EFFORT",
};

/**
 * The turn cap for this run, or `undefined` for the SDK's own default. Set by
 * Studio per model class (see `claude-code-env.ts`); a non-numeric or
 * non-positive value is treated as unset rather than failing the run — an
 * uncapped run is a cost problem, a refused one is a broken board.
 */
function maxTurnsFromEnv(): number | undefined {
  const parsed = Number(process.env[ENVS.MAX_TURNS_ENV]);
  return Number.isInteger(parsed) && parsed > 0 ? parsed : undefined;
}

const EFFORT_LEVELS = ["low", "medium", "high", "xhigh", "max"] as const;
type EffortLevel = (typeof EFFORT_LEVELS)[number];

/**
 * The reasoning effort for this run. Set by Studio from the run's model (see
 * `claude-code-env.ts`), so changing it needs no new sandbox image. Unset or
 * unrecognized is `low`: what every run got before Studio sent one.
 */
function effortFromEnv(): EffortLevel {
  const value = process.env[ENVS.EFFORT_ENV];
  return EFFORT_LEVELS.find((level) => level === value) ?? "low";
}

/**
 * Told to the model, because a cap it cannot see is a cap it walks into. With
 * the budget in the prompt it front-loads the work and commits a verdict.
 */
function turnBudgetInstruction(maxTurns: number): string {
  return (
    `You have at most ${maxTurns} turns for this run, and the run is cut off ` +
    `when they are spent. Plan for that budget: gather what you need in as ` +
    `few, as broad steps as you can, and reach and record your conclusion ` +
    `well before the last turn rather than exploring until you are stopped.`
  );
}

/**
 * The runner exits when the turn ends, so a tool that reports back LATER never
 * reaches the model: a run that armed one and stopped to wait was recorded as
 * completed with nothing done.
 */
const DEFERRED_RESULT_TOOLS = ["Monitor", "ScheduleWakeup"];

/** A pod hosts one agent, so these only lead the model to hand the question to itself. */
const AGENT_TEAM_TOOLS = ["ListAgents", "SendMessage", "Workflow"];

/** Built-ins backed by something a pod lacks: a session that outlives the turn, a claude.ai login, a second checkout. */
const POD_UNBACKED_TOOLS = [
  // A schedule fires between turns, when no run is reading the session.
  "CronCreate",
  "CronDelete",
  "CronList",
  // Syncs claude.ai design projects, through a claude.ai login.
  "DesignSync",
  // Notifies the user's terminal or their phone over Remote Control.
  "PushNotification",
  // Manages claude.ai routines, through a claude.ai login.
  "RemoteTrigger",
  // The daemon checkpoints and previews only the checkout it cloned.
  "EnterWorktree",
  "ExitWorktree",
  // The agent type that edits a terminal status line.
  "Agent(statusline-setup)",
];

/** Bundled skills that only drive something a pod lacks, hidden by name so every other skill stays discovered. */
const POD_UNBACKED_SKILLS = [
  // Its tools are the scheduling ones disallowed above.
  "loop",
  // Its tool is RemoteTrigger.
  "schedule",
  // Its tool is Workflow.
  "workflow-authoring",
  // There is no terminal to bind keys in.
  "keybindings-help",
  // Studio configures the run's Claude Code; nobody keeps a settings.json for it.
  "update-config",
  // Nothing prompts under bypassPermissions.
  "fewer-permission-prompts",
];

const ORG_FS_INSTRUCTION =
  "The organization filesystem is mounted at `/app/org/`; an `org/...` path " +
  "in older messages or skills means `/app/org/...`.";

/**
 * One frame of a turn's output. `error` accompanies whatever the turn managed
 * to produce and only ever appears on the last frame.
 */
export interface HarnessRunResult {
  chunks: unknown[];
  error?: { code: string; message: string } | null;
  timings?: Record<string, number>;
  /** Persistent mode: this turn ended cleanly and the runner awaits the next. */
  turnEnd?: boolean;
}

/**
 * An SDK session kept open between turns (HARNESS_RUNNER_PERSISTENT, set by the
 * daemon's session pool): the CLI and its MCP connections stay up, so the next
 * turn of the thread pays only the model. The daemon sends one process only
 * turns whose session-shaping input matches, so reusing it needs no check here.
 */
interface LiveSession {
  stream: ReturnType<typeof query>;
  messages: AsyncIterator<SDKMessage>;
  send: (message: SDKUserMessage) => void;
  /** Re-pointed at each turn's translator. */
  gate: { awaitUser: (toolCallId: string) => void };
  /** The memory the CLI was started with; it never changes inside one process. */
  memory: string;
}

const persistent = () => process.env.HARNESS_RUNNER_PERSISTENT === "1";
let live: LiveSession | null = null;

/** The streaming prompt a kept session reads its turns from. */
function inputChannel(): {
  iterable: AsyncIterable<SDKUserMessage>;
  send: (message: SDKUserMessage) => void;
} {
  const queue: SDKUserMessage[] = [];
  let wake: (() => void) | null = null;
  return {
    iterable: {
      async *[Symbol.asyncIterator]() {
        for (;;) {
          const next = queue.shift();
          if (next) yield next;
          else await new Promise<void>((resolve) => (wake = resolve));
        }
      },
    },
    send(message) {
      queue.push(message);
      wake?.();
      wake = null;
    },
  };
}

/** Images the runner cannot read are left to the annotation's path line. */
export function userTurn(
  input: HarnessStreamInputWire,
  readImages: (
    userMessage: unknown,
  ) => ImageBlock[] = imageBlocksFromUserMessage,
): SDKUserMessage {
  const prompt = promptForRun(input);
  const images = readImages(input.userMessage);
  return {
    type: "user",
    message: {
      role: "user",
      content:
        images.length === 0
          ? prompt
          : [{ type: "text", text: prompt }, ...images],
    },
    parent_tool_use_id: null,
    // Names the turn: in the transcript, so a rejected one can be cut out of
    // the session, and on the results of the CLI turns that read it.
    uuid: crypto.randomUUID(),
  } as SDKUserMessage;
}

const noImages = (): ImageBlock[] => [];

/**
 * Whether a result says it closes a CLI turn other than the one `turnUuid`
 * started. Only on what the result states: one that names neither a message nor
 * an origin (an older CLI) is taken as this run's, so no turn waits for a
 * result that already came.
 */
function endsAnotherTurn(
  result: SDKResultMessage,
  turnUuid: string | undefined,
): boolean {
  const uuids = result.user_message_uuids ?? [];
  if (turnUuid && uuids.length > 0) return !uuids.includes(turnUuid);
  return result.origin !== undefined && result.origin.kind !== "human";
}

/** A turn that carried image blocks was refused by the provider before it produced anything. */
class ImageTurnRejected extends Error {
  constructor(
    readonly turnUuid: string,
    readonly rejection: string,
  ) {
    super(`provider rejected a turn with image blocks (${rejection})`);
  }
}

/**
 * How the provider refused a request, as `status 400` or the CLI's error
 * category, when it is a client error that waiting cannot fix; `null` when it
 * is not (408, 429, 5xx, a connection failure).
 *
 * The CLI reports the refusal as a synthetic assistant message. Its text
 * carries `API Error: <status>` unless the CLI rewrote it (a 413 reads
 * "Request too large"), and then only the `invalid_request` category is
 * known to be a client error.
 *
 * Exported for the unit test: pure.
 */
export function clientRejection(
  category: string | undefined,
  text: string,
): string | null {
  const status = Number(/\bAPI Error: (\d{3})\b/.exec(text)?.[1]);
  if (Number.isInteger(status)) {
    const client = status >= 400 && status < 500;
    return client && status !== 408 && status !== 429
      ? `status ${status}`
      : null;
  }
  return category === "invalid_request" ? category : null;
}

/** The model provider's host, for logs. */
function providerHost(): string {
  const base = process.env.ANTHROPIC_BASE_URL;
  if (!base) return "api.anthropic.com";
  try {
    return new URL(base).hostname;
  } catch {
    return "unknown";
  }
}

/**
 * A copy of the session that ends just before the turn `turnUuid`, or `null`
 * when nothing precedes that turn or the session cannot be read.
 *
 * A refused request stays in the CLI's transcript, and the CLI sends it again
 * on every later turn of that session, kept or resumed: measured against the
 * bundled CLI, a refused image block was in the next two requests as well. So
 * the session cannot be continued; this cuts a new one from before the turn.
 */
async function sessionBeforeTurn(
  sessionId: string,
  turnUuid: string,
): Promise<string | null> {
  try {
    const messages = await getSessionMessages(sessionId);
    const index = messages.findIndex((message) => message.uuid === turnUuid);
    const previous = index > 0 ? messages[index - 1] : undefined;
    if (!previous) return null;
    const fork = await forkSession(sessionId, {
      upToMessageId: previous.uuid,
    });
    return fork.sessionId;
  } catch {
    return null;
  }
}

/**
 * Where a frame goes: one JSON line on stdout, read by the daemon and forwarded
 * to Studio as it arrives. Emitting per SDK message rather than once at the end
 * is what lets Studio persist a turn's work while the turn is still running.
 */
export type EmitFrame = (frame: HarnessRunResult) => void;

/**
 * The instruction that turns a restarted turn into a continuation.
 *
 * This is the INTERRUPTED-turn path, not the follow-up path, and the difference
 * is what survived. A turn cut short mid-flight never reached the `result` that
 * records its session (see `sessionFile`), so there is no transcript to resume —
 * not in a replacement pod, and not in this one. What it does have is the work
 * itself: the checkout, and on a replaced pod a clone of the branch the dying
 * daemon pushed on SIGTERM. So this tells the model where to look rather than
 * what was done — the repo is the source of truth for a turn that left no record
 * of itself.
 *
 * A turn that COMPLETED is the other case entirely, and needs none of this: its
 * session is saved to the org volume and restored into whatever pod the next
 * message lands in, so the SDK resumes the actual conversation.
 *
 * The "update, don't open a second one" line is load-bearing: without it a
 * continuation that finds its own finished work opens a duplicate pull request.
 */
function resumeInstruction(
  resume: { reason: string },
  branch: string | null,
): string {
  const ref = branch ? `\`${branch}\`` : "this task's branch";
  return [
    "",
    "---",
    "",
    "IMPORTANT — you are CONTINUING this task, not starting it. A previous " +
      `attempt was cut short by infrastructure (${resume.reason}), not by you, ` +
      "and its conversation is gone. Whatever it finished is on disk and in git.",
    "",
    "Before anything else, find out where it got to:",
    "- `git status` and `git diff` — uncommitted work in this checkout",
    `- \`git log --oneline -20\` — commits on ${ref}, including any the previous`,
    "  attempt's sandbox pushed as it shut down",
    "- Inspect `git remote get-url origin`, then use that provider's tools to check whether a pull or merge request already exists for the current branch",
    "",
    "Then CONTINUE that work — do not start the task over, and do not redo a " +
      "step that is already committed. If a pull request already exists for " +
      "this branch, push to it; never open a second one.",
  ].join("\n");
}

/**
 * The whole prompt for one dispatch: the turn's message, plus the continuation
 * instruction when this dispatch is picking up an interrupted turn. Pure, so the
 * unit test owns the wording.
 */
export function promptForRun(input: HarnessStreamInputWire): string {
  const prompt = promptFromUserMessage(input.userMessage);
  if (!input.resume) return prompt;
  // Appended, not prepended: it has to be the last thing the model reads, after
  // the task's own "how to finish" instructions.
  return (
    prompt +
    resumeInstruction(
      input.resume,
      input.workspace.cwd === null ? null : input.workspace.branch,
    )
  );
}

/** Extract the prompt text from Studio's opaque `userMessage` wire object. */
export function promptFromUserMessage(userMessage: unknown): string {
  if (typeof userMessage !== "object" || userMessage === null) return "";
  const parts = (userMessage as { parts?: unknown }).parts;
  if (Array.isArray(parts)) {
    const texts: string[] = [];
    for (const part of parts) {
      if (typeof part !== "object" || part === null) continue;
      const typed = part as { type?: unknown; text?: unknown };
      if (typed.type === "text" && typeof typed.text === "string") {
        texts.push(typed.text);
      }
    }
    if (texts.length > 0) return texts.join("\n");
  }
  const content = (userMessage as { content?: unknown }).content;
  return typeof content === "string" ? content : "";
}

/**
 * Where this thread's Claude Code session id is remembered.
 *
 * Stored, not derived: one file under the same config dir as the transcript the
 * SDK keeps, so the id and the session it names live and die together. Resuming
 * an id the SDK never persisted fails the whole run, so "no file" has to mean
 * "no session", and it does.
 *
 * The pair no longer dies with the pod. The daemon copies both onto the org
 * volume when a run ends and back before the next one starts
 * (`internal/orgfs/sessions.go`), preserving exactly this invariant — it writes
 * the id only after the transcript has landed. So a follow-up on a thread whose
 * pod was reclaimed hours ago still resumes the real conversation; this file
 * just reads what is there.
 */
function sessionFile(threadId: string): string {
  const dir =
    process.env.CLAUDE_CONFIG_DIR ?? `${process.env.HOME ?? "."}/.claude`;
  return `${dir}/deco-sessions/${threadId.replace(/[^A-Za-z0-9_-]/g, "_")}`;
}

/**
 * The pod's user-scope Claude config dir — the same one `sessionFile` writes to,
 * and the one the daemon links `skills` out of onto the org-fs mount.
 */
function claudeConfigDir(): string {
  return process.env.CLAUDE_CONFIG_DIR ?? `${process.env.HOME ?? "."}/.claude`;
}

/**
 * Where a skill the agent authors has to land to outlive the pod: the user-scope
 * skills dir, which the daemon links onto the org's `/app/org/home/skills` (see
 * `ensureSkillsLinkLocked`). Writing there IS an org-fs write, so the skill is
 * shared org-wide; a skill written into the checkout only reaches whoever merges
 * the branch.
 *
 * Absolute, not `~/…`: the Write tool takes a path, not a shell word, so a tilde
 * would create a literal `~` directory next to the checkout and the skill would
 * die with the pod.
 */
function skillsInstruction(): string {
  const dir = `${claudeConfigDir()}/skills`;
  return (
    // READING is deliberately not given a path. Every discovered skill's name and
    // description is already in this prompt, so a path here only invites the model
    // to go `ls` for what it was just handed — which is exactly what it did.
    "Your available skills are already listed for you with their descriptions; " +
    "invoke one with the Skill tool. Never search the filesystem for skills and " +
    "never read a SKILL.md yourself.\n\n" +
    "When you WRITE or edit a reusable skill, put it at " +
    `\`${dir}/<name>/SKILL.md\` (frontmatter \`name\` + \`description\`), using ` +
    "that absolute path — never `~`. That folder syncs to the org, so the skill " +
    "outlives this sandbox and every teammate's run sees it. Do NOT put a skill " +
    "in the checkout's `.claude/skills/`, and do not commit one to the repo, " +
    "unless the task explicitly asks for a skill scoped to that repository."
  );
}

/**
 * Tools that wait on the user. Studio renders them as `user_ask` and
 * `propose_plan`; the answer comes back as the next turn's prompt, because a
 * resumed session cannot take an injected tool result.
 */
const INTERACTIVE_TOOLS = new Set(["AskUserQuestion", "ExitPlanMode"]);
/** Studio research tools a plan may use; they read the web, never the workspace. */
const RESEARCH_TOOLS = new Set([
  "web_search",
  "deep_research",
  "research_result",
]);
const PLAN_MODE_RESEARCH_TOOLS = new Set(
  [...RESEARCH_TOOLS].map(
    (name) => `mcp__${ENVS.STUDIO_MCP_SERVER_NAME}__${name}`,
  ),
);

/**
 * Parks an interactive call for the user and ends the turn, so it ends on the
 * question instead of the model guessing past it. A hook, not `canUseTool`:
 * `bypassPermissions` approves before the callback is ever asked. Exported for
 * the unit test.
 */
export function interactiveToolHook(
  onAwaitUser: (toolCallId: string) => void,
): HookCallbackMatcher {
  const deny = (reason: string) => ({
    hookEventName: "PreToolUse" as const,
    permissionDecision: "deny" as const,
    permissionDecisionReason: reason,
  });
  return {
    matcher: [...INTERACTIVE_TOOLS].join("|"),
    hooks: [
      async (hookInput) => {
        if (hookInput.hook_event_name !== "PreToolUse") return {};
        // A subagent's calls never reach the chat, so nobody would see the question.
        if (hookInput.agent_id) {
          return {
            hookSpecificOutput: deny(
              "Only the main agent can ask the user. Put the open question in your final report.",
            ),
          };
        }
        onAwaitUser(hookInput.tool_use_id);
        return {
          continue: false,
          stopReason: "Waiting for the user.",
          hookSpecificOutput: deny("Waiting for the user."),
        };
      },
    ],
  };
}

const allowAll: CanUseTool = async (_toolName, input) => ({
  behavior: "allow",
  updatedInput: input,
});

function isResearchCall(
  toolName: string,
  input: Record<string, unknown>,
  studioCli: boolean,
): boolean {
  if (PLAN_MODE_RESEARCH_TOOLS.has(toolName)) return true;
  if (!studioCli || toolName !== "Bash" || input.run_in_background === true) {
    return false;
  }
  const call = studioToolCall(input.command);
  return call !== null && RESEARCH_TOOLS.has(call.name);
}

/**
 * Plan mode's only gate on Studio through the CLI. A hook, not `canUseTool`:
 * Claude Code approves some Bash commands in plan mode without ever asking the
 * callback, and a `decocms tools call` it approves can be any Studio tool.
 * Exported for the unit test.
 */
export const planModeStudioCliHook: HookCallbackMatcher = {
  matcher: "Bash",
  hooks: [
    async (hookInput) => {
      if (hookInput.hook_event_name !== "PreToolUse") return {};
      const input = isPlainObject(hookInput.tool_input)
        ? hookInput.tool_input
        : {};
      const command = typeof input.command === "string" ? input.command : "";
      // `de''cocms` and `d\ecocms` still run decocms.
      const unquoted = command.replace(/['"\\]/g, "");
      if (
        !unquoted.includes("decocms") ||
        isResearchCall("Bash", input, true)
      ) {
        return {};
      }
      return {
        hookSpecificOutput: {
          hookEventName: "PreToolUse" as const,
          permissionDecision: "deny" as const,
          permissionDecisionReason:
            "Plan mode: only web_search, deep_research and research_result may be called through decocms. Present the plan with ExitPlanMode.",
        },
      };
    },
  ],
};

/** Plan mode auto-allows read-only tools; anything that asks would change something. */
const planModeGate =
  (studioCli: boolean): CanUseTool =>
  async (toolName, input) =>
    isResearchCall(toolName, input, studioCli)
      ? { behavior: "allow", updatedInput: input }
      : {
          behavior: "deny",
          message:
            "Plan mode: do not make changes. Present the plan with ExitPlanMode.",
        };

/**
 * Hides each pod-unbacked skill from the listing and the Skill tool. The
 * override is keyed by name alone, so a name the org or the checkout defines is
 * left on: theirs is the skill that name resolves to. Exported for the unit test.
 */
export function skillOverrides(
  cwd: string | undefined,
): NonNullable<Settings["skillOverrides"]> {
  const dirs = [
    join(claudeConfigDir(), "skills"),
    ...(cwd ? [join(cwd, ".claude", "skills")] : []),
  ];
  return Object.fromEntries(
    POD_UNBACKED_SKILLS.filter(
      (name) => !dirs.some((dir) => existsSync(join(dir, name))),
    ).map((name) => [name, "off" as const]),
  );
}

type MemorySettings = Pick<
  Settings,
  "autoMemoryEnabled" | "autoMemoryDirectory"
>;

/**
 * Claude Code's own memory for this run, as flag-layer settings: the layer the
 * CLI reads the directory from before the checkout's or the user's settings.
 * `undefined` leaves the CLI default, for a Studio that sends no `memory`.
 *
 * On only with the absolute path the daemon wrote after it found the folder on
 * the org mount. Anything else is off: the CLI answers a path it rejects by
 * falling back to its folder on the sandbox's own disk, shared by every run.
 * Exported for the unit test.
 */
export function memorySettings(
  memory: HarnessStreamInputWire["memory"],
): MemorySettings | undefined {
  if (!memory) return undefined;
  if (!memory.enabled || !isAbsolute(memory.directory)) {
    return { autoMemoryEnabled: false };
  }
  return { autoMemoryEnabled: true, autoMemoryDirectory: memory.directory };
}

/** What a kept session's memory is compared by before another turn reuses it. */
function memoryKey(input: HarnessStreamInputWire): string {
  return JSON.stringify(memorySettings(input.memory) ?? null);
}

/** What the run appends to Claude Code's own system prompt. */
function systemPromptAppend(input: HarnessStreamInputWire): string {
  const maxTurns = maxTurnsFromEnv();
  return [
    input.agent.instructions,
    skillsInstruction(),
    ORG_FS_INSTRUCTION,
    input.studioCli
      ? studioCliInstruction(
          input.studioCli.org,
          input.studioCli.connectionApps === true,
        )
      : input.mcp.url
        ? studioMcpInstruction(`mcp__${ENVS.STUDIO_MCP_SERVER_NAME}__`)
        : undefined,
    maxTurns === undefined ? undefined : turnBudgetInstruction(maxTurns),
  ]
    .filter(Boolean)
    .join("\n\n");
}

/** A Bash `timeout` past this is a command meant to wait. */
const WAIT_TIMEOUT_MS = 60_000;
/** A `sleep` this long or longer is waiting, not pacing. */
const WAIT_SLEEP_S = 5;
const SLEEP_UNIT_S: Record<string, number> = {
  "": 1,
  s: 1,
  m: 60,
  h: 3600,
  d: 86400,
};

/**
 * Whether a Bash call would hold the turn waiting on something else: a
 * sleep, a poll loop with one, a watch, a long timeout. Exported for the test.
 * ponytail: words, not a shell parser; a wait it misses blocks as before.
 */
export function waitsInForeground(input: Record<string, unknown>): boolean {
  if (input.run_in_background === true) return false;
  if (typeof input.timeout === "number" && input.timeout > WAIT_TIMEOUT_MS) {
    return true;
  }
  const command = typeof input.command === "string" ? input.command : "";
  for (const m of command.matchAll(/\bsleep\s+(\d+(?:\.\d+)?)([smhd]?)\b/g)) {
    if (Number(m[1]) * (SLEEP_UNIT_S[m[2] ?? ""] ?? 1) >= WAIT_SLEEP_S) {
      return true;
    }
  }
  return /(^|[\s;&|(])(watch\s|tail\s+-\w*[fF])|\s--watch\b|\bgh\s+run\s+watch\b/.test(
    command,
  );
}

/**
 * Never block the run's turn on a wait: a Bash call that would
 * (`waitsInForeground`) runs in the background. The turn then ends, a message
 * sent meanwhile is answered at once (live messages), and Claude Code starts
 * a turn of this same run when the command settles. Only where live messages
 * reach the run; a subagent's calls are its own.
 */
export const backgroundWaitsHook: HookCallbackMatcher = {
  matcher: "Bash",
  hooks: [
    async (hookInput) => {
      if (hookInput.hook_event_name !== "PreToolUse" || hookInput.agent_id) {
        return {};
      }
      const input = isPlainObject(hookInput.tool_input)
        ? hookInput.tool_input
        : {};
      if (!waitsInForeground(input)) return {};
      return {
        hookSpecificOutput: {
          hookEventName: "PreToolUse" as const,
          permissionDecision: "allow" as const,
          updatedInput: { ...input, run_in_background: true },
          additionalContext:
            "This command waits, so it runs in the background: you are told when it finishes. Meanwhile, say in a line what you are waiting for and end your turn, so a message sent meanwhile is answered at once.",
        },
      };
    },
  ],
};

/** SDK options for one run. Exported for the unit test — it is the whole policy. */
export function buildOptions(args: {
  input: HarnessStreamInputWire;
  sessionId: string;
  resume: boolean;
  onAwaitUser?: (toolCallId: string) => void;
  /** The dir holding this run's CLI session; only read when `input.studioCli` is set. */
  studioCliHome?: string;
}): Options {
  const { input, sessionId, resume, onAwaitUser, studioCliHome } = args;
  const preToolUse = [
    ...(onAwaitUser ? [interactiveToolHook(onAwaitUser)] : []),
    ...(input.mode === "plan" && input.studioCli
      ? [planModeStudioCliHook]
      : []),
    ...(input.liveMessages && input.mode !== "plan"
      ? [backgroundWaitsHook]
      : []),
  ];
  const cwd = input.workspace.cwd ?? undefined;
  const model = process.env[ENVS.MODEL_ENV];
  const maxTurns = maxTurnsFromEnv();
  const executable = process.env[ENVS.EXECUTABLE_ENV];
  const studioCliPlugin = input.studioCli ? studioCliPluginDir() : null;
  const pluginDirs = [
    ...(process.env[ENVS.PLUGIN_DIRS_ENV] ?? "").split(":").filter(Boolean),
    ...(studioCliPlugin ? [studioCliPlugin] : []),
  ];
  const mcpServers = mcpServersFor(input);
  const memory = memorySettings(input.memory);
  return {
    ...(cwd ? { cwd } : {}),
    settings: { skillOverrides: skillOverrides(cwd), ...memory },
    ...(executable ? { pathToClaudeCodeExecutable: executable } : {}),
    env: {
      ...(input.studioCli && studioCliHome
        ? studioCliEnv(process.env, studioCliHome)
        : process.env),
      // `session_state_changed`: how a run knows the CLI has no turn left to
      // start (`awaitingIdle`).
      CLAUDE_CODE_EMIT_SESSION_STATE_EVENTS: "1",
    },
    // The pod is the isolation boundary and no approval UI exists upstream.
    permissionMode: input.mode === "plan" ? "plan" : "bypassPermissions",
    // Also what offers AskUserQuestion: without a callback the CLI has nobody to
    // ask, so it drops the tool. Under bypassPermissions it is never called.
    canUseTool:
      input.mode === "plan" ? planModeGate(Boolean(input.studioCli)) : allowAll,
    ...(preToolUse.length ? { hooks: { PreToolUse: preToolUse } } : {}),
    // Keep Claude Code's own prompt (it is what makes the built-in tools work)
    // and append the Studio agent's instructions rather than replacing it.
    systemPrompt: {
      type: "preset",
      preset: "claude_code",
      append: systemPromptAppend(input),
    },
    // Two sources, both wired by the daemon. The org's writable skills are
    // `~/.claude/skills`, symlinked onto the org-fs mount and discovered from
    // the `user` setting source. The read-only shared sets are prefetched to pod
    // disk and loaded as local plugins — out of the checkout, so nothing about
    // them is the repo's business.
    skills: "all",
    ...(pluginDirs.length
      ? {
          plugins: pluginDirs.map((path) => ({ type: "local" as const, path })),
        }
      : {}),
    ...(model ? { model } : {}),
    ...(maxTurns === undefined ? {} : { maxTurns }),
    effort: effortFromEnv(),
    // Token-level streaming. Without this the SDK yields only COMPLETE
    // assistant messages, so a paragraph reaches the UI as one 5KB frame after
    // the model finished writing it — the run reads as frozen while it is in
    // fact mid-sentence. `to-ui-chunks.ts` folds the resulting `stream_event`
    // deltas into the same chunk vocabulary, and `push` coalesces them, so
    // nothing downstream sees a per-token frame.
    includePartialMessages: true,
    // Per-dispatch tool subtraction (a reviewer run is read-only; the Super
    // Agent's is not). `disallowedTools` is enforced by the harness itself, so
    // it holds under `bypassPermissions`.
    disallowedTools: [
      ...new Set([
        ...DEFERRED_RESULT_TOOLS,
        ...AGENT_TEAM_TOOLS,
        ...POD_UNBACKED_TOOLS,
        ...(input.agent.disallowedTools ?? []),
      ]),
    ],
    // Resume keeps the thread's history in the SDK's own transcript instead of
    // replaying it as prompt text. `sessionId` seeds a new one at the same id
    // so the next turn can resume it.
    ...(resume ? { resume: sessionId } : { sessionId }),
    ...(Object.keys(mcpServers).length ? { mcpServers } : {}),
    // The CLI echoes a live message back at the point the model read it,
    // which is where the run shows it (see live-messages.ts).
    ...(input.liveMessages
      ? { extraArgs: { "replay-user-messages": null } }
      : {}),
  };
}

/**
 * Every MCP server this run mounts: Studio's own surface under a fixed name,
 * plus one per org connection Studio sent in `orgMcps` (each already named and
 * deduped there). The Studio entry wins a name clash — an org connection called
 * `studio` must not displace the surface the run reports its work through.
 *
 * No server is `alwaysLoad`: that flag sends EVERY tool's schema on every
 * request, and Studio's chat surface is the whole catalog (~220 tools, ~95k
 * tokens). Tools are DEFERRED behind Claude Code's tool search instead — the
 * model sees their names and loads a schema when it needs one. The few tools a
 * run reports its work through (the board) are marked always-loaded per tool,
 * by Studio, with `_meta["anthropic/alwaysLoad"]` (see `thread-mcp.ts`), so
 * they are in the turn-1 prompt rather than behind a search the model may
 * never run.
 *
 * Deferral is Claude Code's own behavior, not something requested here, and it
 * only applies when tool search is on — which the CLI turns OFF by default on a
 * non-first-party `ANTHROPIC_BASE_URL` (our OpenRouter path). Studio therefore
 * sets `ENABLE_TOOL_SEARCH` on every run's environment; without it a big org's
 * schemas are all in the turn-1 prompt and the run dies on `Prompt is too long`
 * before its first tool call. See `claude-code-env.ts`.
 *
 * Exported for the unit test, which owns the merge.
 */
export function mcpServersFor(
  input: HarnessStreamInputWire,
): NonNullable<Options["mcpServers"]> {
  const servers: NonNullable<Options["mcpServers"]> = {};
  for (const server of input.orgMcps ?? []) {
    if (server.name === ENVS.STUDIO_MCP_SERVER_NAME) continue;
    servers[server.name] = {
      type: "http" as const,
      url: server.url,
      headers: server.headers,
    };
  }
  // Decopilot's in-process runs carry the empty sentinel; a server pointing at
  // an empty URL fails the SDK's startup connect. A `studioCli` run reaches
  // Studio through the CLI instead.
  if (input.mcp.url && !input.studioCli) {
    servers[ENVS.STUDIO_MCP_SERVER_NAME] = {
      type: "http" as const,
      url: input.mcp.url,
      headers: input.mcp.headers,
    };
  }
  return servers;
}

/**
 * Studio's MCP servers this session will never get tools from, as
 * `name=status` — or `null` when the session can act on Studio.
 *
 * Keys off the server STATUS, not the tool count: an http MCP server connects
 * asynchronously, so `pending` with zero `mcp__` tools at init is the normal
 * case, not a misconfiguration. Exported for the unit test.
 */
export function brokenStudioMcp(
  servers: { name: string; status: string }[],
  mcpUrl: string,
): string | null {
  if (!mcpUrl) return null;
  const broken = servers.filter(
    (server) =>
      // STUDIO's server only. The org's connections ride along on the same
      // session (`orgMcps`) and any of them can be down, unauthorized, or just
      // gone — that is a missing toolset, not a reason to refuse the run and
      // burn the whole retry budget on it.
      server.name === ENVS.STUDIO_MCP_SERVER_NAME &&
      ["failed", "needs-auth", "disabled"].includes(server.status),
  );
  if (broken.length === 0) return null;
  return broken.map((server) => `${server.name}=${server.status}`).join(" ");
}

/** The preflight for this run: a `studioCli` run mounts no Studio MCP to wait for. */
export function studioMcpPreflight(
  input: HarnessStreamInputWire,
  servers: { name: string; status: string }[],
): string | null {
  return input.studioCli ? null : brokenStudioMcp(servers, input.mcp.url);
}

/**
 * Attempts at reaching Studio's MCP before a run gives up, and the base of the
 * backoff between them (2s, 4s, 8s, 16s, 32s, 64s, 128s — ~4 minutes in all).
 *
 * What this waits out is Studio being momentarily unreachable: a rolling
 * restart, a saturated pod, a moment with no free DB connection. That is over
 * in seconds and has nothing to do with the task, so surfacing it as a failed
 * run — which is what used to happen — put an infrastructure hiccup in front of
 * the user. A retry costs one SDK session start; the session has produced
 * nothing at that point (the preflight reads `system/init`, the first message
 * of all), so restarting it loses nothing.
 *
 * Four minutes rather than the original thirty seconds: a rolling deploy of the
 * Studio API is minutes, not seconds, and a run dispatched into one used to burn
 * its whole retry budget inside a single unavailable window and fail. The pod is
 * already provisioned and idle either way — waiting costs its TTL, not a user's
 * task. The ceiling still exists on purpose: past it, refusing beats running an
 * agent that cannot see the org's tools (see the `fail` below).
 */
const MCP_ATTEMPTS = 8;
const MCP_BACKOFF_BASE_MS = 2_000;

/**
 * Retries allowed against a rejecting upstream model provider, and the base of
 * the equal-jittered backoff between them (0.5-1s, 1-2s, 2-4s).
 *
 * OpenRouter fronts one Claude model with several upstreams (Anthropic, Bedrock,
 * Vertex, Azure) and picks one per request, so a request it relays as
 * `400 Provider returned error` is a property of the upstream it happened to
 * pick, not of the request: on production threads the SAME prompt in the SAME
 * pod failed and then completed 87 seconds later, untouched. The SDK will not
 * retry it for us — a 400 is a permanent client error by every Anthropic SDK's
 * rules, which is the right default and the wrong one here.
 *
 * Three retries because one is only worth anything if it lands on a different
 * upstream, which it does immediately; waiting longer buys nothing.
 * The jitter is not decoration — these failures arrive in bursts (14 threads in
 * one hour on one org), so an unjittered backoff would retry them in lockstep.
 */
const PROVIDER_RETRIES = 3;
const PROVIDER_BACKOFF_BASE_MS = 1_000;

/**
 * Whether an SDK throw is the upstream provider failing rather than the request
 * being wrong.
 *
 * The wording alone no longer decides it. OpenRouter used to relay the
 * upstream's own message (`messages.0: text content blocks must be non-empty`),
 * which is what the status-blind match here was built on; it now flattens EVERY
 * upstream rejection — a malformed request included — to the same
 * `Provider returned error`, and moves the real reason into a `metadata` object
 * the `claude` CLI drops before this ever sees it. Verified against all ten
 * upstreams of `anthropic/claude-opus-5`: an empty text block and a 5th
 * `cache_control` breakpoint both come back as `400 Provider returned error`
 * from every one of them.
 *
 * So the status is the only signal left, and it is enough. OpenRouter fails
 * over across upstreams on its own before answering (the relayed body carries
 * the ones it already tried as `previous_errors`), so a 4xx that survived that
 * is a request every upstream refused — retrying it burns the budget and the
 * backoff to arrive at the identical 400. A 5xx or a 429 is the upstream, not
 * the request, and is exactly what the retry exists for.
 *
 * Exported for the unit test — pure.
 */
export function isTransientProviderRejection(message: string): boolean {
  if (!/provider returned error/i.test(message)) return false;
  const status = Number(/\bAPI Error: (\d{3})\b/.exec(message)?.[1]);
  // An unparseable status keeps the old benefit of the doubt: one wasted retry
  // beats refusing a run over a message shape the CLI changed.
  if (!Number.isInteger(status)) return true;
  // 408/429 are the 4xx that mean "ask again", not "you asked wrong".
  if (status === 408 || status === 429) return true;
  return status >= 500 && status < 600;
}

/**
 * The error to end a run with when the CLI starts retrying a 401 on a member's
 * linked plan, or null.
 *
 * The CLI retries a refused token with backoff for about three minutes before
 * it gives up, and a linked plan's token never recovers within a run: it
 * expired or was revoked. Studio reads this error's `401` and
 * `authentication_error`, stops using the plan and tells the member to re-link
 * it, so ending at the first retry turns three silent minutes into an
 * immediate answer. Limited to linked plans (a Claude OAuth token, or a GitHub
 * token on Copilot's endpoint), where nothing else would fix it mid-run.
 *
 * Exported for the unit test. Pure.
 */
export function linkedPlanAuthRetryError(
  message: SDKMessage,
  env: Record<string, string | undefined>,
): string | null {
  const retry = message as {
    type: string;
    subtype?: unknown;
    error_status?: unknown;
    error?: unknown;
  };
  if (retry.type !== "system" || retry.subtype !== "api_retry") return null;
  if (retry.error_status !== 401 && retry.error !== "authentication_failed") {
    return null;
  }
  const copilot = /(^|\.)githubcopilot\.com$/.test(
    hostOf(env.ANTHROPIC_BASE_URL) ?? "",
  );
  if (!env.CLAUDE_CODE_OAUTH_TOKEN && !copilot) return null;
  return (
    `Failed to authenticate. API Error: 401 authentication_error: the ` +
    `linked plan's token was refused (${copilot ? "GitHub Copilot" : "Claude"}); ` +
    `stopped at the CLI's first retry`
  );
}

function hostOf(url: string | undefined): string | null {
  if (!url) return null;
  try {
    return new URL(url).hostname;
  } catch {
    return null;
  }
}

/**
 * Equal-jitter exponential backoff for {@link PROVIDER_RETRIES}.
 *
 * Hand-rolled rather than `exponentialBackoffWithJitter` from
 * `@decocms/shared/std`, which every other retry in the repo uses: this package
 * is installed into the sandbox image from a tarball and so can only depend on
 * published packages, which a private workspace module is not. Same reason
 * `Bun.sleep` stands in for `sleep` here and on the MCP path above.
 */
function providerBackoffMs(attempt: number): number {
  const exponential = PROVIDER_BACKOFF_BASE_MS * 2 ** (attempt - 1);
  return Math.round(exponential * (0.5 + Math.random() / 2));
}

/**
 * A live-only progress chunk telling the UI what this pause is.
 *
 * The shape is the `data-run-status` contract owned by
 * `apps/api/src/api/routes/decopilot/run-status-stage.ts`, restated here rather
 * than imported: this package is installed into the sandbox image from a tarball
 * (`packages/sandbox/image/Dockerfile`) and can only depend on published
 * packages, so the process boundary is the wall. Studio drops these from the
 * durable projection (`isTransientControlChunk`), so a retry the user watched
 * happen leaves nothing behind in the thread.
 */
function retryingProviderChunk(): Record<string, unknown> {
  return {
    type: "data-run-status",
    id: "run-status",
    data: { stage: "retrying-provider" },
  };
}

/**
 * Drops a `text-end` / `reasoning-end` whose part the consumer does not have
 * open, and mirrors the AI SDK reducer's own part lifecycle to decide that.
 *
 * The reducer throws on an orphan end — `Received reasoning-end for missing
 * reasoning part with ID "stream-2"` — and that throw kills the stream
 * mid-run. Observed live: an agent that had cloned its repo and was still
 * working in its pod had its Studio-side run torn down after two tool calls,
 * while the pod kept going for minutes, oblivious.
 *
 * Two things upstream can separate an end from its start, and neither is a
 * bug this can be fixed at:
 *
 *  - **A restart drops the start.** `pending` buffers everything until the
 *    turn's message id is known, and an abandoned attempt clears it wholesale
 *    (`pending.length = 0`) along with the coalescer — but `UiChunkTranslator`
 *    keeps its `openStreamBlocks`, so the next `message_start` closes a block
 *    whose start went in the bin.
 *  - **A `finish-step` lands between them.** The reducer CLEARS its open parts
 *    on that boundary, so every end after it is an orphan by definition. The
 *    step-boundary call sites close open blocks first for exactly this reason;
 *    this is the backstop for the next call site that forgets.
 *
 * Rather than chase each path, this sits at the one place every chunk reaches
 * the consumer and enforces the reducer's rule directly: a start opens an id,
 * an end closes it, and `finish-step` clears them all. An end with no open id
 * is dropped — the part it referred to is already closed or was never opened,
 * so dropping it costs nothing and keeps the run alive.
 */
export function createOrphanEndGuard(): (chunks: unknown[]) => unknown[] {
  const open = new Set<string>();
  return (chunks) =>
    chunks.filter((chunk) => {
      if (typeof chunk !== "object" || chunk === null) return true;
      const { type, id } = chunk as { type?: unknown; id?: unknown };
      if (type === "finish-step") {
        open.clear();
        return true;
      }
      if (typeof type !== "string" || typeof id !== "string") return true;
      // Keyed on KIND and id, like the coalescer's merge check: ids are minted
      // distinctly today, so a `reasoning-end` landing on a `text` part's id
      // means something upstream is confused, and closing that part on its
      // behalf would corrupt it rather than just misorder it.
      if (type === "text-start" || type === "reasoning-start") {
        open.add(`${type.slice(0, -"-start".length)}:${id}`);
        return true;
      }
      // `delete` returns whether it was open — exactly the keep/drop answer.
      if (type === "text-end" || type === "reasoning-end") {
        return open.delete(`${type.slice(0, -"-end".length)}:${id}`);
      }
      return true;
    });
}

/**
 * Coalesces adjacent text/reasoning deltas so token-level streaming does not
 * become token-level *framing*.
 *
 * `includePartialMessages` makes the SDK yield one message per token, and the
 * caller turns every emission into one dispatch frame — forwarding them 1:1
 * would push tens of thousands of ~60-byte frames per run through the daemon,
 * JetStream and every open SSE connection. Deltas on the same block concatenate
 * losslessly, so they are held until they are worth a frame.
 *
 * Ordering is preserved exactly: a non-delta chunk flushes whatever is held
 * before it goes out, so `text-end` can never overtake its own text.
 *
 * A block's first delta is never held: it is the time to first token.
 *
 * ponytail: size-based, no timer. ~200 chars is well under a second at model
 * output rates, and a timer would need a flush race at every turn exit for no
 * visible gain. If a slow model ever feels chunky, add the timer here.
 */
export function createDeltaCoalescer(flushChars = 200): {
  push(chunks: unknown[]): unknown[];
  drain(): unknown[];
  discard(): void;
} {
  let held: { type: string; id: string; delta: string } | null = null;
  const startedBlocks = new Set<string>();

  const asDelta = (
    chunk: unknown,
  ): { type: string; id: string; delta: string } | null => {
    if (typeof chunk !== "object" || chunk === null) return null;
    const record = chunk as Record<string, unknown>;
    if (record.type !== "text-delta" && record.type !== "reasoning-delta") {
      return null;
    }
    if (typeof record.id !== "string" || typeof record.delta !== "string") {
      return null;
    }
    return { type: record.type, id: record.id, delta: record.delta };
  };

  return {
    push(chunks) {
      const out: unknown[] = [];
      for (const chunk of chunks) {
        const delta = asDelta(chunk);
        if (!delta) {
          if (held) out.push(held);
          held = null;
          out.push(chunk);
          continue;
        }
        // Both type AND id: ids are minted distinctly today, but merging a
        // reasoning delta into a text part on an id collision would corrupt
        // the part rather than just misorder it.
        const block = `${delta.type}:${delta.id}`;
        if (!startedBlocks.has(block)) {
          startedBlocks.add(block);
          if (held) out.push(held);
          held = null;
          out.push(chunk);
          continue;
        }
        if (held && held.type === delta.type && held.id === delta.id) {
          held.delta += delta.delta;
        } else {
          if (held) out.push(held);
          held = delta;
        }
        if (held.delta.length >= flushChars) {
          out.push(held);
          held = null;
        }
      }
      return out;
    },
    drain() {
      if (!held) return [];
      const chunk = held;
      held = null;
      return [chunk];
    },
    discard() {
      held = null;
    },
  };
}

/**
 * Run one turn, emitting its chunks as the SDK produces them. An SDK throw
 * becomes a final `error` frame after whatever the turn had already emitted, so
 * a crash mid-turn still shows the work instead of an empty message.
 */
export async function runClaudeCode(
  input: HarnessStreamInputWire,
  emitFrame: EmitFrame,
  turnStartedAt = 0,
  inbox?: LiveMessageInbox,
  readImages: (
    userMessage: unknown,
  ) => ImageBlock[] = imageBlocksFromUserMessage,
): Promise<void> {
  // Messages sent while this turn runs. Only with streaming input: a string
  // prompt has nowhere to put them.
  const liveMessages =
    input.liveMessages && inbox ? new LiveMessageTurn() : null;
  if (liveMessages && inbox) {
    inbox.open((message) => liveMessages.accept(message));
  }
  try {
    await runTurn(input, emitFrame, turnStartedAt, liveMessages, readImages);
  } finally {
    inbox?.close();
    const unread = liveMessages?.close() ?? [];
    if (unread.length > 0) {
      console.error(
        `[claude-code] turn ended with ${unread.length} live message(s) the model never read`,
      );
    }
  }
}

/**
 * A turn ended and the run goes on (a live message to read, a background
 * task to wait for): what the turn wrote is its answer, said now
 * (`createTurnAnswerTap`). Transient: never a part of the message.
 */
const TURN_END = { type: "data-turn-end", data: {}, transient: true };

/** How long a run waits for the CLI to start the turn of a message it was sent. */
const QUEUED_TURN_WAIT_MS = 120_000;

/** How long a run with background tasks waits on a silent CLI before ending. */
const BACKGROUND_TASK_WAIT_MS = 30 * 60_000;

/** `iterator.next()`, or null when nothing arrives within `ms`. */
async function nextWithin<T>(
  iterator: AsyncIterator<T>,
  ms: number,
): Promise<IteratorResult<T> | null> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<null>((resolve) => {
    timer = setTimeout(() => resolve(null), ms);
  });
  try {
    return await Promise.race([iterator.next(), timeout]);
  } finally {
    clearTimeout(timer);
  }
}

async function runTurn(
  input: HarnessStreamInputWire,
  emitFrame: EmitFrame,
  turnStartedAt: number,
  liveMessages: LiveMessageTurn | null,
  readImages: (userMessage: unknown) => ImageBlock[],
): Promise<void> {
  // ms since the turn reached this process (its start, unless persistent),
  // sent on the first frame to split Studio's TTFT.
  const sinceTurn = () => Math.round(performance.now() - turnStartedAt);
  const timings: Record<string, number> = { input: sinceTurn() };
  // The daemon's workspace prep before it exec'd this process.
  try {
    const prep = JSON.parse(process.env.HARNESS_BEFORE_RUN_MS ?? "{}");
    for (const [step, ms] of Object.entries(prep)) {
      if (typeof ms === "number") timings[`daemon-${step}`] = ms;
    }
  } catch {}
  const mark = (name: string) => {
    timings[name] ??= sinceTurn();
  };
  let timed = false;
  const emit: EmitFrame = (frame) => {
    if (timed) return emitFrame(frame);
    timed = true;
    mark("emit");
    console.error(`[claude-code] timings ${JSON.stringify(timings)}`);
    emitFrame({ ...frame, timings });
  };
  const file = sessionFile(input.threadId);
  const stored = (
    await Bun.file(file)
      .text()
      .catch(() => "")
  ).trim();
  // Mutable: a crashed/duplicate prior run can leave this thread's Claude Code
  // session locked, and the SDK then refuses to resume OR recreate it ("Session
  // ID … is already in use"). The attempt loop below forks a fresh id once on
  // that error, so both must be reassignable.
  let sessionId = stored || crypto.randomUUID();
  let resumeSession = stored.length > 0;

  const translator = new UiChunkTranslator({
    studioCli: Boolean(input.studioCli),
    connectionApps: input.studioCli?.connectionApps === true,
  });
  let messageId: string | undefined;
  // Chunks translated before the turn's message id is known. Every chunk has to
  // land after `turnStartChunks`, and that needs the id — so anything the SDK
  // produces before the first assistant message waits here, never longer.
  const pending: unknown[] = [];
  let started = false;
  // The turn was opened by `message_start`; its first `assistant` is not a new step.
  let openedOnStream = false;
  const guard = createOrphanEndGuard();
  const startTurn = (id: string) => {
    if (started) return;
    started = true;
    emit({ chunks: guard([...turnStartChunks(id), ...pending.splice(0)]) });
  };
  /**
   * Whether a failed attempt can be restarted without duplicating work.
   *
   * `started` flips on the turn's first assistant message, and a tool call is
   * part of one — so an un-started turn has run no tool and side-effected
   * nothing, and restarting it loses only the request that failed. Past that
   * point a restart would re-run work and splice two generations into one
   * message, which is a worse failure than the one it recovers from.
   */
  const canRestartCleanly = () => !started;
  const coalescer = createDeltaCoalescer();
  const send = (chunks: unknown[]) => {
    if (chunks.length === 0) return;
    // Buffered chunks are guarded when `startTurn` flushes them, not here: an
    // end whose start is still sitting in `pending` is not an orphan, and
    // `pending` is dropped WHOLESALE on a restart, so what survives is only
    // decidable at the emit that actually sends it.
    if (started) {
      const guarded = guard(chunks);
      if (guarded.length > 0) emit({ chunks: guarded });
    } else pending.push(...chunks);
  };
  const push = (chunks: unknown[]) => {
    if (chunks.length === 0) return;
    send(coalescer.push(chunks));
  };
  /** Emit whatever the coalescer is still holding. Every turn exit owes this. */
  const drain = () => send(coalescer.drain());
  /**
   * The CLI may still start a turn on its own when this one ends (a live
   * message it never read, a background task to report): a kept session would
   * hand that output to the next Studio turn.
   */
  let sessionHasQueuedWork = false;
  // The first `init` of the run: a retry or an image resend starts another session with the same options.
  let runInit: InitFacts | null = null;
  let toolState: ToolState | null = null;
  let studioCliHome: string | undefined;
  // Off once the provider refused this turn's image blocks: it is then resent as text only.
  let sendImages = true;
  // The uuid of the turn the current attempt sent with image blocks, if it did.
  let imageTurnUuid: string | null = null;
  /** This turn's message, and whether this attempt sends it with image blocks. */
  const turnForAttempt = (): SDKUserMessage => {
    const turn = userTurn(input, sendImages ? readImages : noImages);
    imageTurnUuid =
      typeof turn.message.content === "string" ? null : (turn.uuid ?? null);
    return turn;
  };

  try {
    if (input.studioCli) {
      studioCliHome = await processStudioCliHome();
      await writeStudioCliSession(studioCliHome, input);
    }
    // A kept CLI holds the memory folder it started with, so never another one's.
    if (live && live.memory !== memoryKey(input)) {
      const stale = live;
      live = null;
      await endSession(stale.stream);
    }
    if (live && (await reuseLiveSession(live))) return;
    let forkedForSession = false;
    let restartedWithoutResume = false;
    let providerRetries = 0;
    for (let attempt = 1; ; attempt++) {
      let broken: string | null;
      try {
        broken = await attemptTurn();
      } catch (err) {
        if (err instanceof ImageTurnRejected) {
          await dropRejectedImages(err);
          attempt = 0;
          continue;
        }
        const msg = err instanceof Error ? err.message : String(err);
        // The SDK refuses a session id that is already in use — a prior run for
        // this thread crashed or double-dispatched and left it locked, so every
        // resume/recreate fails on the same id. Fork a FRESH session once and
        // restart the attempt loop; losing that transcript beats failing every
        // retry forever. Only once — a second "in use" is a real problem.
        // The stored id names a transcript this pod's SDK cannot resolve, so
        // the resume fails the WHOLE run — strictly worse than the fresh start
        // the session was meant to improve on. Causes vary (a transcript copied
        // under a different cwd slug, a truncated file, an SDK that changed
        // where it files them) and none are worth distinguishing: drop the
        // resume and run the turn. Once — a second one is not the session.
        if (
          !restartedWithoutResume &&
          resumeSession &&
          /no conversation found|session .* not found/i.test(msg)
        ) {
          restartedWithoutResume = true;
          console.error(
            `[claude-code] session ${sessionId} does not resolve here — ` +
              `starting a fresh session for this turn`,
          );
          sessionId = crypto.randomUUID();
          resumeSession = false;
          attempt = 0;
          continue;
        }
        if (
          canRestartCleanly() &&
          providerRetries < PROVIDER_RETRIES &&
          isTransientProviderRejection(msg)
        ) {
          providerRetries++;
          const waitMs = providerBackoffMs(providerRetries);
          console.error(
            `[claude-code] provider rejected the request (${msg}) — retrying ` +
              `in ${waitMs}ms (attempt ${providerRetries}/${PROVIDER_RETRIES})`,
          );
          // Straight to `emit`: `push` buffers until the turn starts.
          emit({ chunks: [retryingProviderChunk()] });
          // What the dead attempt buffered is not part of the next one.
          pending.length = 0;
          // Nor is a delta it left half-coalesced — discard it, don't drain it.
          coalescer.discard();
          await Bun.sleep(waitMs);
          if (!resumeSession) sessionId = crypto.randomUUID();
          attempt = 0;
          continue;
        }
        if (!forkedForSession && /is already in use/i.test(msg)) {
          forkedForSession = true;
          console.error(
            `[claude-code] session ${sessionId} in use — forking a fresh ` +
              `session and retrying`,
          );
          sessionId = crypto.randomUUID();
          resumeSession = false;
          attempt = 0;
          continue;
        }
        throw err;
      }
      if (!broken) return;
      if (attempt >= MCP_ATTEMPTS) {
        fail(
          `studio MCP is unusable (${input.mcp.url}): ${broken}. The harness ` +
            `cannot act on Studio; refusing to run rather than return a result ` +
            `that changed nothing.`,
        );
        return;
      }
      // A fresh id per retry, whenever there is no transcript to resume. The
      // previous attempt's CLI may still be releasing its hold on the old one,
      // and nothing is lost: a preflight that never reached the model persisted
      // no session. A RESUMING attempt keeps its id — the transcript is the
      // point — and falls back on the fork above if the hold outlives it.
      if (!resumeSession) sessionId = crypto.randomUUID();
      const waitMs = MCP_BACKOFF_BASE_MS * 2 ** (attempt - 1);
      console.error(
        `[claude-code] mcp unusable (${broken}) — retrying in ${waitMs}ms ` +
          `(attempt ${attempt}/${MCP_ATTEMPTS})`,
      );
      await Bun.sleep(waitMs);
    }
  } catch (err) {
    fail(err instanceof Error ? err.message : String(err));
  }

  /**
   * Stop an attempt's SDK session, so the next attempt can have one.
   *
   * The session id is held by the `claude` child process, not by this one, and
   * the CLI refuses a session that another process still holds. Both calls are
   * best-effort — a session that is already gone is exactly the state we want.
   */
  async function endSession(stream: ReturnType<typeof query>): Promise<void> {
    try {
      await stream.interrupt();
    } catch {
      // Only valid mid-turn on a streaming input; not an error worth reporting.
    }
    try {
      await stream.return(undefined);
    } catch {
      // Ditto: the generator may already be done.
    }
  }

  /**
   * Stop sending this turn's images and move the run to a session the refused
   * request is not in: a copy cut before the turn, or a fresh one when the turn
   * was the session's first. The session file moves now, not when a turn next
   * completes, so a crash in between cannot resume the session that keeps failing.
   */
  async function dropRejectedImages(err: ImageTurnRejected): Promise<void> {
    const clean = await sessionBeforeTurn(sessionId, err.turnUuid);
    console.error(
      `[claude-code] provider ${providerHost()} refused a turn with image ` +
        `blocks (${err.rejection}) — resending it without them on a ` +
        `${clean ? "copy of the session cut before it" : "fresh session"}`,
    );
    sendImages = false;
    sessionId = clean ?? crypto.randomUUID();
    resumeSession = clean !== null;
    await Bun.write(file, clean ?? "");
    // What the refused attempt buffered is not part of the next one.
    pending.length = 0;
    coalescer.discard();
  }

  /**
   * Run this turn on the session kept from the last one. False means it failed
   * before doing anything, and a fresh session (resuming the saved transcript)
   * should run it instead.
   */
  async function reuseLiveSession(session: LiveSession): Promise<boolean> {
    live = null;
    mark("reused");
    session.gate.awaitUser = (toolCallId) => translator.awaitUser(toolCallId);
    const turn = turnForAttempt();
    session.send(turn);
    liveMessages?.attach(session.send);
    try {
      await consumeStream(session.stream, session.messages, turn.uuid);
      if (sessionHasQueuedWork) await endSession(session.stream);
      else live = session;
      return true;
    } catch (err) {
      await endSession(session.stream);
      if (err instanceof ImageTurnRejected) {
        await dropRejectedImages(err);
        return false;
      }
      if (!canRestartCleanly()) throw err;
      console.error(
        `[claude-code] kept session failed (${err instanceof Error ? err.message : String(err)}) — starting a fresh one`,
      );
      return false;
    }
  }

  /**
   * One SDK session. Returns the broken-MCP description when the preflight
   * found Studio unreachable — the one outcome worth starting over for — and
   * `null` once the turn has been reported, however it ended.
   */
  async function attemptTurn(): Promise<string | null> {
    mark("query");
    const memory = memorySettings(input.memory);
    console.error(
      `[claude-code] memory: ${memory ? (memory.autoMemoryEnabled ? "on" : "off") : "default"}`,
    );
    const turn = turnForAttempt();
    // A string prompt cannot carry image blocks.
    const channel =
      persistent() || liveMessages || typeof turn.message.content !== "string"
        ? inputChannel()
        : null;
    const gate = {
      awaitUser: (toolCallId: string) => translator.awaitUser(toolCallId),
    };
    const stream = query({
      prompt: channel ? channel.iterable : promptForRun(input),
      options: buildOptions({
        input,
        sessionId,
        resume: resumeSession,
        onAwaitUser: (toolCallId) => gate.awaitUser(toolCallId),
        studioCliHome,
      }),
    });
    channel?.send(turn);
    if (channel) liveMessages?.attach(channel.send);
    const messages = stream[Symbol.asyncIterator]();

    try {
      const broken = await consumeStream(
        stream,
        messages,
        channel ? turn.uuid : undefined,
      );
      if (persistent() && channel && broken === null) {
        if (sessionHasQueuedWork) await endSession(stream);
        else {
          live = {
            stream,
            messages,
            send: channel.send,
            gate,
            memory: memoryKey(input),
          };
        }
      }
      return broken;
    } catch (err) {
      // Any throw here otherwise leaves the session locked for the next attempt.
      await endSession(stream);
      throw err;
    }
  }

  async function consumeStream(
    stream: ReturnType<typeof query>,
    messages: AsyncIterator<SDKMessage>,
    /** The uuid this run's message was sent with; none for a string prompt. */
    turnUuid: string | undefined,
  ): Promise<string | null> {
    const startedAt = Date.now();
    // The CLI took this run's message: every result from here on is the run's.
    let ownTurnSeen = false;
    // Set once another turn's result came first, until this run's turn starts.
    let awaitingOwnTurn = false;
    // Set once a CLI turn ended with a live message still unread: the CLI runs
    // that message as its next turn, which belongs to this run too.
    let awaitingQueuedTurn = false;
    // Each background task that settles starts a CLI turn of this same run.
    let awaitingBackground = false;
    // Set once a CLI turn ended after its last background task settled: the CLI
    // starts one more turn when the model has not read that, or goes idle.
    let awaitingIdle = false;
    // Whether this CLI says when it goes idle; one that does not is not waited on.
    let reportsIdle = false;
    const background = new BackgroundTasks();
    let result: SdkResultMessage | null = null;
    // How the provider refused this image turn's first request, until something else starts the turn.
    let rejection: string | null = null;
    // Not `for await`: leaving that loop at the turn's result would close a
    // session that is kept for the next turn.
    for (;;) {
      const waitMs: number | null =
        awaitingOwnTurn || awaitingQueuedTurn || awaitingIdle
          ? QUEUED_TURN_WAIT_MS
          : awaitingBackground
            ? BACKGROUND_TASK_WAIT_MS
            : null;
      const next: IteratorResult<SDKMessage> | null =
        waitMs === null
          ? await messages.next()
          : await nextWithin(messages, waitMs);
      if (next === null) {
        // The CLI never started the turn the unread message should have. End
        // the run on what it has (a failure when that is nothing) rather than
        // hold the thread forever.
        console.error(
          `[claude-code] no turn followed in ${waitMs}ms (own message: ` +
            `${awaitingOwnTurn}, live message: ` +
            `${awaitingQueuedTurn}, idle: ${awaitingIdle}, ` +
            `background tasks: ${background.size})`,
        );
        sessionHasQueuedWork = true;
        await endSession(stream);
        return finishTurn(result);
      }
      if (next.done) break;
      const message: SDKMessage = next.value;
      background.observe(message);
      if (
        message.type === "system" &&
        message.subtype === "session_state_changed"
      ) {
        reportsIdle = true;
        if (!awaitingIdle || message.state !== "idle") continue;
        if (!liveMessages?.hasUnread()) return finishTurn(result);
        // Sent between the turn's result and this: the CLI runs it next.
        awaitingIdle = false;
        awaitingQueuedTurn = true;
        push([TURN_END]);
        continue;
      }
      if (
        awaitingIdle &&
        (message.type === "stream_event" || message.type === "assistant") &&
        message.parent_tool_use_id === null
      ) {
        // The first output of the CLI turn that reads the settled task.
        awaitingIdle = false;
        push([TURN_END]);
      }
      if (
        turnUuid &&
        "user_message_uuids" in message &&
        message.user_message_uuids?.includes(turnUuid)
      ) {
        ownTurnSeen = true;
      }
      if (
        ownTurnSeen ||
        ((message.type === "stream_event" || message.type === "assistant") &&
          message.parent_tool_use_id === null)
      ) {
        awaitingOwnTurn = false;
      }
      if (
        liveMessages &&
        message.type === "user" &&
        "isReplay" in message &&
        message.isReplay
      ) {
        // The CLI's echo of a message it took from the input. Ours mark where
        // the model read a live message; the rest are the prompt echoed back.
        const id = liveMessages.markRead(message.uuid);
        if (id) push([liveMessageChunk(id)]);
        continue;
      }
      if (
        awaitingQueuedTurn &&
        (message.type === "stream_event" || message.type === "assistant") &&
        message.parent_tool_use_id === null
      ) {
        // The first output of the CLI turn the unread messages started.
        awaitingQueuedTurn = false;
        for (const id of liveMessages?.readAll() ?? []) {
          push([liveMessageChunk(id)]);
        }
      }
      mark(`sdk-${message.type}`);
      if (
        message.type === "stream_event" &&
        message.event.type === "content_block_delta"
      ) {
        mark("first-delta");
      }
      // Every SDK message, with the seconds it took to arrive. Without this a
      // run stalled on the model, on a tool, or on MCP looks exactly like a run
      // that is working — both are silence in the pod log.
      console.error(
        `[claude-code] sdk ${message.type}${
          "subtype" in message && message.subtype ? `/${message.subtype}` : ""
        } +${Math.round((Date.now() - startedAt) / 1000)}s`,
      );
      const planAuth = linkedPlanAuthRetryError(message, process.env);
      if (planAuth) throw new Error(planAuth);
      if (message.type === "result") {
        // The CLI also runs turns nobody sent: resuming a session whose
        // background task died with its process reports that task first, in an
        // empty turn. This run's message is still queued behind it.
        if (!ownTurnSeen && endsAnotherTurn(message, turnUuid)) {
          console.error(
            `[claude-code] result of another turn (${message.origin?.kind ?? "message"}) — waiting for this run's`,
          );
          awaitingOwnTurn = true;
          continue;
        }
        ownTurnSeen = true;
      }
      // A failed MCP connection is not an error the SDK raises — the tools just
      // aren't in the model's list, and the run reads as "the agent ignored its
      // instructions". The init message is the only place that distinguishes
      // the two, so log it.
      if (message.type === "system" && message.subtype === "init") {
        runInit ??= message;
        const studioToolCount = message.tools.filter((tool) =>
          tool.startsWith("mcp__"),
        ).length;
        // Skills are a filesystem contract across two processes (the daemon
        // links the dir, the SDK scans it) and a broken link is silent — the
        // model just never mentions a skill. Log what it actually found.
        console.error(
          `[claude-code] skills (${message.skills.length}): ${
            message.skills.join(" ") || "none discovered"
          }`,
        );
        console.error(
          `[claude-code] mcp: ${
            message.mcp_servers
              .map((server) => `${server.name}=${server.status}`)
              .join(" ") || "none configured"
          } | studio tools: ${studioToolCount}`,
        );
        // A run that cannot reach Studio (no board update, no state change)
        // still produces a confident-looking answer — the failure that reads as
        // success. Never run in that state; the caller retries instead.
        const broken = studioMcpPreflight(input, message.mcp_servers);
        if (broken) {
          // End the session before the caller retries. Abandoning the iteration
          // is not enough: the CLI process stays alive holding this session id,
          // so the next attempt dies on "Session ID … is already in use" —
          // which the fork-once recovery above absorbs exactly once, and the
          // attempt after that fails the whole run. Observed live: a run with
          // an unreachable MCP crashed on its THIRD attempt instead of waiting
          // out the deploy the retry budget exists for.
          await endSession(stream);
          return broken;
        }
      }
      // First Anthropic message id of the turn becomes Studio's assistant
      // message id: stable if the same turn is delivered twice.
      // Every assistant message opens a step, and closes the previous one. The
      // step boundary is not cosmetic: Studio persists a run's parts on
      // `finish-step` (`emitStepParts`), so a turn wrapped in ONE step reaches
      // the database only when the whole loop ends, however early its chunks
      // arrived. Tool results (the `user` message that follows) belong to the
      // step whose call produced them, which is why the close happens here and
      // not when they arrive.
      // A subagent's messages belong to its `subtask` part, not to a step here.
      // The first API message opens the turn on `message_start`, so its text
      // streams out instead of waiting in `pending` for the whole first block.
      if (
        imageTurnUuid &&
        !started &&
        message.type === "assistant" &&
        message.parent_tool_use_id === null &&
        message.error !== undefined
      ) {
        rejection = clientRejection(
          message.error,
          message.message.content
            .map((block) => (block.type === "text" ? block.text : ""))
            .join(""),
        );
        // Held back: if the turn ends here it is resent, and this must not have opened it.
        if (rejection) continue;
      }
      if (
        imageTurnUuid &&
        rejection &&
        !started &&
        message.type === "result" &&
        message.is_error
      ) {
        throw new ImageTurnRejected(imageTurnUuid, rejection);
      }
      if (
        !started &&
        message.type === "stream_event" &&
        message.parent_tool_use_id === null &&
        message.event.type === "message_start"
      ) {
        messageId ??= message.event.message.id;
        startTurn(messageId);
        openedOnStream = true;
      }
      if (message.type === "assistant" && message.parent_tool_use_id === null) {
        const id = message.message.id;
        if (!messageId && typeof id === "string" && id.length > 0) {
          messageId = id;
        }
        // Close whatever `stream_event` left open BEFORE the step boundary —
        // the SDK reducer drops its open parts on `finish-step`, so an end
        // emitted after it is an orphan that throws and kills the run.
        if (openedOnStream) openedOnStream = false;
        else if (started)
          push([
            ...translator.closeOpenStreamBlocks(),
            { type: "finish-step" },
            { type: "start-step" },
          ]);
        else startTurn(messageId ?? `msg_${message.uuid}`);
      }
      push([...translator.translate(message)]);
      if (message.type !== "result") continue;
      // Remember the session only once a turn completed on it. ponytail: a
      // failed turn therefore starts the next one fresh, losing the history —
      // the alternative is resuming a session the SDK may have left unwritten,
      // which fails the whole run instead of just forgetting.
      await Bun.write(file, sessionId);
      startTurn(messageId ?? `msg_${message.uuid}`);
      result = mergeTurnResults(result, message as SdkResultMessage);
      // Read here, not at `init`: an http MCP server is still `pending` then.
      if (runInit) toolState ??= await readToolState(stream);
      // A message folded in without an echo still shows, at the turn's end.
      for (const uuid of message.user_message_uuids ?? []) {
        const id = liveMessages?.markRead(uuid) ?? null;
        if (id) push([liveMessageChunk(id)]);
      }
      if (
        liveMessages?.hasUnread() &&
        !message.is_error &&
        !translator.isAwaitingUser()
      ) {
        awaitingQueuedTurn = true;
        push([TURN_END]);
        continue;
      }
      awaitingBackground =
        background.size > 0 &&
        !message.is_error &&
        !translator.isAwaitingUser();
      if (awaitingBackground) {
        push([TURN_END]);
        continue;
      }
      // A CLI that does not say when it goes idle can still report a settled
      // task in one more turn, so no session that ran one is kept.
      if (background.any) sessionHasQueuedWork = true;
      awaitingIdle =
        background.any &&
        reportsIdle &&
        !message.is_error &&
        !translator.isAwaitingUser();
      if (awaitingIdle) continue;
      // Decided: this run finishes. Close BEFORE emitting, so a message that
      // arrives from here on is refused and queued as the next turn instead.
      if ((liveMessages?.close().length ?? 0) > 0) sessionHasQueuedWork = true;
      return finishTurn(result);
    }
    // The session ended while waiting for a live message's turn: report the
    // turns it did finish.
    if (result) return finishTurn(result);
    fail("claude-code ended without a result");
    return null;
  }

  function finishTurn(result: SdkResultMessage | null): null {
    liveMessages?.close();
    if (!result) {
      fail("claude-code ended without a result");
      return null;
    }
    drain();
    emit({
      chunks: [
        ...turnFinishChunks(
          result,
          translator.contextTokens,
          process.env[ENVS.MODEL_ENV],
          translator.isAwaitingUser(),
          runContext(),
        ),
      ],
    });
    return null;
  }

  /** What this run was given, or `null`: recording it must never fail the run. */
  function runContext(): RunContext | null {
    if (!runInit) return null;
    try {
      const memory = memorySettings(input.memory);
      return capRunContext(
        buildRunContext(
          runInit,
          {
            effort: effortFromEnv(),
            memory: memory ? memory.autoMemoryEnabled === true : undefined,
            systemPromptAppendChars: systemPromptAppend(input).length,
          },
          toolState ?? {},
        ),
      );
    } catch (err) {
      console.error(
        `[claude-code] run context not recorded: ${err instanceof Error ? err.message : String(err)}`,
      );
      return null;
    }
  }

  /** Close whatever the turn had emitted, then report what ended it. */
  function fail(message: string) {
    const error = { code: "harness_crashed", message };
    drain();
    if (!started && pending.length === 0) {
      emit({ chunks: [], error });
      return;
    }
    startTurn(messageId ?? `msg_${Date.now()}`);
    emit({
      chunks: errorFinishChunks(translator),
      error,
    });
  }
}

/**
 * Chunks for an aborted turn: close whatever `stream_event` left open, then
 * finish the step and the run.
 *
 * Same orphan-end hazard the step boundary above guards against — the AI SDK
 * reducer clears its open text/reasoning parts on `finish-step`, so an end
 * emitted after it throws and drops the stream. An SDK throw mid-block (a
 * network drop, a crash) reaches `fail()` with a block `stream_event` opened
 * and never closed; without this, `finish-step` went out first and the part
 * was left open forever instead of throwing — no crash, but a message that
 * reads as still streaming after the run has already failed.
 */
export function errorFinishChunks(translator: UiChunkTranslator): unknown[] {
  return [
    ...translator.closeOpenStreamBlocks(),
    { type: "finish-step" },
    { type: "finish", finishReason: "error" },
  ];
}
