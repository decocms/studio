import { isEditorV8Project } from "@decocms/shared/editor-v8";
import { codexEnvFromCredential } from "./codex-env";
/**
 * Dispatches harnesses that run inside the hosted sandbox instead of in the
 * Studio process.
 *
 * Decopilot runs in-process; the Claude Agent SDK cannot — it is a TS library
 * that drives the `claude` CLI, and it belongs next
 * to the checkout. So this client provisions the pod, POSTs the same
 * `HarnessStreamInputWire` to the daemon's `/_sandbox/dispatch`, and yields the
 * turn it answers with as the `UIMessageChunk` iterable every consumer upstream
 * already expects. Nothing downstream of `dispatch()` can tell the difference.
 *
 * STUDIO-OWNED: it closes over StudioContext, so it cannot live in
 * `@decocms/sandbox`.
 *
 * Transport note: one request per run, held open for its whole length, with the
 * daemon streaming newline-delimited `HarnessRunResult` frames as the harness
 * produces them. Each frame's chunks are yielded on arrival, so the projector
 * persists a long turn while it is still running instead of at its end. The
 * response still ends when the run does, so Studio keeps knowing precisely when
 * that was; `withLivenessHeartbeat` upstream covers the quiet stretches.
 *
 * Failure model: the pod holding the agent loop can disappear mid-turn — spot
 * reclaim, an eviction, a node loss — and that is NOT the harness failing. The
 * daemon marks its last frame `done`, so a body that ends without one means the
 * transport died, and a run that goes silent past `DAEMON_SILENCE_TIMEOUT_MS`
 * means no byte reached Studio (the daemon's keepalive is every 15s). Neither
 * proves the pod is gone: the stream can stall in the proxy path while the
 * harness keeps working. So this client first asks the daemon to let go of the
 * lost stream and re-attaches to the same run, which replays what the daemon
 * buffered meanwhile. Only when the daemon does not answer does it re-provision
 * and CONTINUE the turn, telling the harness to pick up the work in the checkout
 * rather than redo it — the dying daemon commits and pushes the worktree on
 * SIGTERM, so a replacement pod clones it back.
 */

import { createHash } from "node:crypto";
import type { UIMessageChunk } from "ai";
import { SANDBOX_ORG_ROOT } from "@decocms/shared/organization/home-mount";
import {
  exponentialBackoffWithJitter,
  RetryError,
  retry,
  sleep,
} from "@decocms/shared/std";
import {
  harnessRunContextRejection,
  harnessRunResultSchema,
  type HarnessDispatchEnvelope,
  type HarnessStreamInputWire,
} from "@decocms/sandbox/dispatch/schemas";
import {
  DETACHED_TERMINAL_CODE,
  SANDBOX_GONE_TERMINAL_CODE,
  SANDBOX_OFFLINE_TERMINAL_CODE,
  SANDBOX_UNREACHABLE_PREFIX,
  SUPERSEDED_TERMINAL_CODE,
} from "@decocms/sandbox/dispatch/error-codes";
import type {
  EnsureOptions,
  PodTermination,
  Sandbox,
} from "@decocms/sandbox/provider";
import type { SandboxProvider } from "@decocms/sandbox/provider/agent-sandbox";
import { isTransientStreamError } from "@/harnesses/decopilot/built-in-tools/subtask";
import type { HarnessId, HarnessStreamInput } from "@/harnesses/lib/types";
import { sanitizeStreamError } from "@/harnesses/lib/stream-error";
import {
  claudeCodeEnvForRun,
  type ClaudeCodeCredential,
} from "@/harnesses/claude-code-env";
import { orgFsSandboxPath } from "@/file-storage/mount/provisioning";
import { mergeRunEnv, resolveOrgRunEnv } from "@/harnesses/org-run-env";
import { resolveRunMemory } from "@/harnesses/run-memory";
import {
  resolveRunIdentity,
  runIdentityParagraph,
  studioTool,
} from "@/harnesses/sandbox-run-prompt";
import { AUTOMATION_THREAD_KEY } from "@/storage/automations";
import { RUN_CLASS_METADATA_KEY } from "@/dispatch-queue/run-priority";
import { withModelMetadata } from "@/harnesses/with-model-metadata";
import { withRunContext } from "@/harnesses/with-run-context";
import { daemonRunId } from "@/harnesses/live-messages";
import type { StudioContext } from "../core/studio-context";
import {
  type McpEndpointTarget,
  mintMcpEndpoint,
  orgMcpServers,
  runKeyPermissions,
} from "@/mcp-clients/virtual-mcp/mint-endpoint";
import { type RunAccess, runAccessFor } from "@/harnesses/run-access";
import { orgFlagEnabled } from "@decocms/shared/organization/schema";
import {
  getDecopilotId,
  signsInFromSandbox,
  WellKnownOrgMCPId,
} from "@decocms/shared/sdk";
import { getValidDownstreamAccessToken } from "@/oauth/token-refresh";
import { DownstreamTokenStorage } from "@/storage/downstream-token";
import { isDexDmRun } from "@/tools/channel-accounts/dm-channel";
import type { VirtualMCPEntity } from "@decocms/shared/sdk/types/virtual-mcp";
import type { ConnectionEntity } from "@/tools/connection/schema";
import {
  blocksV8EditorConnection,
  narrowEditorGrant,
} from "@/mcp-clients/virtual-mcp/blocks-v8-editor";
import { hasAdminRole, rolesOf } from "@decocms/shared/auth/roles";
import {
  getProjectScope,
  unionProjectScopes,
} from "@decocms/shared/auth/project-scope";
import { fetchRolePermissions } from "@/core/context-factory";
import type { Kysely } from "kysely";
import type {
  Database,
  OrganizationSettings,
  Permission,
  Thread,
} from "@/storage/types";
import {
  cmsKeyGrantsFor,
  connectionGrantsFor,
  selfToolGrantsFor,
} from "@/harnesses/org-mcp-grants";
import {
  resolveRunCmsKeys,
  resolveRunOrgFsKeys,
  resolveRunScopedToolNames,
  resolveThreadToolNames,
} from "@/tools/task-board/task-run-context";
import { getPublicUrl } from "@/core/server-constants";
import { getAgentSandboxProvider } from "@/sandbox/lifecycle";
import { getSettings } from "@/settings";
import { ensureSandbox } from "@/tools/sandbox/start";
import { rotateGitCredentialWhileRunning } from "@/tools/sandbox/sync-git-credentials";
import {
  publishRunStatusStage,
  type RunStatusStreamBuffer,
} from "@/api/routes/decopilot/run-status-stage";
import { POD_SHUTDOWN_ABORT_REASON } from "@/api/routes/decopilot/run-registry";
import { endTurnClock, markTurn } from "./turn-latency";
import { siteEditorSessionInstructions } from "./lib/site-editor-session";
import {
  getThreadRepository,
  getCodingAgentProjectMetadata,
  sandboxGitRef,
  threadBranch,
} from "@/tools/sandbox/thread-repo";

/**
 * Working directory the harness runs in, as the daemon names it.
 *
 * The daemon rebases exactly `/repo` onto its own app root (`RebaseWorkspaceCwd`
 * in daemon-go), so this is the one value that lands on the checkout wherever
 * the pod puts it. Any other path — including the real `/app/repo` — is
 * rewritten to `null`, which would run the harness in the runner's cwd instead
 * of the repository it was asked to work in.
 */
const SANDBOX_REPO_CWD = "/repo";

/** The one harness this client dispatches. Decopilot runs in-process. */
const SANDBOX_HOSTED_HARNESS = "claude-code";

/**
 * Dispatches per run WITHOUT PROGRESS: the first, plus ONE continuation after
 * the sandbox goes away. A second failure that streamed nothing is the run's
 * failure — re-provisioning a sandbox that keeps dying on boot burns model
 * budget on a turn that never lands, and the durable path already retries at a
 * higher level (DBOS recovery re-enters this client with the run's seq floor
 * intact).
 *
 * Counted CONSECUTIVELY, not per run: the break this bounds is the apiserver
 * hanging up the daemon's port-forward, which is a routine blip, not a sick
 * pod. A lifetime budget failed runs that had streamed thirty tool calls
 * between two unrelated hangups minutes apart — which is exactly the run this
 * is meant to save. Any chunk from the
 * replacement pod proves the continuation worked, so it resets the count.
 */
const MAX_DISPATCH_ATTEMPTS = 2;

/**
 * Hard ceiling on dispatches per run, however much progress each one makes.
 * Guards the pathological shape the consecutive count alone would loop on: a
 * pod that answers with one chunk and dies, forever.
 */
const MAX_TOTAL_DISPATCH_ATTEMPTS = 5;

/**
 * Re-attaches in a row, without a chunk between them, before a lost stream is
 * treated as a lost sandbox. A re-attach costs no model budget (the daemon's
 * run keeps going), so it is tried before the continuation path, which can
 * restart or replace the pod. Two covers a proxy blip and its retry; a path
 * that drops every stream needs the continuation instead.
 */
const MAX_REATTACHES = 2;

/**
 * Re-attaches per run however much each one streams: a daemon that replays a
 * frame and drops the connection again would otherwise loop for the whole run.
 */
const MAX_TOTAL_REATTACHES = 10;

/**
 * How long Studio waits for ANY byte from the daemon before calling the stream
 * lost. The daemon writes a keepalive newline every 15s while the harness is
 * quiet, so silence past this is the stream not delivering — not a slow model.
 * Whether the pod is gone too is asked separately (see `dispatchWithContinuation`).
 *
 * This is the ONLY thing that bounds a lost node: `withLivenessHeartbeat`
 * upstream injects its heartbeat on Studio's own clock, so it keeps a run that
 * is reading from a dead socket looking alive to the reaper indefinitely.
 */
const DAEMON_SILENCE_TIMEOUT_MS = 90_000;

/**
 * Response header in which the daemon names its keepalive interval, in ms. A
 * daemon that sends it is held to a few missed keepalives instead of
 * `DAEMON_SILENCE_TIMEOUT_MS`, so the chat hears within seconds that a sandbox
 * stopped answering, and the run re-attaches to it for `SILENT_BUDGET_MS`
 * before the continuation restarts or replaces it. Older daemons do not send it
 * and keep the 90s. Go half: `keepaliveHeader` in daemon-go/internal/dispatch.
 */
const KEEPALIVE_HEADER = "x-sandbox-keepalive-ms";

/** Keepalives in a row a stream may miss before it counts as silent. */
const MISSED_KEEPALIVES = 3;

/**
 * How long after its last byte an advertised-keepalive stream may stay lost
 * before the continuation restarts or replaces the sandbox. Until then the run
 * re-attaches to the same sandbox, which keeps its uncommitted work, backing
 * off between tries (`REATTACH_BACKOFF_*`): a stream that stalled in the proxy
 * path, or a network blip, comes back within it. The daemon gives a sandbox without outbound
 * network the same minute (`offlineBudget` in daemon-go).
 */
const SILENT_BUDGET_MS = 60_000;
const REATTACH_BACKOFF_BASE_MS = 2_000;
const REATTACH_BACKOFF_CAP_MS = 16_000;

/** The wait before re-attach `n` (0-based) after a silence: 0, then 2s, 4s, 8s, 16s, 16s… */
export function reattachBackoffMs(n: number): number {
  return n === 0
    ? 0
    : exponentialBackoffWithJitter(
        REATTACH_BACKOFF_CAP_MS,
        REATTACH_BACKOFF_BASE_MS,
        n - 1,
        2,
        0,
      );
}

/**
 * How long a stream may go without a byte, and for a daemon that advertised
 * its keepalive, how long after the last byte the run gives up.
 */
export function streamSilence(headers: Headers): {
  silenceMs: number;
  giveUpAfterMs?: number;
} {
  const keepaliveMs = Number(headers.get(KEEPALIVE_HEADER) ?? NaN);
  if (!Number.isInteger(keepaliveMs) || keepaliveMs <= 0) {
    return { silenceMs: DAEMON_SILENCE_TIMEOUT_MS };
  }
  const silenceMs = Math.min(
    keepaliveMs * MISSED_KEEPALIVES,
    DAEMON_SILENCE_TIMEOUT_MS,
  );
  return { silenceMs, giveUpAfterMs: Math.max(silenceMs, SILENT_BUDGET_MS) };
}

/**
 * Ceiling on one buffered-but-unterminated NDJSON line, in UTF-16 code units
 * (~bytes for the JSON this stream carries). The daemon writes one frame per
 * `Write` + trailing `\n` with no per-frame size cap of its own, so a run that
 * emits one huge tool output (a giant file cat, an unbounded log dump) as a
 * single frame would otherwise make `ndjsonLines` grow `buffer` without limit
 * until the newline finally arrives — a slow memory exhaustion on the API pod
 * shared by every concurrent sandbox run, not just the offending one.
 */
const MAX_NDJSON_LINE_CHARS = 64 * 1024 * 1024; // 64MB

/**
 * The sandbox, not the harness, is what failed — so the turn can be continued
 * on a replacement pod. A harness that crashes reports through its own terminal
 * frame instead, and that is a real terminal we must not paper over by re-running
 * the model.
 */
export class SandboxUnreachableError extends Error {
  /**
   * The bare reason, without the prefix — so a caller that learns WHY the pod
   * went away can re-wrap without doubling the marker.
   */
  readonly reason: string;

  /** Set when an open stream went silent: since when, epoch ms. */
  readonly silentSince?: number;

  /**
   * Set when the silent stream's daemon advertised its keepalive: when the run
   * stops re-attaching to the sandbox, epoch ms.
   */
  readonly giveUpBy?: number;

  /**
   * Re-attaching is over: the continuation goes straight to this recovery.
   * `restart` after the re-attaches ran out, `replace` for a sandbox without
   * network (a restart keeps the same network).
   */
  readonly recoverWith?: "restart" | "replace";

  /**
   * The daemon had the run and its stream to Studio stopped delivering (silence,
   * a broken socket, a body cut short). The run may still be going in the pod,
   * so a re-attach is worth trying before a continuation.
   */
  readonly streamLost: boolean;

  constructor(
    reason: string,
    infra?: string,
    opts: {
      silentSince?: number;
      streamLost?: boolean;
      giveUpBy?: number;
      recoverWith?: "restart" | "replace";
    } = {},
  ) {
    // Prefixed in the CONSTRUCTOR, so the marker `isTransientRunFailure` reads
    // downstream cannot be forgotten by a new throw site. See
    // SANDBOX_UNREACHABLE_PREFIX.
    super(
      `${SANDBOX_UNREACHABLE_PREFIX} ${reason}${infra ? ` — ${infra}` : ""}`,
    );
    this.name = "SandboxUnreachableError";
    this.reason = reason;
    this.silentSince = opts.silentSince;
    this.giveUpBy = opts.giveUpBy;
    this.recoverWith = opts.recoverWith;
    this.streamLost =
      opts.recoverWith === undefined &&
      (opts.streamLost === true || opts.silentSince !== undefined);
  }
}

/**
 * A newer dispatch of this run took the sandbox over, so THIS attempt is no
 * longer the run's writer — the successor is, and it will publish the run's
 * terminal. Distinct from every other failure because the run has not failed
 * at all; only this attempt has stopped, and it must stop QUIETLY:
 *
 * - not a `SandboxUnreachableError`: continuing would re-dispatch the same
 *   runId and take the run back off the successor, trading it back and forth;
 * - not a plain `Error`: that becomes the run's fence-scoped error terminal
 *   (see `hostedHarnessWorkflowFn`), which is what settled a live thread as
 *   `Error: cancelled: run cancelled` in prod on 2026-08-07.
 *
 * Two attempts exist for one turn whenever the pod running it goes away and DBOS
 * recovers the workflow elsewhere — a rolling deploy, an eviction, or KEDA
 * scaling in a worker that was mid-run.
 */
export class RunSupersededError extends Error {
  /**
   * Own-enumerable marker, NOT an `instanceof` check, because this error is
   * thrown from inside a DBOS step: DBOS serializes a step's error through
   * `serialize-error` for its durable journal and reconstructs a plain `Error`
   * on replay, losing the subclass — but own-enumerable properties survive that
   * round trip. Same idiom as `WithLastAckSeq` / `PermanentRunError.permanent`.
   * Read it via `isRunSuperseded`, never with `instanceof`.
   */
  readonly superseded = true;

  constructor(reason: string) {
    super(reason);
    this.name = "RunSupersededError";
  }
}

/** See `RunSupersededError.superseded` for why this is not an `instanceof`. */
export function isRunSuperseded(err: unknown): boolean {
  return (
    err instanceof Error &&
    (err as Error & { superseded?: boolean }).superseded === true
  );
}

/**
 * This pod is shutting down and left the run going in its sandbox (see
 * `detachLiveRuns`). Everything the run produced so far has been yielded; the
 * next dispatch of the same runId continues from there. Never crosses a DBOS
 * step, so `instanceof` is enough.
 */
export class RunDetachedError extends Error {
  constructor() {
    super("this pod left the run going in its sandbox");
    this.name = "RunDetachedError";
  }
}

/** Runs streaming into this process, each with how to leave it. */
const liveRuns = new Map<string, () => Promise<boolean>>();

/** Set at shutdown: a run that starts streaming after the sweep leaves too. */
let leaving = false;

/** Tests play the leaving pod and the next one in one process. */
export function __resetLeavingForTesting(): void {
  leaving = false;
}

/**
 * Leave every sandbox run streaming into this process without stopping it: each
 * stream ends in a `RunDetachedError` once it has delivered what the daemon
 * already sent. Returns how many daemons agreed. One that did not (a version
 * without the route) keeps streaming here as if nothing had been asked.
 */
export async function detachLiveRuns(): Promise<number> {
  leaving = true;
  const agreed = await Promise.all(
    [...liveRuns.values()].map((leave) => leave()),
  );
  return agreed.filter(Boolean).length;
}

/**
 * Is a non-2xx dispatch response the sandbox being gone, or the daemon rejecting
 * the envelope? 404/410 is the proxy finding no pod (or a reprovisioned one that
 * never adopted the claim) and 5xx is the pod failing to answer at all — both
 * retriable on a fresh sandbox. A 4xx from the daemon itself (bad input,
 * unauthorized, tombstoned) would fail the same way forever.
 */
export function isUnreachableStatus(status: number): boolean {
  return status === 404 || status === 410 || status >= 500;
}

export function harnessRunsInSandbox(
  harnessId: string | null | undefined,
): boolean {
  return harnessId === SANDBOX_HOSTED_HARNESS || harnessId === "codex";
}

/**
 * The dispatching user's role and custom-role statements — the authority the
 * run's key is cut down to, for its connections and its Studio tools.
 *
 * The role is read from the member row rather than taken off the context: a
 * dispatch can arrive from the board or a worker, where the context was not
 * built from that user's session, and a missing role would silently strip
 * every grant.
 */
export async function dispatcherAuthority(
  db: Kysely<Database>,
  organizationId: string,
  dispatcherUserId: string,
): Promise<{
  role: string | undefined;
  roleStatements: Permission[];
  projectScope: string[] | null;
}> {
  const member = await db
    .selectFrom("member")
    .select(["role"])
    .where("organizationId", "=", organizationId)
    .where("userId", "=", dispatcherUserId)
    .executeTakeFirst();
  const role = member?.role;
  if (hasAdminRole(role ?? undefined)) {
    return { role, roleStatements: [], projectScope: null };
  }
  const statements = await Promise.all(
    rolesOf(role).map((one) => fetchRolePermissions(db, organizationId, one)),
  );
  return {
    role,
    roleStatements: statements.filter((statement): statement is Permission =>
      Boolean(statement),
    ),
    // As `resolveCallerProjectScope` reads it: a built-in role (no stored
    // statement) is unrestricted.
    projectScope: unionProjectScopes(statements.map(getProjectScope)),
  };
}

export class SandboxDispatchClient {
  private readonly ctx: StudioContext;
  private readonly harnessId: HarnessId;
  private readonly virtualMcpId: string;
  private readonly branch: string;
  private readonly triggerId: string | undefined;
  private readonly fenceToken: string;
  private readonly credential: ClaudeCodeCredential | null;
  private readonly resume: { reason: string } | null;
  private readonly interactive: boolean;
  private readonly streamBuffer: RunStatusStreamBuffer | undefined;

  constructor(args: {
    ctx: StudioContext;
    /** The thread's pinned harness; the runner in the sandbox switches on it. */
    harnessId: HarnessId;
    virtualMcpId: string;
    branch: string;
    /** The automation trigger that started the run, if one did. */
    triggerId: string | undefined;
    /** The turn's fence token; with the thread id it names the daemon run. */
    fenceToken: string;
    /** Resolved thinking-slot credential; becomes the sandbox's model env. */
    credential: ClaudeCodeCredential | null;
    /** The run's chunk stream, for out-of-band status chunks (see
     *  `publishRunStatusStage`). Absent on paths that have none. */
    streamBuffer?: RunStatusStreamBuffer;
    /**
     * Set when the caller knows this dispatch continues a turn a previous
     * Studio process started (see `dispatch-run.ts`'s `resumeFromSeq`). A
     * sandbox that dies mid-turn is handled inside this client instead, which
     * supplies its own reason.
     */
    resume?: { reason: string };
    /**
     * This run shares a sandbox with a person: a chat on a Code Agent, where
     * the preview panel and the dev server are the point. Such a pod is
     * provisioned `interactive` (install + dev server, not checkout-only) and
     * is NOT released when the turn ends — the user is still looking at it.
     *
     * A task run is the other case: one headless loop, nobody watching, so it
     * stays checkout-only and its pod is dropped as soon as the run settles.
     * `isPreviewWatched` decides, exceptions included.
     */
    interactive?: boolean;
  }) {
    this.ctx = args.ctx;
    this.harnessId = args.harnessId;
    this.virtualMcpId = args.virtualMcpId;
    this.branch = args.branch;
    this.triggerId = args.triggerId;
    this.fenceToken = args.fenceToken;
    this.credential = args.credential;
    this.resume = args.resume ?? null;
    this.interactive = args.interactive ?? false;
    this.streamBuffer = args.streamBuffer;
  }

  dispatch(input: HarnessStreamInput): AsyncIterable<UIMessageChunk> {
    return this.stream(input);
  }

  /**
   * Where the harness works, and on what.
   *
   * `cwd: "/repo"` normally comes with a repo behind it. The one case it doesn't
   * is a task run dispatched on the bare `thread:<id>` key: that run got its own
   * (repo-less) sandbox precisely so it could clone a repo into this directory
   * mid-run with `TASK_ADD_REPO`, and the daemon creates the directory at boot,
   * so pointing the harness at it up front is honest — and it is the only way
   * the harness ends up standing in the checkout, since its cwd is fixed when
   * the process spawns.
   *
   * A thread with no repo on any OTHER key shares the `ephemeral` sandbox, which
   * has no checkout at all — `cwd: null` stays correct there.
   */
  private async resolveWorkspace(
    threadId: string,
    agent: Promise<VirtualMCPEntity | null>,
  ): Promise<HarnessStreamInput["workspace"]> {
    const repo =
      (await getThreadRepository(this.ctx, threadId)) ??
      (await getCodingAgentProjectMetadata(this.ctx, this.virtualMcpId, agent))
        ?.repository;
    if (!repo) {
      if (this.branch !== threadBranch(threadId)) return { cwd: null };
      // SANDBOX_START clones the agent's repo when the thread has none.
      const agentRepo = (await agent)?.metadata?.repository ?? null;
      return {
        cwd: SANDBOX_REPO_CWD,
        branch: await sandboxGitRef(this.ctx, this.branch, agentRepo),
      };
    }
    return {
      cwd: SANDBOX_REPO_CWD,
      repo: {
        owner: repo.owner,
        name: repo.name,
        linked: Boolean(repo.repositoryId || repo.connectionId),
        url: repo.url,
      },
      // The synthetic sandbox key is not a git ref; the daemon checks out its
      // derived branch, so that is the one the harness is standing on.
      branch: this.branch.startsWith("thread:")
        ? await sandboxGitRef(this.ctx, this.branch, repo)
        : this.branch,
    };
  }

  /**
   * The MCP surfaces one run gets: its own narrow Studio endpoint (`mcp`), plus
   * the agent's own aggregations mounted as servers of their own (`orgMcps`).
   * The rest of the org's connections (behind a flag, see
   * {@link orgMcpConnections}) are granted on the key but NOT mounted: the run
   * reaches them through `CONNECTION_TOOLS_SEARCH` / `CONNECTION_TOOL_CALL` on
   * its Studio endpoint. Mounted, Claude Code announces every tool by name on
   * the first turn — ~90 connections came to ~200k prompt tokens a request.
   *
   * The run reaches Studio with the `decocms` CLI (`studioCli`) on the same
   * key, and the agent's own aggregations are called through it when the key
   * carries `CONNECTION_TOOL_CALL` (see {@link runStudioSurface}).
   *
   * The connections are resolved BEFORE the key is minted, because they are
   * part of its scope: every proxied tool call is authorized as
   * `{ <connectionId>: [<toolName>] }` (see the outbound transport's
   * `AccessControl`), so a key that does not name a connection cannot call
   * anything on it. One credential for all of them — a key per connection would
   * be N live credentials nobody revokes for one run.
   *
   * A connection the proxy cannot reach is still not this method's problem: the
   * harness treats a broken org server as a missing toolset, not a failed run.
   */
  private async mcpForRun(
    access: RunAccess,
    threadId: string,
    dispatcherUserId: string,
    agent: Promise<VirtualMCPEntity | null>,
    threadRead: Promise<Thread | null>,
    settingsRead: Promise<OrganizationSettings | null>,
  ): Promise<
    Pick<HarnessStreamInputWire, "mcp" | "orgMcps" | "studioCli"> & {
      /** Who the model is in this chat; null for a run that is not one. */
      identity: string | null;
    }
  > {
    const organization = access.host;
    const [{ candidates, homeChat }, authority, thread, ownAgent, settings] =
      await Promise.all([
        this.orgMcpConnections(
          organization,
          dispatcherUserId,
          agent,
          settingsRead,
          threadRead,
        ),
        dispatcherAuthority(this.ctx.db, organization.id, dispatcherUserId),
        threadRead,
        agent,
        settingsRead,
      ]);
    // A Blocks v8 project's run also reaches the editor's `edit_open_draft`
    // (see blocksV8EditorConnection), only as far as the dispatcher may. Not on
    // a turn the board started: the tool leaves the change to the editor open
    // beside the chat, and with none there the change would be lost.
    const editor = this.ctx.metadata?.runMetadata?.taskBoardItemId
      ? null
      : await this.blocksV8Editor(ownAgent, organization.id);
    const runCandidates =
      editor && !candidates.some((c) => c.id === editor.id)
        ? [...candidates, editor]
        : candidates;
    const dispatcherGrants = connectionGrantsFor({
      ...authority,
      connectionIds: runCandidates.map((connection) => connection.id),
    });
    const grants = editor
      ? narrowEditorGrant(dispatcherGrants, editor.id)
      : dispatcherGrants;
    const connections = runCandidates.filter(
      (connection) => connection.id in grants,
    );
    const selfTools = selfToolGrantsFor({
      ...authority,
      toolNames: [
        ...resolveThreadToolNames(thread),
        ...(this.harnessId === "codex" ? ["CODEX_SUBSCRIPTION_SYNC"] : []),
      ],
      runScoped: resolveRunScopedToolNames(thread),
    });
    const cmsKeys = cmsKeyGrantsFor({
      ...authority,
      keys: resolveRunCmsKeys(thread),
    });
    const orgFsKeys = selfToolGrantsFor({
      ...authority,
      toolNames: resolveRunOrgFsKeys(thread),
      runScoped: new Set(),
    });
    const key = runKeyRequest({
      access,
      threadId,
      /**
       * Exactly what this run mounts, never a wildcard. `self` (the resource
       * key management tools are checked under) comes from the same resolver
       * the endpoint uses, so key and server never name different surfaces —
       * a Jira run once served `JIRA_COMMENT_ADD` its key did not authorize —
       * then narrowed to what the dispatcher may call themselves. The CMS
       * and org-fs keys are HTTP resource keys, not tools, so they go on the
       * key only.
       */
      toolNames: [...selfTools, ...cmsKeys, ...orgFsKeys],
      grants,
      runMetadata: orgFlagEnabled(settings?.flags, "sandbox_run_metadata")
        ? this.ctx.metadata?.runMetadata
        : undefined,
    });
    const mcp = await mintMcpEndpoint(
      this.ctx,
      this.virtualMcpId,
      key.organization,
      key.apiKeyName,
      key.target,
      key.threadId,
      key.permissions,
      key.runMetadata,
    );
    const ownIds = new Set(
      (ownAgent?.connections ?? []).map(
        (aggregation) => aggregation.connection_id,
      ),
    );
    const { mounted, studioCli, servers } = runSurfaceFor({
      access,
      key: mcp,
      publicUrl: getPublicUrl(),
      selfTools,
      connections,
      ownIds,
      projectMetadata: ownAgent?.metadata,
    });
    const who = resolveRunIdentity({
      organization,
      agentId: this.virtualMcpId,
      agent: ownAgent,
      runClass: this.ctx.metadata?.runMetadata?.[RUN_CLASS_METADATA_KEY],
      thread,
      homeChat,
      connections,
      // The editor's `edit_open_draft` is the project's own tool on a Blocks
      // v8 site: say it is there and reached through Studio.
      ownIds: editor ? new Set([...ownIds, editor.id]) : ownIds,
      mountedIds: new Set(mounted.map((connection) => connection.id)),
      selfTools,
    });
    const identity = who ? runIdentityParagraph(who) : null;
    const cli = studioCli ? { studioCli } : {};
    if (servers.length === 0) {
      return { mcp, ...cli, identity };
    }
    const orgMcps = (
      await Promise.all(
        servers.map((server, i) => this.directMount(server, mounted[i]!)),
      )
    ).filter((server) => server !== null);
    console.log(
      `[${SANDBOX_HOSTED_HARNESS}] org mcps: ${
        orgMcps.map((server) => server.name).join(" ") || "none"
      }${
        candidates.length === connections.length
          ? ""
          : ` (${candidates.length - connections.length} withheld — the ` +
            `dispatching user has no grant for them)`
      }`,
    );
    return { mcp, orgMcps, ...cli, identity };
  }

  /**
   * Whose Claude Code memory this run uses, if any (see `resolveRunMemory`).
   * Only Claude Code has one; Codex gets no field.
   */
  private async memoryForRun(
    userId: string,
    threadRead: Promise<Thread | null>,
    settingsRead: Promise<OrganizationSettings | null>,
  ): Promise<Pick<HarnessStreamInputWire, "memory">> {
    if (this.harnessId === "codex") return {};
    const [thread, settings] = await Promise.all([threadRead, settingsRead]);
    const memory = resolveRunMemory({
      enabled: orgFlagEnabled(settings?.flags, "sandbox_chat_user_memory"),
      orgFsMounted: !getSettings().orgFsMountsDisabled,
      userId,
      thread,
    });
    return memory ? { memory } : {};
  }

  /**
   * A sandbox sign-in server is called straight from the sandbox with the
   * connection's token, refreshed here; Claude Code skips its own OAuth when
   * the config carries an Authorization header. Without a usable token it is
   * left out, and the connection shows as needing sign-in.
   */
  private async directMount(
    server: { name: string; url: string; headers: Record<string, string> },
    connection: ConnectionEntity,
  ) {
    const url = connection.connection_url;
    if (!url || !signsInFromSandbox(url)) return server;
    const token = await getValidDownstreamAccessToken({
      connectionId: connection.id,
      connectionUrl: url,
      tokenStorage: new DownstreamTokenStorage(this.ctx.db, this.ctx.vault),
    }).catch(() => null);
    if (!token?.accessToken) {
      console.warn(
        `[${SANDBOX_HOSTED_HARNESS}] ${server.name}: no usable token (${token?.state ?? "lookup failed"}), not mounted`,
      );
      return null;
    }
    return {
      name: server.name,
      url,
      headers: { Authorization: `Bearer ${token.accessToken}` },
    };
  }

  /**
   * The org's deco Editor connection when the run's project is Blocks v8 and
   * the connection exists; null otherwise, and when the lookup fails (the run
   * then keeps the connections it had without this).
   */
  private async blocksV8Editor(
    agent: VirtualMCPEntity | null,
    organizationId: string,
  ): Promise<ConnectionEntity | null> {
    const entry = agent
      ? blocksV8EditorConnection({ ...agent, connections: [] })
      : null;
    if (!entry || agent?.organization_id !== organizationId) return null;
    const editor = await this.ctx.storage.connections
      .findById(entry.connection_id, organizationId)
      .catch(() => null);
    return editor?.status === "active" ? editor : null;
  }

  /** This run's {@link runConnectionCandidates}, read from storage. */
  private orgMcpConnections(
    organization: { id: string; slug?: string },
    dispatcherUserId: string,
    agentRead: Promise<VirtualMCPEntity | null>,
    settingsRead: Promise<OrganizationSettings | null>,
    threadRead: Promise<HomeChatThread | null>,
  ): Promise<{ candidates: ConnectionEntity[]; homeChat: boolean }> {
    return runConnectionCandidates({
      organization,
      agentId: this.virtualMcpId,
      runClass: this.ctx.metadata?.runMetadata?.[RUN_CLASS_METADATA_KEY],
      agentRead,
      settingsRead,
      threadRead,
      // `list` excludes VIRTUAL connections (agents, not MCP servers) by default.
      listConnections: async () =>
        (await this.ctx.storage.connections.list(organization.id)).items,
      linkedTaskIds: (threadId) =>
        this.ctx.storage.taskBoard.linkedTaskIds(threadId, organization.id),
      isDexDmRun: (automationId) =>
        isDexDmRun(this.ctx.db, {
          organizationId: organization.id,
          userId: dispatcherUserId,
          triggerId: this.triggerId,
          automationId,
        }),
    });
  }

  private async *stream(
    input: HarnessStreamInput,
  ): AsyncIterable<UIMessageChunk> {
    markTurn(input.threadId, "sandbox-client");
    if (!this.credential) {
      throw new Error(
        `the ${SANDBOX_HOSTED_HARNESS} harness needs a resolved model credential; ` +
          `this run has none (check the agent's thinking model)`,
      );
    }
    // Fail on an unusable provider BEFORE provisioning a pod: the alternative
    // is a booted sandbox that dies on an opaque model error minutes later.
    const modelEnv =
      this.harnessId === "codex"
        ? codexEnvFromCredential(this.credential, input.models.thinking.id)
        : claudeCodeEnvForRun(
            this.credential,
            this.ctx.metadata?.runMetadata,
            input.models.thinking.id,
          );
    if (this.harnessId !== "codex") {
      Object.assign(modelEnv, {
        STUDIO_CODEX_AUTH_JSON: null,
        CODEX_API_KEY: null,
        OPENAI_API_KEY: null,
        OPENAI_BASE_URL: null,
        CODEX_ACCESS_TOKEN: null,
        CODEX_MODEL: null,
      });
    }
    if (!this.ctx.organization) {
      throw new Error(
        `the ${SANDBOX_HOSTED_HARNESS} harness needs an organization on the context ` +
          `to mint its MCP endpoint; this run has none`,
      );
    }
    const access = runAccessFor({
      organization: this.ctx.organization,
      runClass: this.ctx.metadata?.runMetadata?.[RUN_CLASS_METADATA_KEY],
      threadId: input.threadId,
    });

    // Resolved before the pod exists; model credential wins — see `mergeRunEnv`.
    const runEnv = mergeRunEnv(await resolveOrgRunEnv(this.ctx), modelEnv);

    const provider = await getAgentSandboxProvider(this.ctx);
    // One read for both the agent's attached tools and the repo its sandbox
    // clones. Never throws the run: the synthetic super-agent has no row, and an
    // unreadable one only costs this run its agent-attached tools.
    const agent = this.ctx.storage.virtualMcps
      .findById(this.virtualMcpId)
      .catch(() => null);
    // Read once: the thread and the org's flags shape both the MCP surface and the memory.
    const threadRead = this.ctx.storage.threads.get(input.threadId);
    const settingsRead = this.ctx.storage.organizationSettings.get(
      access.host.id,
    );
    const { identity, ...studioSurface } = await this.mcpForRun(
      access,
      input.threadId,
      input.user.id,
      agent,
      threadRead,
      settingsRead,
    );
    const wireInput = {
      ...input,
      // Hosted Decopilot's in-process client ignores `mcp` and gets the
      // sentinel `{url: "", ...}`. This harness is a real MCP client in
      // another process, so it needs a real endpoint — without one the
      // daemon rejects the envelope outright, and the org's tools (moving
      // the task on the board, for one) would be unreachable anyway.
      //
      // The thread surface, NOT the agent's own: super-agent task runs
      // dispatch as Decopilot, which by design aggregates no connections
      // (`storage/virtual.ts` findById returns `connections: []`) — hosted
      // Decopilot gets TASK_BOARD_* as built-ins instead. This harness is an
      // out-of-process MCP client with no built-ins, so pointing it at the
      // agent's virtual MCP yielded `connected` with zero tools.
      //
      // Scoped to this run (thread id in the path) and narrow: the task-board
      // tools plus `TASK_ADD_REPO`. It used to be `/mcp/self` — every management
      // tool Studio has, ~200 of them, for the two this harness calls.
      //
      // The org's own MCP connections come alongside it (`orgMcps`), behind
      // the `coding_agent_org_mcps` flag — see `mcpForRun`.
      ...studioSurface,
      ...(await this.memoryForRun(input.user.id, threadRead, settingsRead)),
      // Hosted Decopilot mounts no working directory; this harness edits the
      // checkout the daemon prepared.
      workspace: await this.resolveWorkspace(input.threadId, agent),
      // The run takes messages while it works (see `live-messages.ts`).
      liveMessages: true,
    };
    markTurn(input.threadId, "mcp-and-workspace-resolved");

    // One daemon run per TURN: a re-dispatch of the same turn (continuation, DBOS
    // recovery) keeps the fence, so it reattaches or takes over (the daemon's
    // `Registry.claim`), while the next turn never reattaches to a stopped one or
    // hits the tombstone `DELETE /_sandbox/runs/:runId` leaves behind.
    const runId = daemonRunId(input.threadId, this.fenceToken);
    const { ctx, harnessId, virtualMcpId, branch, interactive, streamBuffer } =
      this;
    const credentialProviderId = this.credential.providerId;

    // Provisioning is re-done per attempt on purpose. On the continuation path
    // the pod is gone, and `ensureSandbox` + `pushSandboxEnv` are what put a
    // replacement behind the same handle: the ensure clones the branch the dying
    // daemon pushed on its way out, and the env push is not optional either —
    // the model credential lives in the daemon's own config, which a fresh pod
    // boots without.
    // The last handle a dispatch attempt actually ran on, so the release below
    // targets the pod that survived the continuation rather than one already
    // replaced. Written per attempt; read once, after the run settles.
    let lastHandle: string | null = null;
    let recovered: Sandbox["recovered"];
    // Which kind of pod this attempt bound, known only once `ensureSandbox`
    // returns — see `sandboxStateInstruction`. Re-read per attempt: a
    // continuation lands on a replacement pod, which may be the other kind.
    let warmPoolAdopted = false;
    let detached = false;
    // Only this org's project: the same check `blocksV8Editor` makes.
    const ownAgent = await agent;
    const projectMetadata =
      ownAgent?.organization_id === access.host.id
        ? ownAgent.metadata
        : undefined;
    const dispatchOnce = (
      resume: { reason: string } | null,
      revalidate: boolean,
      recover: EnsureOptions["recover"],
      reattach: boolean,
      attempt: DispatchAttempt,
    ): AsyncIterable<UIMessageChunk> =>
      (async function* () {
        recovered = undefined;
        const sandbox = await ensureSandbox(
          {
            virtualMcpId,
            branch,
            // Headless loop, no preview — unless someone is watching it.
            purpose: interactive ? "interactive" : "harness-run",
            // A continuation lost this sandbox; its claim surviving proves nothing.
            revalidate,
            recover,
            // The longest silence in the run: pod boot, clone, and
            // (interactive) install. The chat has no per-thread stream here, so
            // this rides the org `/watch`. Only on a cold start — an
            // interactive agent keeps its pod between turns, and announcing a
            // boot on every message made a warm resume look like a re-boot.
            onBound: (info) => {
              warmPoolAdopted = info.warmPoolAdopted;
              recovered = info.recovered;
            },
            onColdStart: () => {
              markTurn(runId, "cold-start");
              return publishRunStatusStage({
                streamBuffer,
                harnessId,
                taskId: runId,
                stage: "starting-sandbox",
              });
            },
          },
          ctx,
        );
        markTurn(runId, "sandbox-bound", { warmPoolAdopted });
        lastHandle = sandbox.sandboxHandle;
        // The daemon deep-merges its config, so re-running on an already-claimed
        // sandbox just rotates the credential.
        // A rebound daemon may have booted without the env the cache says it has.
        // So may one a re-attach probe reached: the proxy resurrects a pod it
        // cannot reach, behind the same handle.
        if (revalidate || reattach)
          await pushSandboxEnv(provider, sandbox.sandboxHandle, runEnv);
        else await pushEnvIfChanged(provider, sandbox, runEnv);
        markTurn(runId, "env-pushed");
        if (attempt.signal.aborted) return;
        // Assembled HERE, not at enqueue: the prompt is written before a pod
        // exists, and which kind this run gets is decided by the claim above.
        const boundInput = {
          ...wireInput,
          agent: {
            ...wireInput.agent,
            instructions: [
              // First: it is who the agent's own instructions are addressed to.
              identity,
              wireInput.agent.instructions,
              sandboxContextInstruction({
                warmPoolAdopted,
                workspace: wireInput.workspace,
                interactive,
                projectMetadata,
              }),
              recovered === "replaced" && REPLACED_SANDBOX_INSTRUCTION,
              orgOutputFallbackInstruction(input.threadId),
            ]
              .filter(Boolean)
              .join("\n\n"),
          },
        };
        const stopGitRotation = rotateGitCredentialWhileRunning(
          ctx,
          provider,
          sandbox.sandboxHandle,
          input.threadId,
          projectMetadata?.repository,
        );
        try {
          yield* withModelMetadata(
            withRunContext(
              dispatchToDaemon({
                provider,
                handle: sandbox.sandboxHandle,
                harnessId,
                input: resume ? { ...boundInput, resume } : boundInput,
                runId,
                signal: input.signal
                  ? AbortSignal.any([input.signal, attempt.signal])
                  : attempt.signal,
                onRead: attempt.onRead,
              }),
              harnessRunContextRejection,
            ),
            // A continuation's `start` is dropped downstream, so don't re-stamp it.
            resume
              ? null
              : (modelEnv.CODEX_MODEL ?? modelEnv.CLAUDE_CODE_MODEL),
            credentialProviderId,
          );
        } finally {
          stopGitRotation();
        }
      })();

    try {
      yield* dispatchWithContinuation({
        runId,
        resume: this.resume,
        aborted: () => input.signal?.aborted === true,
        dispatchOnce,
        lastHandle: () => lastHandle,
        recovered: () => recovered,
        releaseLostStream: async () =>
          lastHandle !== null &&
          daemonHoldsRun(await detachDaemonRun(provider, lastHandle, runId)),
        describeTermination: async (handle) =>
          handle === null
            ? null
            : describeTermination(await provider.lastTermination(handle)),
        cancelRun: () =>
          lastHandle
            ? cancelDaemonRun(provider, lastHandle, runId)
            : Promise.resolve(),
        onUnreachable: () =>
          void publishRunStatusStage({
            streamBuffer,
            harnessId,
            taskId: runId,
            stage: "sandbox-offline",
          }),
      });
    } catch (err) {
      detached = err instanceof RunDetachedError;
      throw err;
    } finally {
      // Losing the client only detaches the daemon's run, so a stop has to be said.
      if (
        lastHandle &&
        input.signal?.aborted &&
        input.signal.reason !== POD_SHUTDOWN_ABORT_REASON
      ) {
        await cancelDaemonRun(provider, lastHandle, runId);
      }
      // The run is over — cleanly, failed, or aborted. This pod is `cloneOnly`:
      // one agent loop, no dev server, nothing serving a preview URL. Left
      // alone it idles to the 15-min claim TTL, which for a 100s run is most of
      // its billed life. Bring shutdown forward instead.
      //
      // In `finally` on purpose: a failed or cancelled run's pod is exactly as
      // useless as a successful one's. `releaseAfter` only ever moves shutdown
      // earlier and swallows its own errors, so this cannot fail a run or cut
      // short a sandbox another turn just extended.
      if (
        lastHandle &&
        !detached &&
        !this.interactive &&
        getSettings().sandboxReleaseOnRunEndEnabled
      ) {
        await provider
          .releaseAfter(lastHandle, getSettings().sandboxReleaseGraceMs)
          .catch(() => {});
      }
    }
  }
}

/**
 * Dispatch a turn, continuing it on a replacement sandbox if the one running it
 * disappears. The policy, with the provisioning injected as `dispatchOnce` so it
 * is a unit.
 *
 * Two things make a continuation safe to splice into a run that is already
 * streaming:
 *
 *  - Only `SandboxUnreachableError` is retried. A harness that crashed reported a
 *    terminal, and re-running the model on it would bill a second full turn for a
 *    failure that will repeat.
 *  - The continuation's own `start` chunk is dropped. `start` RENAMES the message
 *    being folded (AI SDK `processUIMessageStream` assigns `state.message.id`),
 *    so forwarding a second one re-ids a message the projector has already
 *    written parts for. The first `start` of the run wins — but if the interrupted
 *    attempt died before sending one, the continuation's IS the first and passes,
 *    or the run's message never opens at all.
 *
 * What it does NOT do is re-run the task: `resume` tells the harness its own
 * context is gone but the work is in the checkout, so it continues from there.
 *
 * A lost STREAM is tried as a re-attach first (`releaseLostStream`): when the
 * daemon still answers, the run is most likely still going in it, so the next
 * dispatch of the same runId re-attaches to it on the same sandbox — no ensure
 * revalidation, no restart — and replays what the daemon buffered. Re-attaches
 * have their own budget and spend none of the continuation's; only once they
 * fail does the loss count as an attempt without progress.
 */
/** What `dispatchWithContinuation` hands each dispatch attempt. */
interface DispatchAttempt {
  /** Aborted once the run gave up on this attempt: it must not dispatch then. */
  signal: AbortSignal;
  /** Call on every byte from the daemon, keepalives included. */
  onRead: () => void;
}

export async function* dispatchWithContinuation(args: {
  runId: string;
  /** Set when the CALLER already knows this run is a continuation. */
  resume: { reason: string } | null;
  /** True when the consumer asked us to stop — never something to route around. */
  aborted: () => boolean;
  dispatchOnce: (
    resume: { reason: string } | null,
    revalidate: boolean,
    recover: EnsureOptions["recover"],
    /** Re-attach to the daemon's run on the sandbox that just lost the stream. */
    reattach: boolean,
    attempt: DispatchAttempt,
  ) => AsyncIterable<UIMessageChunk>;
  /**
   * Ask the daemon behind the failed attempt to let go of the lost stream, so
   * the next dispatch re-attaches instead of taking the run over. True when the
   * daemon answered — the pod is up — false when it could not be reached.
   * Absent: every lost stream goes straight to the continuation path.
   */
  releaseLostStream?: () => Promise<boolean>;
  /** Consecutive re-attaches without progress allowed. */
  maxReattaches?: number;
  /** Re-attaches allowed in total. */
  maxTotalReattaches?: number;
  /**
   * Ask the infrastructure why the sandbox went away, once it has. Answers the
   * question the broken stream cannot: an OOM kill leaves no trace in the
   * daemon's output, so without this both the agent and the user are told only
   * that the pod "stopped answering" — and a run that OOMs twice reads as a
   * flaky network instead of a sandbox too small for the work.
   *
   * Best-effort: null (or a throw) degrades to the unqualified message.
   */
  describeTermination?: (handle: string | null) => Promise<string | null>;
  /** The handle the failed attempt ran on, for `describeTermination`. */
  lastHandle?: () => string | null;
  /** What the failed attempt's ensure did about the silence before it. */
  recovered?: () => Sandbox["recovered"];
  /** Consecutive no-progress dispatches allowed. */
  maxAttempts?: number;
  /** Dispatches allowed in total, progress or not. */
  maxTotalAttempts?: number;
  /**
   * Stop the run on the sandbox when the turn gives up on it, so a sandbox that
   * comes back does not keep working on a turn that already failed. Not before
   * a continuation: the run's tombstone would refuse its own re-dispatch, and
   * the takeover (restart) or the detached VM (replace) already leave one writer.
   */
  cancelRun?: () => Promise<void>;
  /** The sandbox stopped answering and the run is waiting for it. Best-effort. */
  onUnreachable?: () => void;
}): AsyncIterable<UIMessageChunk> {
  const maxAttempts = args.maxAttempts ?? MAX_DISPATCH_ATTEMPTS;
  const maxTotalAttempts = args.maxTotalAttempts ?? MAX_TOTAL_DISPATCH_ATTEMPTS;
  const maxReattaches = args.maxReattaches ?? MAX_REATTACHES;
  const maxTotalReattaches = args.maxTotalReattaches ?? MAX_TOTAL_REATTACHES;
  let resume = args.resume;
  let forwardedStart = resume !== null;
  /** Consecutive failures whose dispatch streamed nothing. */
  let stalled = 0;
  let recover: EnsureOptions["recover"];
  /** Consecutive re-attaches that streamed nothing, and all of them. */
  let reattachesInARow = 0;
  let reattaches = 0;
  let reattach = false;
  /** After a silence, while the run re-attaches: when it gives up on the sandbox. */
  let giveUpBy: number | null = null;
  let silence = "";
  let silentTries = 0;

  // `attempt` counts provisioning dispatches only; a re-attach is not one.
  for (let attempt = 1; ; ) {
    let progressed = false;
    const startedAt = Date.now();
    const giveUp = new AbortController();
    const read = Promise.withResolvers<void>();
    let heard = false;
    const chunks = args.dispatchOnce(
      resume,
      !reattach && (attempt > 1 || args.resume !== null),
      reattach ? undefined : recover,
      reattach,
      {
        signal: giveUp.signal,
        onRead: () => {
          heard = true;
          read.resolve();
        },
      },
    );
    try {
      for await (const chunk of giveUpBy === null
        ? chunks
        : aliveBy(chunks, read.promise, giveUpBy, giveUp)) {
        progressed = true;
        if ((chunk as { type?: string }).type === "start") {
          if (forwardedStart) continue;
          forwardedStart = true;
        }
        yield chunk;
      }
      return;
    } catch (caught) {
      let err = caught;
      if (args.aborted()) throw err;
      if (progressed) reattachesInARow = 0;
      // The re-attach reached the sandbox: whatever comes next is a new loss.
      if (progressed || heard) giveUpBy = null;
      // Silence from a daemon that advertised its keepalive: re-attach to the
      // same sandbox with backoff, which keeps its uncommitted work. Past
      // `SILENT_BUDGET_MS`, the continuation below restarts or replaces it.
      if (
        err instanceof SandboxUnreachableError &&
        (giveUpBy !== null || err.giveUpBy !== undefined)
      ) {
        if (giveUpBy === null) {
          giveUpBy = err.giveUpBy ?? Date.now();
          silence = err.reason;
          silentTries = 0;
          args.onUnreachable?.();
        }
        let released = false;
        while (!released && Date.now() < giveUpBy) {
          await sleep(
            Math.min(reattachBackoffMs(silentTries++), giveUpBy - Date.now()),
          );
          if (args.aborted()) throw err;
          released =
            args.releaseLostStream !== undefined &&
            (await within(giveUpBy - Date.now(), args.releaseLostStream()));
        }
        if (released && Date.now() < giveUpBy) {
          console.warn(
            "[sandbox-dispatch] stream silent but the daemon answers; re-attaching",
            {
              runId: args.runId,
              attempt,
              tries: silentTries,
              reason: err.message,
            },
          );
          if (forwardedStart) {
            resume = { reason: resumeReason(err.message, null) };
          }
          reattach = true;
          continue;
        }
        giveUpBy = null;
        err = new SandboxUnreachableError(
          "the sandbox stopped answering, so it may have lost its network access",
          silence,
          {
            silentSince:
              err instanceof SandboxUnreachableError
                ? (err.silentSince ?? startedAt)
                : startedAt,
            recoverWith: "restart",
          },
        );
      }
      if (
        err instanceof SandboxUnreachableError &&
        err.streamLost &&
        args.releaseLostStream &&
        reattachesInARow < maxReattaches &&
        reattaches < maxTotalReattaches &&
        (await args.releaseLostStream().catch(() => false))
      ) {
        reattachesInARow++;
        reattaches++;
        if (progressed) stalled = 0;
        console.warn(
          "[sandbox-dispatch] stream lost but the daemon answers; re-attaching",
          {
            runId: args.runId,
            attempt,
            reattach: reattaches,
            progressed,
            reason: err.message,
          },
        );
        // Ignored when the daemon re-attaches. Read only if it no longer has
        // the run and starts it fresh, which is then a continuation.
        if (forwardedStart) {
          resume = { reason: resumeReason(err.message, null) };
        }
        reattach = true;
        continue;
      }
      reattach = false;
      stalled = progressed ? 0 : stalled + 1;
      const silentSince =
        err instanceof SandboxUnreachableError ? err.silentSince : undefined;
      // Restarting the sandbox did not help, so a new one gets an attempt of
      // its own. Only a provider that restarts reports it.
      const replace =
        (err instanceof SandboxUnreachableError &&
          err.recoverWith === "replace") ||
        (!progressed && args.recovered?.() === "restarted");
      // A silent stream, or an attempt that never got a stream at all — a VM
      // still waking times out the env push, then goes silent on the next
      // dispatch. Without the restart there, the no-progress budget ran out
      // before the restart was ever tried. A stream that BROKE proves the
      // sandbox answered, so it gets no restart. Since when the sandbox has
      // been failing us: the silence, or the start of the failed attempt.
      const neverStreamed =
        !progressed &&
        err instanceof SandboxUnreachableError &&
        !err.streamLost;
      recover =
        silentSince === undefined && !neverStreamed
          ? undefined
          : {
              step: replace ? "replace" : "restart",
              silentSince: silentSince ?? startedAt,
            };
      const infra =
        err instanceof SandboxUnreachableError
          ? ((await args
              .describeTermination?.(args.lastHandle?.() ?? null)
              .catch(() => null)) ?? null)
          : null;
      if (
        isRunSuperseded(err) ||
        !(err instanceof SandboxUnreachableError) ||
        (stalled >= maxAttempts && !replace) ||
        attempt >= maxTotalAttempts
      ) {
        // Out of attempts — this message is the run's error terminal, what the user reads.
        if (err instanceof SandboxUnreachableError) {
          // A sandbox that comes back must not keep working on a failed turn.
          // Not awaited: an unreachable daemon would hold the failure for the
          // DELETE's whole timeout. It never throws.
          void args.cancelRun?.();
        }
        if (infra && err instanceof SandboxUnreachableError) {
          throw new SandboxUnreachableError(err.reason, infra);
        }
        throw err;
      }
      console.warn("[sandbox-dispatch] sandbox lost mid-run; continuing", {
        runId: args.runId,
        attempt,
        progressed,
        reason: err.message,
        termination: infra,
      });
      // A stale binding can fail before the harness starts. Preserve its saved
      // conversation instead of treating an unstarted turn as interrupted.
      if (forwardedStart) {
        resume = { reason: resumeReason(err.message, infra) };
      }
      attempt++;
    }
  }
}

/** `call`'s answer, or false once `ms` pass first. */
async function within(ms: number, call: Promise<boolean>): Promise<boolean> {
  const timer = new AbortController();
  try {
    return await Promise.race([
      call.catch(() => false),
      sleep(Math.max(0, ms), { signal: timer.signal }).then(() => false),
    ]);
  } finally {
    timer.abort();
  }
}

/**
 * `chunks`, unless `deadline` passes before the daemon sends a byte (`read`)
 * or a chunk: then the attempt is abandoned through `giveUp` and this throws.
 * Its ensure cannot be interrupted and may finish later; `giveUp` keeps it from
 * dispatching then.
 */
async function* aliveBy(
  chunks: AsyncIterable<UIMessageChunk>,
  read: Promise<void>,
  deadline: number,
  giveUp: AbortController,
): AsyncIterable<UIMessageChunk> {
  const it = chunks[Symbol.asyncIterator]();
  const next = it.next();
  const timer = new AbortController();
  let first: IteratorResult<UIMessageChunk> | "read" | "expired";
  try {
    first = await Promise.race([
      next,
      read.then(() => "read" as const),
      sleep(Math.max(0, deadline - Date.now()), {
        signal: timer.signal,
      }).then(() => "expired" as const),
    ]);
  } finally {
    timer.abort();
  }
  if (first === "expired") {
    giveUp.abort();
    void Promise.resolve(it.return?.()).catch(() => {});
    throw new SandboxUnreachableError("the sandbox did not answer in time");
  }
  if (first === "read") first = await next;
  if (first.done) return;
  yield first.value;
  yield* { [Symbol.asyncIterator]: () => it };
}

/** Whatever the turn had done: an earlier turn's unpushed work is gone too. */
const REPLACED_SANDBOX_INSTRUCTION =
  "Your previous sandbox stopped responding and was REPLACED by a new one, " +
  "which has only what had been pushed to git. Files and edits that were not " +
  "pushed, yours or the user's, may be missing. Check the checkout rather than " +
  "trusting your memory of them, and tell the user this happened.";

/**
 * What the harness is told about the pod it is running in — the one fact about
 * this sandbox no model can cheaply work out for itself.
 *
 * Since the tenant warm pool started serving task runs, the two possible
 * sandboxes are opposites: an adopted pool pod is cloned, installed and already
 * serving, while a cold pod is a bare checkout with nothing installed. The
 * dispatch prompt used to ASSERT one of them, and both assertions have shipped
 * and both were wrong half the time — the "the dev server hot-reloads" version
 * had runs polling a port nothing listened on for minutes, guessing `sleep 90`,
 * and starting a second server on top of the first.
 *
 * Studio decides which pod the run gets, so Studio states it. Deliberately not
 * "check whether a dev server is running": making the model find out costs it
 * turns to learn something already known here, and a wrong guess is expensive
 * in both directions.
 *
 * Both texts describe a checkout, so a run with no repository gets neither: it
 * is told there is none, that only the organization filesystem outlives the
 * sandbox, and, when it stands in the directory a repository is cloned into,
 * how to attach one. Told it had a checkout, such runs went looking for it,
 * then cloned from the shell with a token in the command. A warm pod is always
 * a repository's pod, so it keeps the warm text whatever the workspace says.
 *
 * Exported for the unit test — it is the whole contract.
 */
export function sandboxStateInstruction(
  warmPoolAdopted: boolean,
  workspace: HarnessStreamInput["workspace"],
): string {
  if (warmPoolAdopted) {
    return (
      "Your sandbox is WARM: the repository is cloned, its dependencies are " +
      "already installed, and the dev server is already running and " +
      "hot-reloading your edits. Do not install anything and do not start a " +
      "second server — find the running one's port (`ss -ltnp`) and use it."
    );
  }
  if (workspace.cwd !== null && workspace.repo) {
    return (
      "Your sandbox is a bare CHECKOUT: nothing is installed and no dev server " +
      "is running. Usually you don't need one — read the code path end to " +
      "end, run the repo's tests, `curl` the LIVE site. If you must see your " +
      "change rendered, install and start the server ONCE in the background " +
      "and poll until it answers; it is a cold start, so expect minutes."
    );
  }
  const inCheckoutDir = workspace.cwd !== null;
  return [
    "No repository is attached to this run.",
    inCheckoutDir
      ? "Your working directory holds no code; you can still write and run code in it."
      : null,
    `What you write outside \`${SANDBOX_ORG_ROOT}/\` is deleted with the sandbox ` +
      "once it sits idle, so save what the person should keep under " +
      `\`${SANDBOX_ORG_ROOT}/output/\`.`,
    inCheckoutDir
      ? "The organization's GitHub and GitLab access lives in its repositories, " +
        "not in a connection. For anything about one of them (code, issues, " +
        "pull requests), call " +
        `${studioTool("TASK_ADD_REPO")} (with no arguments it lists them): it ` +
        "clones the repository into your working directory and authenticates " +
        "`git` and the provider's CLI (`gh` or `glab`), which have no login " +
        "before that. Never clone with an access token typed into a command."
      : null,
  ]
    .filter(Boolean)
    .join(" ");
}

/**
 * What the run is told about its sandbox. A coding session the person watches
 * (`interactive`) in an "Editor v8" project gets
 * {@link siteEditorSessionInstructions} instead of {@link sandboxStateInstruction}:
 * its pod is provisioned with the dev server running, which the Site Editor
 * previews, so the cold "bare CHECKOUT ... start the server" text would send it
 * to start a second one. A thread-bound sandbox (`thread:` key) names no draft
 * (`siteEditorDraftName`) and keeps the state text. Exported for the unit test.
 */
export function sandboxContextInstruction(args: {
  warmPoolAdopted: boolean;
  workspace: HarnessStreamInput["workspace"];
  interactive: boolean;
  projectMetadata: object | null | undefined;
}): string {
  const { workspace } = args;
  const siteEditor =
    args.interactive &&
    isEditorV8Project(args.projectMetadata) &&
    workspace.cwd !== null &&
    workspace.repo
      ? siteEditorSessionInstructions(workspace.branch)
      : null;
  return siteEditor ?? sandboxStateInstruction(args.warmPoolAdopted, workspace);
}

/**
 * Where a run saves what it wants to show when the daemon couldn't link its
 * `output` folder. That link is per run and best-effort; without it, runs used
 * to fall back to `/tmp`, which dies with the pod, or to the shared root of the
 * outputs mount, where runs overwrite each other. The mount path below is the
 * same folder the link would have pointed at, and task comments render it.
 */
export function orgOutputFallbackInstruction(threadId: string): string {
  // A mount point the run creates holds local files, and rclone won't mount over them.
  const outputs = orgFsSandboxPath("outputs", "");
  return (
    `If \`${SANDBOX_ORG_ROOT}/output\` does not exist in this sandbox but \`${outputs}\` does, ` +
    "save the files you want to show (screenshots, exports) under " +
    `\`${orgFsSandboxPath("outputs", threadId)}/\` instead and reference that path: it is ` +
    `the same folder. Never create \`${outputs}\` yourself, and never use \`/tmp\` ` +
    "for these files — nothing there reaches the task or the chat."
  );
}

/**
 * What the harness is told about the sandbox it lost. `infra` is the
 * infrastructure's verdict when we have one (an OOM kill, typically).
 *
 * The instructions are the point: the continuation runs in a pod that has the
 * branch but not the transcript, so left to itself a model either re-runs the
 * work that just died — reproducing the kill — or reports success from memory
 * of edits that were never pushed.
 */
function resumeReason(errorMessage: string, infra: string | null): string {
  const lost = `the sandbox running the previous attempt stopped answering (${errorMessage})`;
  if (!infra) return lost;
  return (
    `${lost}. ${infra}. A replacement sandbox has been started from the last state pushed to the branch. ` +
    `Tell the user this happened, re-read the files you had been editing rather than trusting your memory of them, ` +
    `and if a step needs more memory than the sandbox has, split it instead of repeating what was killed`
  );
}

/**
 * The kubelet's verdict as one sentence for a prompt, a log line, and a thread
 * error — the same text for all three, because an OOM the agent is told about
 * and the user is not is how "it just stopped" survived in prod.
 *
 * Null for a stop that carries no information beyond the broken stream we
 * already reported (a graceful shutdown, a pod already gone).
 *
 * An eviction used to be in that list and should not have been: it is the most
 * actionable stop there is, because the kubelet says which resource ran out.
 * Silently swallowing it is how 41 pods evicted for filling `/tmp` in one
 * afternoon produced nothing but a generic "the sandbox went away", on runs
 * that then retried onto fresh pods and filled it again.
 */
export function describeTermination(
  termination: PodTermination | null,
): string | null {
  if (!termination) return null;
  if (termination.oomKilled) {
    const limit = termination.memoryLimit
      ? ` (memory limit ${termination.memoryLimit})`
      : "";
    return `it was killed by the kernel for exceeding its memory limit${limit} — OOMKilled`;
  }
  if (termination.reason === "Evicted") {
    const detail = termination.evictionMessage
      ? `: ${termination.evictionMessage.replace(/\.$/, "")}`
      : "";
    return (
      `the sandbox pod was evicted by the kubelet${detail} — the run filled a ` +
      `resource the pod is capped at, so retrying it on a fresh pod will hit ` +
      `the same limit unless it writes less`
    );
  }
  if (termination.reason === "Completed") return null;
  const code =
    termination.exitCode === undefined
      ? ""
      : ` (exit code ${termination.exitCode})`;
  return `the sandbox container terminated with reason ${termination.reason}${code}`;
}

/**
 * Bound the env-push PUT — a wedged daemon (pod up, TCP open, nothing
 * draining it) must not hang the dispatch forever. `DAEMON_SILENCE_TIMEOUT_MS`
 * only bounds the streaming dispatch itself; this call happens before that
 * stream even opens, so without its own timeout it has no ceiling at all.
 */
const PUSH_ENV_TIMEOUT_MS = 30_000;

/**
 * A paused Freestyle VM wakes on its first request, and its edge answers that
 * request with a gateway error while the VM resumes. The env push is that first
 * request on a turn, so it waits out the wake before calling the sandbox lost.
 */
const WAKING_STATUSES = new Set([502, 503, 504]);
const PUSH_ENV_WAKE_ATTEMPTS = 6;

/**
 * PUT the run's model env onto the daemon's config channel.
 *
 * ⚠️ SECURITY: `env` holds a model credential. Never log it, and never include
 * the request body in an error message.
 */
/**
 * The env last pushed to each sandbox instance (a replacement VM has a new
 * `createdAt`), so a follow-up turn with the same credential skips the round
 * trip. Re-pushed after a TTL in case the daemon lost it to a reboot.
 */
const pushedEnv = new Map<string, { hash: string; at: number }>();
const PUSHED_ENV_MAX = 1_000;
const PUSHED_ENV_TTL_MS = 10 * 60_000;

async function pushEnvIfChanged(
  provider: Pick<SandboxProvider, "proxyDaemonRequest">,
  sandbox: { sandboxHandle: string; createdAt?: number },
  env: Record<string, string | null>,
): Promise<void> {
  // No instance identity, no way to tell a replacement apart: always push.
  if (sandbox.createdAt === undefined) {
    return pushSandboxEnv(provider, sandbox.sandboxHandle, env);
  }
  const key = `${sandbox.sandboxHandle}:${sandbox.createdAt}`;
  const hash = createHash("sha256").update(JSON.stringify(env)).digest("hex");
  const last = pushedEnv.get(key);
  if (last?.hash === hash && Date.now() - last.at < PUSHED_ENV_TTL_MS) return;
  await pushSandboxEnv(provider, sandbox.sandboxHandle, env);
  pushedEnv.delete(key);
  const oldest = pushedEnv.keys().next().value;
  if (pushedEnv.size >= PUSHED_ENV_MAX && oldest !== undefined) {
    pushedEnv.delete(oldest);
  }
  pushedEnv.set(key, { hash, at: Date.now() });
}

class WakingResponse extends Error {
  constructor(readonly response: Response) {
    super(`sandbox answered ${response.status} while waking`);
  }
}

export async function pushSandboxEnv(
  provider: Pick<SandboxProvider, "proxyDaemonRequest">,
  handle: string,
  env: Record<string, string | null>,
  wakeBackoffMs = 1_000,
): Promise<void> {
  const put = async () => {
    const res = await provider.proxyDaemonRequest(handle, "/_sandbox/config", {
      method: "PUT",
      headers: new Headers({ "content-type": "application/json" }),
      body: JSON.stringify({ env }),
      signal: AbortSignal.timeout(PUSH_ENV_TIMEOUT_MS),
    });
    if (!WAKING_STATUSES.has(res.status)) return res;
    await res.body?.cancel().catch(() => {});
    throw new WakingResponse(res);
  };
  let res: Response;
  try {
    // The PUT deep-merges into the daemon's config, so repeating it is safe.
    res = await retry(put, {
      maxAttempts: PUSH_ENV_WAKE_ATTEMPTS,
      minTimeout: wakeBackoffMs,
      maxTimeout: 8 * wakeBackoffMs,
      jitter: 0.5,
      isRetriable: (err) => err instanceof WakingResponse,
    });
  } catch (err) {
    const waking = err instanceof RetryError ? err.cause : err;
    if (waking instanceof WakingResponse) {
      res = waking.response;
    } else {
      // A wedged or dead daemon here is exactly what dispatchToDaemon's own fetch already retries on a replacement.
      throw new SandboxUnreachableError(
        `could not push the model env to the sandbox: ${err instanceof Error ? err.message : String(err)}`,
      );
    }
  }
  if (!res.ok) {
    const summary = `failed to push model env to the sandbox (${res.status} ${res.statusText})`;
    // 404/410/5xx is the pod, not the envelope — retriable, same split as dispatchToDaemon.
    // A 401 is a daemon that rebooted and lost its claim; the retry's ensure reclaims it.
    if (isUnreachableStatus(res.status) || res.status === 401) {
      throw new SandboxUnreachableError(summary);
    }
    throw new Error(summary);
  }
}

/** Bounds the cancel DELETE: a wedged daemon must not hold up the stop. */
const CANCEL_RUN_TIMEOUT_MS = 5_000;

/**
 * Stop the harness running `runId` in the sandbox. Best-effort and idempotent:
 * the daemon answers 204 for a run it no longer has, and any failure leaves the
 * run to the daemon's own detach grace.
 */
export async function cancelDaemonRun(
  provider: Pick<SandboxProvider, "proxyDaemonRequest">,
  handle: string,
  runId: string,
): Promise<void> {
  try {
    const res = await provider.proxyDaemonRequest(
      handle,
      `/_sandbox/runs/${encodeURIComponent(runId)}`,
      {
        method: "DELETE",
        headers: new Headers(),
        body: null,
        signal: AbortSignal.timeout(CANCEL_RUN_TIMEOUT_MS),
      },
    );
    if (!res.ok) {
      console.warn("[sandbox-dispatch] cancel run rejected", {
        runId,
        status: res.status,
      });
    }
  } catch (err) {
    console.warn("[sandbox-dispatch] cancel run failed", {
      runId,
      err: err instanceof Error ? err.message : String(err),
    });
  }
}

/**
 * Ask the daemon to end its stream of `runId` and keep the run going. Returns
 * the daemon's status, or null when the request never got an answer.
 */
async function detachDaemonRun(
  provider: Pick<SandboxProvider, "proxyDaemonRequest">,
  handle: string,
  runId: string,
): Promise<number | null> {
  try {
    const res = await provider.proxyDaemonRequest(
      handle,
      `/_sandbox/runs/${encodeURIComponent(runId)}/detach`,
      {
        method: "POST",
        headers: new Headers(),
        body: null,
        signal: AbortSignal.timeout(CANCEL_RUN_TIMEOUT_MS),
      },
    );
    await res.body?.cancel().catch(() => {});
    console.log("[sandbox-dispatch] detach run", { runId, status: res.status });
    return res.status;
  } catch (err) {
    console.warn("[sandbox-dispatch] detach run failed", {
      runId,
      err: err instanceof Error ? err.message : String(err),
    });
    return null;
  }
}

/**
 * Whether a detach answer comes from a daemon our dispatch can re-attach on:
 * 204 (it let go of the stream it was still writing) or 409 (no stream
 * attached — it already saw the drop, or no longer has the run). A 401 is a
 * daemon recreated under the claim, and 404/5xx or no answer is a pod that is
 * not there: those need the continuation's ensure, not a re-attach.
 */
export function daemonHoldsRun(status: number | null): boolean {
  return status === 204 || status === 409;
}

/**
 * `signal` is an AbortSignal and the run context is attached out-of-band; both
 * are dropped here. The runner only consumes the workspace directory and branch;
 * repository facts belong to the in-process prompt, not the daemon contract.
 */
function toWireInput(input: HarnessStreamInput): unknown {
  const { signal: _signal, workspace, ...wire } = input;
  return {
    ...wire,
    workspace:
      workspace.cwd === null
        ? { cwd: null }
        : { cwd: workspace.cwd, branch: workspace.branch },
  };
}

/**
 * How often a streaming dispatch pushes its sandbox's shutdown deadline out.
 * Same cadence as the preview SSE handler's `TTL_RENEW_MS`, and for the same
 * reason: comfortably inside the 15-minute claim TTL, so a missed renewal (or a
 * slow apiserver) still leaves two more chances before the pod is reaped.
 */
const TTL_RENEW_MS = 5 * 60_000;

/**
 * Keep the claim alive on an interval, returning the stop. Best-effort by
 * construction — a failed renewal costs the run its pod at the deadline, which
 * is exactly today's behavior, so it must never break the stream it is
 * protecting.
 */
function renewWhileStreaming(
  provider: Pick<SandboxProvider, "renewTtl">,
  handle: string,
): () => void {
  const renew = () =>
    void provider
      .renewTtl(handle)
      .catch((err) =>
        console.warn(
          `[sandbox-dispatch] TTL renew failed for ${handle}: ${err instanceof Error ? err.message : String(err)}`,
        ),
      );
  // Immediately as well as on the interval: a run dispatched onto a reused
  // sandbox is adopting a TTL that is already part-spent — that is how a run
  // could die four minutes in.
  renew();
  const timer = setInterval(renew, TTL_RENEW_MS);
  timer.unref?.();
  return () => clearInterval(timer);
}

export async function* dispatchToDaemon(args: {
  provider: Pick<SandboxProvider, "proxyDaemonRequest" | "renewTtl">;
  handle: string;
  harnessId: HarnessId;
  runId: string;
  input: HarnessStreamInput;
  signal?: AbortSignal;
  /** Called on every byte the daemon sends, keepalives included. */
  onRead?: () => void;
}): AsyncIterable<UIMessageChunk> {
  // Another worker may have recovered this run already. Dispatching would take
  // it over from that healthy worker only to leave it right after.
  if (leaving) throw new RunDetachedError();
  // Attribute the outcome. A transport-level failure here arrives as a bare
  // "operation timed out" with no run, no handle and no duration on it, which is
  // indistinguishable from a model error until you go read pod logs.
  const startedAt = Date.now();
  const envelope: HarnessDispatchEnvelope = {
    harnessId: args.harnessId,
    runId: args.runId,
    input: toWireInput(args.input),
    // A continuation starts clean: whatever ran the interrupted turn is suspect.
    ...(getSettings().sandboxPersistentHarnessEnabled && !args.input.resume
      ? { sessionKey: harnessSessionKey(args.input) }
      : {}),
  };
  let res: Response;
  try {
    res = await args.provider.proxyDaemonRequest(
      args.handle,
      "/_sandbox/dispatch",
      {
        method: "POST",
        headers: new Headers({ "content-type": "application/json" }),
        body: JSON.stringify(envelope),
        ...(args.signal ? { signal: args.signal } : {}),
      },
    );
  } catch (err) {
    // The proxy could not reach the pod at all (port-forward gone, TLS to a
    // dead node, ECONNRESET). Nothing ran, so this is always safe to continue
    // on a replacement.
    if (args.signal?.aborted) throw err;
    throw new SandboxUnreachableError(
      `could not reach the sandbox daemon: ${err instanceof Error ? err.message : String(err)}`,
    );
  }
  if (!res.ok) {
    const detail = await res.text().catch(() => res.statusText);
    const summary = `sandbox dispatch failed (${res.status}): ${detail.slice(0, 512)}`;
    // 404/410/5xx is the pod, not the envelope — retriable on a fresh sandbox.
    // So is a 401: a daemon recreated or rebooted under a live claim lost our
    // token, and the continuation's ensure rebinds it. Anything else the daemon
    // would reject the same way forever (bad input, tombstoned run), so it
    // surfaces as the run's failure rather than an empty successful run.
    if (isUnreachableStatus(res.status) || res.status === 401) {
      throw new SandboxUnreachableError(summary);
    }
    throw new Error(summary);
  }
  if (!res.body) throw new SandboxUnreachableError("dispatch returned no body");
  markTurn(args.runId, "daemon-responded");
  // Hold the pod open for as long as this run streams.
  //
  // A claim is created with `spec.lifecycle.shutdownTime = now + 15min`
  // (`DEFAULT_IDLE_TTL_MS`) and the operator deletes the pod at that instant.
  // `renewTtl` pushes it forward — and until now its ONLY caller was the
  // preview SSE handler, i.e. a browser being attached. A Super Agent run has
  // no browser, so nothing renewed it and every headless run had a hard
  // 15-minute wall clock: at the deadline the operator SIGTERMs the daemon,
  // `CancelAll` fires, and the turn dies mid-edit. That is the sandbox_gone
  // case above, and it is why one prod card burned six runs without ever
  // opening a PR.
  //
  // Deliberately NOT the daemon's `/idle` activity — that feeds the
  // housekeeper's idle sweep, which can only end a claim early, never extend
  // it. The claim's own deadline is a separate clock and this is the only thing
  // that moves it.
  const stopTtlRenew = renewWhileStreaming(args.provider, args.handle);
  // Only once the harness's `start` is out: the next attempt drops the one it
  // sees, and a reply without any gets a new id on every projection.
  const allowLeaving = () => {
    const leave = async () =>
      (await detachDaemonRun(args.provider, args.handle, args.runId)) === 204;
    liveRuns.set(args.runId, leave);
    if (leaving) void leave();
  };
  if (args.input.resume) allowLeaving();
  let total = 0;
  // Sticky, and only acted on after every frame's chunks are yielded: partial
  // work first, THEN the throw, because the consumer's error path is what
  // records the run as failed and it must not also lose the turn's work. Sticky
  // because the daemon's terminal frame follows a harness's own error frame, and
  // the FIRST reason is the real one.
  let error: { code: string; message: string } | null = null;
  let done = false;
  let frames = 0;
  let firstToken = false;
  try {
    for await (const line of ndjsonLines(res.body, args.signal, {
      ...streamSilence(res.headers),
      onRead: args.onRead,
    })) {
      const parsed = harnessRunResultSchema.safeParse(line);
      if (!parsed.success) {
        throw new Error(
          `sandbox dispatch returned a malformed frame: ${parsed.error.message}`,
        );
      }
      if (frames++ === 0) {
        const runnerMs = parsed.data.timings?.emit;
        markTurn(args.runId, "first-frame", {
          // Daemon handling + runner process boot: request-to-first-frame minus the runner's own time.
          ...(runnerMs !== undefined
            ? {
                daemonAndSpawnMs: Date.now() - startedAt - Math.round(runnerMs),
              }
            : {}),
          runner: parsed.data.timings ?? null,
        });
      }
      if (!firstToken) {
        const token = parsed.data.chunks.find(isFirstTokenChunk);
        if (token) {
          firstToken = true;
          endTurnClock(args.runId, { chunk: token.type });
        }
      }
      total += parsed.data.chunks.length;
      for (const chunk of parsed.data.chunks as UIMessageChunk[]) {
        // A harness reports a failed turn in the provider's words, which can
        // name the provider's key URL. Decopilot's failures pass through the
        // same sanitizer, which also adds the `[CREDITS]` marker the chat reads.
        yield chunk.type === "error"
          ? { ...chunk, errorText: sanitizeStreamError(chunk.errorText) }
          : chunk;
      }
      if (parsed.data.chunks.length > 0 && !liveRuns.has(args.runId)) {
        allowLeaving();
      }
      error ??= parsed.data.error;
      if (parsed.data.done) done = true;
    }
  } finally {
    // Every exit path, including the consumer abandoning this generator: a
    // leaked interval would keep a dead sandbox's claim alive for the rest of
    // the process's life.
    stopTtlRenew();
    liveRuns.delete(args.runId);
  }
  console.log("[sandbox-dispatch] run ended", {
    runId: args.runId,
    handle: args.handle,
    chunks: total,
    elapsedMs: Date.now() - startedAt,
    done,
    error: error?.code ?? null,
  });
  // A body that ends without the daemon's terminal frame means the pod stopped
  // mid-turn: the run is still owed an ending, and the work so far is in the
  // checkout (and, if the daemon caught SIGTERM, pushed to the branch). Continue
  // it rather than reporting a turn that simply stops.
  if (!done && !error) {
    throw new SandboxUnreachableError(
      `the sandbox stopped streaming after ${total} chunks without finishing the run`,
      undefined,
      { streamLost: true },
    );
  }
  if (error) throw errorForTerminal(error.code, error.message);
}

/**
 * What a daemon terminal frame means to this side. Four outcomes, and which
 * one a code gets decides whether the turn is continued, dropped quietly, or
 * failed — so it is pure and unit-tested rather than buried in the stream loop.
 *
 * - `superseded`: another dispatch owns this run now. Whatever this attempt
 *   streamed is already yielded; the successor publishes the terminal.
 * - `detached`: this pod asked to leave the run, which is still going.
 * - `sandbox_gone`: the pod could not finish — it was shutting down (eviction,
 *   scale-in) or our connection to it dropped. Nobody cancelled anything, so it
 *   continues on a replacement pod exactly like a broken stream does. The
 *   daemon used to report this case as `cancelled`, which reached the thread as
 *   `Error: cancelled: run cancelled` and was never retried, on a turn whose
 *   work was already committed to the branch by the shutdown publish.
 * - anything else (`harness_crashed`, `cancelled`, `bad_input`, …): a real
 *   terminal the run reported. Failing is the answer.
 */
export function errorForTerminal(code: string, message: string): Error {
  if (code === SUPERSEDED_TERMINAL_CODE) return new RunSupersededError(message);
  if (code === DETACHED_TERMINAL_CODE) return new RunDetachedError();
  if (code === SANDBOX_GONE_TERMINAL_CODE) {
    return new SandboxUnreachableError(message);
  }
  // The daemon ended the run: the sandbox has no network. Continued on a
  // replacement, since a restart keeps the same network.
  if (code === SANDBOX_OFFLINE_TERMINAL_CODE) {
    return new SandboxUnreachableError(
      message.replace(`${SANDBOX_UNREACHABLE_PREFIX} `, ""),
      undefined,
      { silentSince: Date.now(), recoverWith: "replace" },
    );
  }
  return new Error(`${code}: ${message}`);
}

/**
 * Parse the daemon's response body as newline-delimited JSON.
 *
 * Blank lines are the daemon's keepalive (it writes a lone newline while the
 * harness is quiet), so they are skipped rather than parsed — but they DO count
 * as the pod being alive, which is the whole point of the silence window below.
 *
 * Every read races `DAEMON_SILENCE_TIMEOUT_MS`, because a lost node does not
 * close the socket: without this the read hangs forever while
 * `withLivenessHeartbeat` keeps publishing on Studio's clock, so the run looks
 * healthy to the reaper and holds its thread's queue slot indefinitely.
 */
/**
 * What a kept Claude Code session was started with: everything in the input but
 * this turn's message and what changes every turn without changing the session
 * (the per-run MCP bearer, the title). A different key gets a new process.
 */
export function harnessSessionKey(
  input: HarnessStreamInput &
    Partial<Pick<HarnessStreamInputWire, "orgMcps" | "memory" | "studioCli">>,
): string {
  const {
    signal: _signal,
    userMessage: _message,
    currentThreadTitle: _title,
    resume: _resume,
    mcp,
    orgMcps,
    workspace,
    ...session
  } = input;
  // The org credentials are rewritten into the CLI session every turn, like
  // `mcp`'s bearer. Replaced in place, so a key without them hashes as before.
  if (session.studioCli?.orgs) {
    const { orgs: _orgs, ...studioCli } = session.studioCli;
    session.studioCli = studioCli;
  }
  return createHash("sha256")
    .update(
      JSON.stringify({
        ...session,
        workspace:
          workspace.cwd === null ? null : [workspace.cwd, workspace.branch],
        mcp: mcp.url,
        // A kept process holds the headers its servers started with. A server
        // the sandbox signs in to directly carries the user's token there, so
        // a renewed token needs a new process. The others carry the run's key,
        // which is new every turn.
        orgMcps:
          orgMcps?.map((server) =>
            signsInFromSandbox(server.url)
              ? [server.name, server.url, server.headers]
              : [server.name, server.url],
          ) ?? [],
      }),
    )
    .digest("hex");
}

/** What the user sees as the answer starting: text, reasoning, or a tool call. */
function isFirstTokenChunk(chunk: unknown): chunk is { type: string } {
  const type = (chunk as { type?: unknown } | null)?.type;
  return (
    type === "text-delta" ||
    type === "reasoning-delta" ||
    type === "tool-input-start"
  );
}

export async function* ndjsonLines(
  body: ReadableStream<Uint8Array>,
  signal?: AbortSignal,
  {
    silenceMs = DAEMON_SILENCE_TIMEOUT_MS,
    giveUpAfterMs,
    onRead,
  }: ReturnType<typeof streamSilence> & {
    /** Called on every byte read, keepalives included. */
    onRead?: () => void;
  } = { silenceMs: DAEMON_SILENCE_TIMEOUT_MS },
): AsyncIterable<unknown> {
  const decoder = new TextDecoder();
  let buffer = "";
  const drain = function* (rest: boolean) {
    const lines = buffer.split("\n");
    buffer = rest ? (lines.pop() ?? "") : "";
    for (const line of lines) {
      if (line.trim().length === 0) continue;
      try {
        yield JSON.parse(line) as unknown;
      } catch (err) {
        // Not the daemon's keepalive (blank) and not valid JSON either — the
        // stream itself is corrupt, distinct from a well-formed frame failing
        // schema validation upstream. Surface which line, since a bare
        // SyntaxError gives no way to tell which byte of a long-running turn
        // broke.
        throw new Error(
          `sandbox dispatch produced a non-JSON line: ${err instanceof Error ? err.message : String(err)} ` +
            `(line: ${line.slice(0, 256)})`,
        );
      }
    }
  };
  const reader = body.getReader();
  try {
    for (;;) {
      const lastRead = Date.now();
      const idle = new AbortController();
      const next = reader.read().then((r) => {
        idle.abort();
        return r;
      });
      const timeout = sleep(silenceMs, { signal: idle.signal })
        .then(() => "silent" as const)
        .catch(() => "read-won" as const);
      const step = await Promise.race([next, timeout]).catch((err: unknown) => {
        // The body's socket broke mid-run. The API server hanging up its
        // port-forward to the pod is not the harness failing — the checkout
        // is intact and the turn is continuable, exactly like the silence
        // timeout below. Without this the read rejection travels as a plain
        // Error, `dispatchWithContinuation` refuses to retry it, and a
        // transient socket close permanently fails the run.
        if (signal?.aborted) throw err;
        const message = err instanceof Error ? err.message : String(err);
        if (!isTransientStreamError(message)) throw err;
        throw new SandboxUnreachableError(
          `the sandbox stream broke mid-run: ${message}`,
          undefined,
          { streamLost: true },
        );
      });
      if (step === "silent") {
        if (signal?.aborted) return;
        throw new SandboxUnreachableError(
          `no output from the sandbox for ${silenceMs / 1000}s ` +
            (giveUpAfterMs === undefined
              ? "(its keepalive is every 15s)"
              : `(${MISSED_KEEPALIVES} keepalives missed)`),
          undefined,
          {
            silentSince: lastRead,
            ...(giveUpAfterMs !== undefined && {
              giveUpBy: lastRead + giveUpAfterMs,
            }),
          },
        );
      }
      // The read resolved first and aborted the timer; loop for the next one.
      if (step === "read-won") continue;
      if (step.done) break;
      onRead?.();
      buffer += decoder.decode(step.value, { stream: true });
      yield* drain(true);
      if (buffer.length > MAX_NDJSON_LINE_CHARS) {
        throw new Error(
          `sandbox dispatch produced a line over ${MAX_NDJSON_LINE_CHARS} chars without a newline — refusing to buffer it further`,
        );
      }
    }
    // Flush a multi-byte character `{ stream: true }` held back mid-sequence.
    buffer += decoder.decode();
    yield* drain(false);
  } finally {
    // Close the socket on every exit path — a thrown silence timeout otherwise
    // leaves the request (and the daemon's run) hanging behind us. `cancel`, not
    // an iterator's `return`: that one waits for the read that never settles.
    await reader.cancel().catch(() => {});
  }
}

/**
 * Studio's own well-known connections — the management surface, the two store
 * registries, and (for orgs that ran commerce onboarding) the Commerce
 * Discovery report connection. Excluded from a run's `orgMcps` — `_self`
 * alone is ~200 management tools, which is exactly what the narrow thread
 * surface exists to avoid, browsing the MCP store is not a coding agent's
 * job, and the report connection is a diagnostics tool for the commerce UI,
 * not something a coding agent should be handed. What the user actually
 * connected is everything else.
 */
/**
 * Which of the org's connections a run mounts. Pure — the flag/aggregation
 * branch is the whole behaviour, so it is what the unit test pins.
 */
export function selectRunConnections<
  T extends {
    id: string;
    status?: string | null;
    connection_url?: string | null;
  },
>(args: {
  organizationId: string;
  /** The org opted into every connection (`coding_agent_org_mcps`). */
  orgWide: boolean;
  /** The run reaches what a home chat does (see {@link isInteractiveHomeChat}). */
  homeChat?: boolean;
  /** Connections aggregated on the agent itself; always mounted. */
  ownIds: ReadonlySet<string>;
  /**
   * Connections the org excluded from coding-agent runs
   * (`coding_agent_mcp_excluded`). Wins over BOTH other reasons to mount one:
   * the org-wide opt-in is what it exists to narrow, and an exclusion someone
   * set explicitly must not be silently reinstated because the connection also
   * happens to be aggregated on the agent.
   */
  excludedIds?: ReadonlySet<string>;
  connections: readonly T[];
}): T[] {
  return args.connections.filter(
    (connection) =>
      // A sandbox sign-in server is the only way a run reaches it, so it is
      // not left to the agent or the org-wide opt-in.
      (args.orgWide ||
        args.homeChat ||
        args.ownIds.has(connection.id) ||
        signsInFromSandbox(connection.connection_url)) &&
      !args.excludedIds?.has(connection.id) &&
      // A connection Studio already knows is erroring only costs the session
      // a failed connect at startup.
      connection.status === "active" &&
      !isStudioOwnedConnection(args.organizationId, connection.id),
  );
}

/** The thread facts the home-chat decision reads. */
type HomeChatThread = {
  id: string;
  trigger_id?: string | null;
  metadata?: Record<string, unknown> | null;
};

/** An error's class and driver code: enough to tell failures apart, and free of row data. */
function errorKind(error: unknown): string {
  if (!(error instanceof Error)) return "non-error";
  return "code" in error && typeof error.code === "string"
    ? `${error.name} ${error.code}`
    : error.name;
}

/**
 * Whether a run is a chat a person drives on the org's default agent
 * (`home_chat_org_connections`, on by default). Board, reviewer, Jira,
 * trigger and automation runs dispatch on the same agent and must not match.
 * An automation's manual Run has no trigger id; its thread carries
 * `AUTOMATION_THREAD_KEY` instead.
 *
 * Ordered by cost: the flag, the agent and the run class are in hand, and the
 * thread is a read the dispatch already makes. Only a run those leave
 * undecided asks whether its thread is linked to a card, so a board or
 * triggered run never pays for that query. A lookup that throws answers "no":
 * the run keeps the connections it had without this feature.
 *
 * Dex's two runs in a founder's direct chat (`isDexDmRun`) count as one: that
 * chat is the same conversation the channels worker drives as a home chat.
 * The run stays unattended for everything else (priority, memory, model).
 */
async function isInteractiveHomeChat(args: {
  flags: Record<string, unknown> | null | undefined;
  organizationId: string;
  agentId: string;
  runClass: string | undefined;
  threadRead: Promise<HomeChatThread | null>;
  linkedTaskIds: (threadId: string) => Promise<readonly string[]>;
  isDexDmRun: (automationId: string | undefined) => Promise<boolean>;
}): Promise<boolean> {
  if (!orgFlagEnabled(args.flags, "home_chat_org_connections")) return false;
  if (args.agentId !== getDecopilotId(args.organizationId)) return false;
  const thread = await args.threadRead.catch(() => null);
  const automationId = thread?.metadata?.[AUTOMATION_THREAD_KEY];
  if (args.runClass || automationId != null) {
    return args
      .isDexDmRun(typeof automationId === "string" ? automationId : undefined)
      .catch((error) => {
        console.warn(
          `[${SANDBOX_HOSTED_HARNESS}] direct chat lookup failed (${errorKind(error)}); the run keeps only its agent's connections`,
        );
        return false;
      });
  }
  if (!thread || thread.trigger_id || thread.metadata?.source) return false;
  try {
    return (await args.linkedTaskIds(thread.id)).length === 0;
  } catch (error) {
    console.warn(
      `[${SANDBOX_HOSTED_HARNESS}] home chat board-link lookup failed (${errorKind(error)}); the run keeps only its agent's connections`,
    );
    return false;
  }
}

/**
 * The connections a run is a candidate for: the ones aggregated ON THE AGENT
 * always, plus every other MCP connection in the org when it opted in
 * (`coding_agent_org_mcps`) or the run is an interactive home chat (see
 * {@link isInteractiveHomeChat}). None without a slug, without which the
 * per-connection URL cannot be built.
 *
 * The agent's own half is not flag-gated because it is not a fan-out: those
 * connections are exactly what someone attached to this agent, and they are
 * the toolset its chats had on hosted Decopilot (whose surface IS the agent's
 * virtual MCP). This harness points at the narrow `thread` surface instead,
 * so without them a Code Agent chat lost every tool the agent was configured
 * with — its GitHub MCP included.
 *
 * Takes its reads as arguments so the whole decision is unit-tested.
 * Also answers whether the run is that home chat: its identity paragraph says so.
 */
export async function runConnectionCandidates<
  T extends {
    id: string;
    status?: string | null;
    connection_url?: string | null;
  },
>(args: {
  organization: { id: string; slug?: string };
  agentId: string;
  /** `runMetadata.runClass`: set by the board and by triggered runs. */
  runClass: string | undefined;
  agentRead: Promise<{
    connections?: readonly { connection_id: string }[] | null;
  } | null>;
  settingsRead: Promise<{
    flags?: Record<string, unknown> | null;
    coding_agent_mcp_excluded?: readonly string[] | null;
  } | null>;
  threadRead: Promise<HomeChatThread | null>;
  listConnections: () => Promise<readonly T[]>;
  /** Ids of the task-board items a thread is linked to. */
  linkedTaskIds: (threadId: string) => Promise<readonly string[]>;
  /** Whether the run, of its thread's automation, is one of Dex's in a
   *  founder's direct chat. */
  isDexDmRun: (automationId: string | undefined) => Promise<boolean>;
}): Promise<{ candidates: T[]; homeChat: boolean }> {
  // Also keeps `home_chat_org_connections` off the slug-less path, which would mount every candidate.
  if (!args.organization.slug) return { candidates: [], homeChat: false };
  const [settings, agent] = await Promise.all([
    args.settingsRead,
    args.agentRead,
  ]);
  const [homeChat, connections] = await Promise.all([
    isInteractiveHomeChat({
      flags: settings?.flags,
      organizationId: args.organization.id,
      agentId: args.agentId,
      runClass: args.runClass,
      threadRead: args.threadRead,
      linkedTaskIds: args.linkedTaskIds,
      isDexDmRun: args.isDexDmRun,
    }),
    args.listConnections(),
  ]);
  const candidates = selectRunConnections({
    organizationId: args.organization.id,
    orgWide: orgFlagEnabled(settings?.flags, "coding_agent_org_mcps"),
    homeChat,
    ownIds: new Set(
      (agent?.connections ?? []).map(
        (aggregation) => aggregation.connection_id,
      ),
    ),
    excludedIds: new Set(settings?.coding_agent_mcp_excluded ?? []),
    connections,
  });
  return { candidates, homeChat };
}

/**
 * What a run's key is minted with. The key's org is the run's host
 * ({@link RunAccess}), never read off the context here. Pure, so the key a
 * run gets stays pinned by the unit test.
 */
export function runKeyRequest(args: {
  access: RunAccess;
  threadId: string;
  /** The `self` tools and resource keys the run may use. */
  toolNames: readonly string[];
  /** Per-connection grants, see `runKeyPermissions`. */
  grants: Record<string, string[]>;
  runMetadata: Record<string, string> | undefined;
}): {
  organization: { id: string; slug?: string; name?: string };
  apiKeyName: string;
  target: McpEndpointTarget;
  threadId: string;
  permissions: Record<string, string[]>;
  runMetadata: Record<string, string> | undefined;
} {
  const { id, slug, name } = args.access.host;
  return {
    organization: { id, slug, name },
    apiKeyName: `${SANDBOX_HOSTED_HARNESS}-run`,
    target: "thread",
    threadId: args.threadId,
    permissions: runKeyPermissions({
      toolNames: args.toolNames,
      grants: args.grants,
    }),
    runMetadata: args.runMetadata,
  };
}

/** The run's CLI surface, plus the connections it mounts and their servers. */
export function runSurfaceFor<
  T extends {
    id: string;
    title?: string | null;
    slug?: string | null;
    connection_url?: string | null;
  },
>(args: {
  access: RunAccess;
  /** The run's minted key, as `mintMcpEndpoint` returns it. */
  key: { headers: Record<string, string>; expiresAt: number };
  publicUrl: string;
  selfTools: readonly string[];
  connections: readonly T[];
  ownIds: ReadonlySet<string>;
  projectMetadata: object | null | undefined;
}): {
  mounted: T[];
  servers: { name: string; url: string; headers: Record<string, string> }[];
  studioCli?: HarnessStreamInputWire["studioCli"];
} {
  const { mounted, studioCli } = runStudioSurface(args);
  const slug = args.access.host.slug;
  const servers =
    mounted.length > 0 && slug
      ? orgMcpServers({
          publicUrl: args.publicUrl,
          organizationSlug: slug,
          headers: args.key.headers,
          connections: mounted,
        })
      : [];
  if (!studioCli) return { mounted, servers };
  return {
    mounted,
    servers,
    studioCli: {
      ...studioCliForRun(studioCli, args.projectMetadata),
      orgs: studioCliOrgs(args.access, args.key),
    },
  };
}

/**
 * How a run reaches Studio and which of its granted connections it mounts as
 * MCP servers of their own. A sandbox sign-in server always is: the proxy
 * can't reach it. The agent's own aggregations are too, unless the run uses
 * the `decocms` CLI (every run whose host org has a slug) and its key may call
 * them through Studio (`CONNECTION_TOOL_CALL`).
 */
export function runStudioSurface<
  T extends { id: string; connection_url?: string | null },
>(args: {
  access: RunAccess;
  /** The `self` tools the run's key carries. */
  selfTools: readonly string[];
  connections: readonly T[];
  ownIds: ReadonlySet<string>;
}): { mounted: T[]; studioCli?: { org: string } } {
  const slug = args.access.host.slug;
  const studioCli = slug ? { org: slug } : undefined;
  const ownViaStudio =
    studioCli !== undefined && args.selfTools.includes("CONNECTION_TOOL_CALL");
  const mounted = args.connections.filter(
    (connection) =>
      (!ownViaStudio && args.ownIds.has(connection.id)) ||
      signsInFromSandbox(connection.connection_url),
  );
  return studioCli ? { mounted, studioCli } : { mounted };
}

/**
 * The CLI's credential per org slug. The run's key is minted in its host org
 * only, so the host is the one org it can stand for; an org without a slug
 * cannot be named by `--org`.
 */
function studioCliOrgs(
  access: RunAccess,
  key: { headers: Record<string, string>; expiresAt: number },
): Record<string, { headers: Record<string, string>; expiresAt: number }> {
  return Object.fromEntries(
    access.orgs
      .filter((org) => org.id === access.host.id && org.slug)
      .map((org) => [
        org.slug,
        { headers: key.headers, expiresAt: key.expiresAt },
      ]),
  );
}

/**
 * The run's CLI surface; the run's project having "Editor v8" on
 * (`metadata.editorV8`) adds `connectionApps`, and only then. A run with no
 * project (an org-level chat) reads it as off.
 */
export function studioCliForRun(
  studioCli: { org: string },
  projectMetadata: object | null | undefined,
): { org: string; connectionApps?: true } {
  return isEditorV8Project(projectMetadata)
    ? { ...studioCli, connectionApps: true }
    : studioCli;
}

export function isStudioOwnedConnection(
  organizationId: string,
  connectionId: string,
): boolean {
  return [
    WellKnownOrgMCPId.SELF,
    WellKnownOrgMCPId.REGISTRY,
    WellKnownOrgMCPId.COMMUNITY_REGISTRY,
    WellKnownOrgMCPId.DEV_ASSETS,
    WellKnownOrgMCPId.REPORTS,
  ].some((id) => id(organizationId) === connectionId);
}
