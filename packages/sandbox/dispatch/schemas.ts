import type { HarnessId } from "@decocms/shared/harness/types";
import { z } from "zod";

/**
 * One frame of a harness run's output. The body of `POST /_sandbox/dispatch` is
 * a stream of these, newline-delimited, one per step the harness produced —
 * that is what lets Studio persist a long turn as it happens instead of at its
 * end. (Blank lines in the body are the daemon's keepalive; skip them.)
 *
 * `error` appears only on the last frame, and ALONGSIDE `chunks` rather than
 * instead of them: a crash mid-turn still has to surface the work it did, and
 * the consumer's error path is what records the run as failed.
 *
 * `done` marks the run's LAST frame, and the daemon always sends one — clean
 * finish, crash or cancel. A body that ends without it means the connection
 * broke, not the run: the pod is gone mid-turn and the turn has to be continued
 * elsewhere. Without this flag those two are indistinguishable, and continuing a
 * run that actually finished duplicates its work (a second pull request, for
 * one).
 */
export const harnessRunResultSchema = z.object({
  chunks: z.array(z.unknown()),
  done: z
    .boolean()
    .nullish()
    .transform((d) => d ?? false),
  error: z
    .object({ code: z.string(), message: z.string() })
    .nullish()
    .transform((e) => e ?? null),
  /** Runner-side ms since its process started, on its first frame only; `emit` is when that frame left. */
  timings: z.record(z.string(), z.number()).optional(),
});
export type HarnessRunResult = z.infer<typeof harnessRunResultSchema>;

/** The serialized size a run context may have; the runner trims to it and Studio drops anything larger. */
export const HARNESS_RUN_CONTEXT_MAX_BYTES = 4096;

const contextText = z.string().max(256);
const contextCount = z.number().int().nonnegative();
const contextNames = z.looseObject({
  count: contextCount,
  names: z.array(contextText).optional(),
});

/**
 * What a claude-code run was given: `messageMetadata.context` on the run's
 * `finish` chunk, stored with the rest of that metadata. Names and counts
 * only, never prompt text, environment, paths or ids.
 *
 * Optional end to end: a runner that predates it sends none. Loose objects,
 * so a newer runner's extra fields survive a Studio that does not know them.
 * `names` (and `servers`) are absent when the runner dropped the list to fit
 * {@link HARNESS_RUN_CONTEXT_MAX_BYTES}; `truncated` says that happened.
 *
 * `tools` are the tools offered that the CLI did not report as deferred, and
 * `deferredTools` the ones it did. It reports deferral for MCP tools only, so
 * a deferred built-in is listed under `tools`. `skills.org` counts the skills
 * the organization or the checkout owns, which are never named.
 */
export const harnessRunContextSchema = z.looseObject({
  runner: z.looseObject({
    version: contextText,
    image: contextText.optional(),
    cli: contextText.optional(),
  }),
  model: contextText.optional(),
  effort: contextText.optional(),
  permissionMode: contextText.optional(),
  tools: contextNames.optional(),
  deferredTools: contextNames.optional(),
  skills: z
    .looseObject({
      count: contextCount,
      org: contextCount.optional(),
      names: z.array(contextText).optional(),
    })
    .optional(),
  mcpServers: z
    .looseObject({
      count: contextCount,
      servers: z
        .array(z.looseObject({ name: contextText, status: contextText }))
        .optional(),
    })
    .optional(),
  agents: contextNames.optional(),
  memory: z.boolean().optional(),
  systemPromptAppendChars: contextCount.optional(),
  truncated: z.boolean().optional(),
});

/** Why a run context cannot be stored, or `null` when it can. */
export function harnessRunContextRejection(context: unknown): string | null {
  const parsed = harnessRunContextSchema.safeParse(context);
  if (!parsed.success) {
    return parsed.error.issues
      .map((issue) => `${issue.path.join(".")}: ${issue.code}`)
      .join(", ");
  }
  const size = Buffer.byteLength(JSON.stringify(context));
  return size > HARNESS_RUN_CONTEXT_MAX_BYTES ? `${size} bytes` : null;
}

const chatMessageSchema = z.record(z.string(), z.unknown());

const modelSelectionSchema = z
  .object({
    id: z.string(),
    title: z.string().optional(),
    provider: z.string().nullable().optional(),
    credentialId: z.string(),
    limits: z
      .object({
        contextWindow: z.number().int().positive().optional(),
        maxOutputTokens: z.number().int().positive().optional(),
      })
      .optional(),
    capabilities: z
      .object({
        vision: z.boolean().optional(),
        text: z.boolean().optional(),
        reasoning: z.boolean().optional(),
      })
      .optional(),
  })
  .strict();

const modelsConfigSchema = z
  .object({
    thinking: modelSelectionSchema.extend({ title: z.string() }),
    fast: modelSelectionSchema.optional(),
    smart: modelSelectionSchema.optional(),
    image: modelSelectionSchema.optional(),
    deepResearch: modelSelectionSchema.optional(),
  })
  .strict();

const harnessWorkspaceSchema = z.discriminatedUnion("cwd", [
  z
    .object({
      cwd: z.literal("/repo"),
      branch: z.string().nullable(),
    })
    .strict(),
  z.object({ cwd: z.null() }).strict(),
]);

export const harnessStreamInputSchema = z
  .object({
    threadId: z.string(),
    userMessage: chatMessageSchema,
    harness: z.object({ sessionId: z.string().optional() }).strict(),
    workspace: harnessWorkspaceSchema,
    models: modelsConfigSchema,
    mcp: z
      .object({
        url: z.string().url(),
        headers: z.record(z.string(), z.string()),
        expiresAt: z.number().int().positive(),
      })
      .strict(),
    /**
     * Extra MCP servers this run mounts alongside `mcp` — one per org
     * connection, each pointing at Studio's per-connection proxy
     * (`/api/<slug>/mcp/<connectionId>`). Absent/empty = only `mcp`.
     *
     * A LIST of servers rather than tools merged into `mcp`: Studio's
     * aggregator flattens tool names first-wins, so two connections exposing
     * `SEARCH` would shadow each other. One server each keeps them namespaced
     * by the client (`mcp__<name>__<tool>`).
     */
    orgMcps: z
      .array(
        z
          .object({
            name: z.string(),
            url: z.string().url(),
            headers: z.record(z.string(), z.string()),
          })
          .strict(),
      )
      .optional(),
    /**
     * Present = the run reaches Studio through the `decocms` CLI instead of a
     * mounted `studio` MCP server. `mcp` is still sent: the runner turns its
     * url, bearer and expiry into the CLI session. `org` is the org slug the
     * CLI's `--org` takes.
     */
    studioCli: z
      .object({
        org: z.string().min(1),
        /** Editor v8 (org flag `editor_v8`): render `CONNECTION_TOOL_CALL` as the connection's tool. Sent only when on. */
        connectionApps: z.literal(true).optional(),
        /**
         * The credential the CLI uses for each org slug, in `mcp`'s shape.
         * Absent, or no entry for an org: the CLI uses `mcp`'s bearer, which
         * is what a Studio that predates this field sends.
         */
        orgs: z
          .record(
            z.string().min(1),
            z
              .object({
                headers: z.record(z.string(), z.string()),
                expiresAt: z.number().int().positive(),
              })
              .strict(),
          )
          .optional(),
      })
      .strict()
      .optional(),
    /**
     * Claude Code's own memory for this run. Absent = the harness default, a
     * folder local to the sandbox, which is what a Studio that predates this
     * field sends.
     *
     * Per run and never in the sandbox env: the folder belongs to one member.
     * Studio sends `directory` relative to the org `home` volume. The daemon
     * replaces it with the absolute path once that folder answers on the
     * mount, or turns memory off; the runner treats any other path as off.
     */
    memory: z
      .discriminatedUnion("enabled", [
        z.object({ enabled: z.literal(false) }).strict(),
        z
          .object({ enabled: z.literal(true), directory: z.string().min(1) })
          .strict(),
      ])
      .optional(),
    mode: z.enum([
      "default",
      "plan",
      "web-search",
      "deep-research",
      "gen-image",
    ]),
    temperature: z.number(),
    toolApprovalLevel: z.enum(["auto", "readonly"]),
    // Per-run tool allowlist (model-facing names). null/absent = full toolset.
    toolAllowlist: z.array(z.string()).nullable().optional(),
    // Per-run parent agent-loop step cap. absent = PARENT_STEP_LIMIT default.
    maxAgentSteps: z.number().int().optional(),
    user: z.object({ id: z.string(), email: z.string() }).strict(),
    organizationId: z.string(),
    agent: z
      .object({
        id: z.string(),
        instructions: z.string().optional(),
        /**
         * Built-in harness tools this run must NOT have (SDK tool names, e.g.
         * `Write`). Absent = the harness's full built-in set. Set per dispatch,
         * not per agent: a reviewer run on the same org agent has to be
         * read-only where the Super Agent's run is not.
         */
        disallowedTools: z.array(z.string()).optional(),
      })
      .strict(),
    currentThreadTitle: z.string().optional(),
    /**
     * The run takes messages while it works (`POST /_sandbox/runs/:runId/
     * messages`): the harness keeps its input open and the model reads each
     * one after its current step. Absent = a one-prompt run. Studio sets it on
     * every Claude Code and Codex dispatch.
     */
    liveMessages: z.boolean().optional(),
    /**
     * Set when this dispatch CONTINUES a turn a previous attempt started and
     * infrastructure cut short — the Studio pod driving it died, or the sandbox
     * did. Absent on a first attempt.
     *
     * The work already done is not in the harness's context (a new pod has no
     * SDK transcript), it is on disk and in git: the same checkout when the pod
     * survived, otherwise a fresh clone of the branch the dying daemon pushed on
     * SIGTERM. So the harness's job here is to READ that state and carry on —
     * never to start the task over.
     */
    resume: z
      .object({
        /** Why the previous attempt stopped, for the prompt and the log. */
        reason: z.string(),
      })
      .strict()
      .optional(),
  })
  .strict();

export type HarnessStreamInputWire = z.infer<typeof harnessStreamInputSchema>;

/**
 * Body of `POST /_sandbox/dispatch`. The daemon runs an envelope without
 * `harnessId` as `claude-code`: Studio and the daemon roll out independently.
 */
export interface HarnessDispatchEnvelope {
  harnessId: HarnessId;
  runId: string;
  /** Checked by the daemon against `harnessStreamInputSchema`. */
  input: unknown;
  /**
   * Run on the thread's kept runner process when one was spawned with the same
   * key (daemon `internal/dispatch/session.go`). Absent = a process per run.
   */
  sessionKey?: string;
}
