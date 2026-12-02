/**
 * Sandbox lifecycle: actions + effects.
 *
 * Owns the SANDBOX_START mutation, the consolidated auto-start effect,
 * the self-heal effect, and user-driven start/stop/restart/retry/resume.
 * Sibling of SandboxEventsProvider; reads `events.notFound` + `events.status`
 * for self-heal and previewState.
 *
 * Pure helpers (shouldAutoStart, shouldSelfHeal, computeDrawerStatus) are
 * exported so unit tests can exercise the
 * consolidation logic without crossing the no-mocks line.
 */

import type {
  PreviewState,
  SandboxStartError,
} from "@/components/sandbox/preview/preview-state";
import type { DrawerStatus } from "@/components/sandbox/preview/drawer/status-pill";
import type { SandboxMap, SandboxRecord } from "@decocms/shared/sdk/types";
import type { ClaimFailureReason, ClaimPhase } from "./sandbox-events-context";

// ---------------------------------------------------------------------------
// Pure helpers (unit-testable)
// ---------------------------------------------------------------------------

export interface ShouldAutoStartArgs {
  executionEnabled: boolean;
  /**
   * The deployment has a sandbox provider (`runtime.agentSandbox` in the
   * public config). Without one SANDBOX_START can only fail, so a new draft
   * must not ask for it.
   */
  sandboxAvailable: boolean;
  hasActiveRepository: boolean;
  userId: string | null;
  branch: string | null;
  vmEntry: SandboxRecord | null;
  userStopped: boolean;
  isPending: boolean;
  attempted: boolean;
  /**
   * THIS session's runtime, or `null` while it is not yet known.
   *
   * Only `"sandbox"` boots a pod. `null` must not: a CMS session whose project
   * row had not loaded yet reads as the project default, and acting on that
   * guess fired SANDBOX_START for a `cms` thread — which the server refuses,
   * latching an error card over a preview that was about to render fine.
   * A user-driven `start()` (e.g. for the Code tab) is unaffected.
   */
  sessionRuntime: ThreadRuntime | null;
}

/**
 * `branch` is REQUIRED. Auto-starting without one made `SANDBOX_START` mint a
 * branch name of its own (`generateBranchName` — a `Date.now()` mint), racing
 * the one `COLLECTION_THREADS_CREATE` mints for the thread row. Both won: the
 * thread kept its branch and booted a second sandbox, while the auto-start's
 * branch was left owning a live pod no thread ever referenced. Observed in
 * prod as sibling branches minted 8ms apart (`user-fsif89sm` orphaned,
 * `user-nsif89sm` on the thread), one leaked pod per new chat.
 *
 * The agent shell only mounts under `/$org/$taskId` and blocks rendering until
 * `useEnsureTask` resolves the row, so a missing branch means "the row hasn't
 * landed yet" — wait a render and start on the branch it carries.
 */
export function shouldAutoStart(args: ShouldAutoStartArgs): boolean {
  return (
    args.executionEnabled &&
    args.sandboxAvailable &&
    args.sessionRuntime === "sandbox" &&
    args.hasActiveRepository &&
    !!args.userId &&
    !!args.branch &&
    !args.vmEntry &&
    !args.userStopped &&
    !args.isPending &&
    !args.attempted
  );
}

export interface ShouldAdoptBranchArgs {
  /** The thread row has resolved. `false` while `useEnsureTask` is still
   *  fetching/creating, when a null branch means "not known yet". */
  threadLoaded: boolean;
  /** The viewer created this thread. A teammate's row stays read-only. */
  isOwner: boolean;
  hasActiveRepository: boolean;
  branch: string | null;
  /** Already adopted once for this thread in this session. */
  attempted: boolean;
}

/**
 * A loaded thread on a repo-backed agent with no branch gets one assigned, so
 * the branch-gated auto-start (`shouldAutoStart`) can fire for it.
 *
 * Threads only reach this state when the repo was attached to the agent AFTER
 * they were created — `COLLECTION_THREADS_CREATE` assigns a branch whenever the
 * agent already has a `repository`. Before the branch gate those threads were
 * covered by `SANDBOX_START` minting a branch server-side, which is exactly the
 * race that leaked a sandbox per new chat; minting here instead is safe because
 * the row already exists, so nothing else is naming it concurrently.
 */
export function shouldAdoptBranch(args: ShouldAdoptBranchArgs): boolean {
  return (
    args.threadLoaded &&
    args.isOwner &&
    args.hasActiveRepository &&
    !args.branch &&
    !args.attempted
  );
}

export interface ShouldSelfHealArgs {
  executionEnabled: boolean;
  notFound: boolean;
  deadVmId: string | null;
  lastDeadVmId: string | null;
  isPending: boolean;
  userStopped: boolean;
}

export function shouldSelfHeal(args: ShouldSelfHealArgs): boolean {
  return (
    args.executionEnabled &&
    args.notFound &&
    !!args.deadVmId &&
    !args.isPending &&
    !args.userStopped &&
    args.deadVmId !== args.lastDeadVmId
  );
}

export interface ShouldWakeArgs {
  executionEnabled: boolean;
  /** The daemon of the sandbox on record stopped answering Studio. */
  unreachable: boolean;
  vmId: string | null;
  /** The handle already woken in this unreachable episode. */
  lastWokenVmId: string | null;
  isPending: boolean;
  userStopped: boolean;
}

/**
 * A sandbox on record whose daemon won't answer (a paused VM, or a rebooted
 * daemon that refuses the sandbox's token) only comes back through
 * SANDBOX_START, which resumes and re-claims it. Opening a chat that already
 * has a sandbox never auto-starts, and self-heal only covers a 404, so without
 * this the chat waits forever.
 */
export function shouldWakeUnreachable(args: ShouldWakeArgs): boolean {
  return (
    args.executionEnabled &&
    args.unreachable &&
    !!args.vmId &&
    !args.isPending &&
    !args.userStopped &&
    args.vmId !== args.lastWokenVmId
  );
}

/**
 * Overlay the active thread's sandbox record onto the agent's `sandboxMap` for
 * the current branch. `load_repo` persists a thread-scoped sandbox on the THREAD
 * row (the ephemeral Decopilot agent's own map never persists), so the preview
 * has to read it from there.
 *
 * Read under the thread's OWNER (`ownerId`), written under the VIEWER
 * (`userId`) — a thread has exactly ONE sandbox, recorded under its creator, and
 * the server resolves that same sandbox for every org member who opens the
 * thread (`resolveSandboxUserId`: the claim handle, runner state and sandboxMap
 * are all keyed by the creator, not the caller). So the owner's record IS the
 * viewer's sandbox; re-keying it to the viewer is what makes the rest of this
 * module — which looks up `sandboxMap[viewerId][branch]` — find it. `ownerId`
 * absent (a new, unsaved thread) falls back to the viewer.
 */
export function overlayThreadSandboxMap(args: {
  agentSandboxMap: SandboxMap | undefined;
  threadSandboxMap: SandboxMap | undefined;
  userId: string | null | undefined;
  ownerId: string | null | undefined;
  branch: string | null | undefined;
}): SandboxMap | undefined {
  const { agentSandboxMap, threadSandboxMap, userId, branch } = args;
  const ownerId = args.ownerId ?? userId;
  if (!userId || !ownerId || !branch) return agentSandboxMap;
  const threadBranchMap = threadSandboxMap?.[ownerId]?.[branch];
  if (!threadBranchMap) return agentSandboxMap;
  return {
    ...(agentSandboxMap ?? {}),
    [userId]: {
      ...(agentSandboxMap?.[userId] ?? {}),
      [branch]: threadBranchMap,
    },
  };
}

/** Shared SANDBOX_START arg-builder for auto-start, self-heal, and user-driven
 * start/retry/resume. Provider selection belongs to the receiving surface. */
export function buildSandboxStartArgs(
  virtualMcpId: string,
  branch: string | null,
  /** The session asking. The server refuses to provision for a CMS one. */
  threadId?: string | null,
): SandboxStartArgs {
  const args: SandboxStartArgs = { virtualMcpId };
  if (branch) args.branch = branch;
  if (threadId) args.threadId = threadId;
  return args;
}

/** How many times to auto-reprovision after a *retryable* terminal claim
 *  failure before giving up and surfacing the errored card. 2 auto-retries =
 *  3 total attempts (the original boot + 2). */
export const MAX_CLAIM_AUTO_RETRIES = 2;

/** Terminal claim failures worth auto-reprovisioning: the failure is on the
 *  infra side and a fresh claim can plausibly land differently.
 *   - `scheduling-timeout` — no node had capacity; Karpenter may have added one.
 *   - `reconciler-error` — transient control-plane hiccup.
 *   - `claim-never-created` — the claim write itself was lost; re-issue it.
 *   - `unknown` — the synthetic "lifecycle watcher ended" (lifecycle.ts): the
 *     watch died, not necessarily the boot; a fresh attempt is worth one shot.
 *  Excluded (retrying fails identically, so surface immediately):
 *   - `image-pull-backoff` — the image is bad/missing.
 *   - `crash-loop-backoff` — the container's own code crashes on start. */
const CLAIM_AUTO_RETRYABLE_REASONS: ReadonlySet<ClaimFailureReason> = new Set([
  "scheduling-timeout",
  "reconciler-error",
  "claim-never-created",
  "unknown",
]);

export function isRetryableClaimFailure(reason: ClaimFailureReason): boolean {
  return CLAIM_AUTO_RETRYABLE_REASONS.has(reason);
}

export interface ShouldAutoRetryClaimArgs {
  executionEnabled: boolean;
  /** The terminal failure reason, or null when the phase isn't `failed`. */
  failedReason: ClaimFailureReason | null;
  /** Auto-retries already fired for this boot. */
  attempts: number;
  isPending: boolean;
  userStopped: boolean;
  /** Guard so a single failed episode fires exactly one retry (re-armed when the
   *  phase leaves `failed`). Without it the persistent `failed` phase would
   *  re-fire every render once the mutation settles. */
  alreadyHandled: boolean;
}

export function shouldAutoRetryClaim(args: ShouldAutoRetryClaimArgs): boolean {
  return (
    args.executionEnabled &&
    args.failedReason !== null &&
    isRetryableClaimFailure(args.failedReason) &&
    args.attempts < MAX_CLAIM_AUTO_RETRIES &&
    !args.isPending &&
    !args.userStopped &&
    !args.alreadyHandled
  );
}

/** The bounded auto-retry budget for one boot episode (see shouldAutoRetryClaim). */
export interface ClaimRetryEpisode {
  branch: string | null;
  count: number;
  handled: boolean;
}

const INITIAL_CLAIM_RETRY_EPISODE: ClaimRetryEpisode = {
  branch: null,
  count: 0,
  handled: false,
};

/** Resets the auto-retry budget when the active branch changes. The
 *  lifecycle provider is NOT remounted on a task switch (it lives above
 *  Chat.ActiveTaskProvider), so without this a budget exhausted by one
 *  branch's failed boot would carry over and silently skip auto-retry for
 *  an unrelated branch's fresh boot. Returns `prev` unchanged (same
 *  reference) when the branch hasn't changed, so callers can skip the
 *  state update. */
export function reconcileClaimRetryEpisode(
  prev: ClaimRetryEpisode,
  branch: string | null,
): ClaimRetryEpisode {
  if (prev.branch === branch) return prev;
  return { branch, count: 0, handled: false };
}

/** Terminal SANDBOX_START error to surface (→ `errored` preview state), or null
 *  while still booting. Two independent sources feed the same terminal state:
 *   - a rejected SANDBOX_START mutation (GitHub-not-auth, non-retryable server error);
 *   - a terminal claim-`failed` phase on the SSE lifecycle stream (K8s
 *     scheduling/image-pull failure, or the synthetic "lifecycle watcher ended"
 *     failure from lifecycle.ts).
 *  The phase-failed source never rejects the mutation, so without it
 *  computePreviewState pins to "starting" forever (the infinite-loading bug).
 *  Gate the phase path on no start in flight so an in-progress retry/self-heal
 *  reprovision keeps the booting overlay instead of flashing errored.
 *  `claimRetryExhausted` holds the booting overlay while bounded auto-retry
 *  still has budget for a retryable failure — see shouldAutoRetryClaim. */
export function deriveStartError(args: {
  /** See `ShouldAutoStartArgs.sandboxAvailable`. Absent reads as available. */
  sandboxAvailable?: boolean;
  mutationError: SandboxStartError | null;
  phase: ClaimPhase | null;
  startPending: boolean;
  claimRetryExhausted: boolean;
}): SandboxStartError | null {
  if (args.sandboxAvailable === false) return SANDBOX_UNAVAILABLE_ERROR;
  if (args.mutationError) return args.mutationError;
  if (
    args.phase?.kind === "failed" &&
    !args.startPending &&
    args.claimRetryExhausted
  ) {
    return { code: null, message: args.phase.message };
  }
  return null;
}

/** Terminal without asking the server: nothing here can start a sandbox. */
const SANDBOX_UNAVAILABLE_ERROR: SandboxStartError = {
  code: SANDBOX_START_ERROR_CODES.sandboxUnavailable,
  message: "This Studio runs without a sandbox provider.",
};

export function computeDrawerStatus(state: PreviewState): DrawerStatus {
  switch (state.kind) {
    case "suspended":
      return "suspended";
    case "iframe":
      return "running";
    case "starting":
      return "starting";
    case "errored":
      return "errored";
  }
}

/** A `previewUrl` captured from a SANDBOX_START response, scoped to its claim. */
export interface SeededPreviewUrl {
  /** `virtualMcpId::branch` this URL was claimed for (see `sandboxPreviewKey`). */
  key: string;
  url: string;
}

/**
 * Identity of a claim. `branch` is null on a fresh thread — the server names it
 * in the SANDBOX_START response — so callers seeding from a response pass the
 * response's branch, not the (still null) prop.
 */
export function sandboxPreviewKey(
  virtualMcpId: string | null,
  branch: string | null,
): string {
  return `${virtualMcpId ?? ""}::${branch ?? ""}`;
}

/**
 * The daemon origin to render against.
 *
 * SANDBOX_START returns `previewUrl` at claim time, but `vmEntry` reads it from
 * the entity's `sandboxMap` — a collection query with a 60s staleTime whose only
 * lifecycle-driven invalidation fires when the dev server reports `running`. So
 * the recorded value can lag the live daemon by the entire install/boot, which
 * is exactly the window Fast Preview exists to render in.
 *
 * The recorded entry wins when present (authoritative, survives remounts); the
 * claim response is the fallback. The seed is key-scoped rather than reset on
 * change, so a stale claim can never paint another branch's sandbox.
 */
export function resolvePreviewUrl(args: {
  vmEntry: SandboxRecord | null;
  seeded: SeededPreviewUrl | null;
  key: string;
}): string | null {
  const recorded = args.vmEntry?.previewUrl ?? null;
  if (recorded) return recorded;
  return args.seeded?.key === args.key ? args.seeded.url : null;
}

// ---------------------------------------------------------------------------
// Provider + hook
// ---------------------------------------------------------------------------

import {
  createContext,
  use,
  useEffect,
  useRef,
  useState,
  type ReactNode,
} from "react";
import { createKeyedContext } from "@/lib/keyed-context";
import { SELF_MCP_ALIAS_ID, useMCPClient, useProjectContext } from "@/sdk";
import { useSessionRuntime } from "@/hooks/use-session-runtime";
import { useOptionalChatTask } from "@/components/chat/chat-context";
import type { ThreadRuntime } from "@decocms/shared/thread/session-runtime";
import { useQueryClient } from "@tanstack/react-query";
import { invalidateVirtualMcpQueries } from "@/lib/query-keys";
import { useChatTask } from "@/components/chat/context";
import { useOptionalThreadManager } from "@/components/chat/store/hooks";
import {
  sandboxUserStop,
  useSandboxStart,
  type SandboxStartArgs,
  type SandboxStartResult,
} from "./use-sandbox-start";
import { useSandboxEvents } from "./use-sandbox-events";
import { computePreviewState } from "@/components/sandbox/preview/preview-state";
import {
  decodeSandboxStartError,
  SANDBOX_START_ERROR_CODES,
} from "@decocms/shared/sandbox-start-errors";
import { usePublicConfig } from "@/hooks/use-public-config";

/**
 * Shared SANDBOX_START `onSuccess`: adopt the branch the server named and record
 * the claim's `previewUrl` (see `resolvePreviewUrl`).
 *
 * Module-level on purpose — every call site passes its dependencies explicitly,
 * so the identity stays stable and the effects that reference it don't re-fire
 * each render (React 19 bans useCallback here).
 */
function recordSandboxStart(args: {
  data: SandboxStartResult | undefined;
  virtualMcpId: string | null;
  branch: string | null;
  setCurrentTaskBranch: (branch: string) => void;
  setSeededPreviewUrl: (seed: SeededPreviewUrl) => void;
}): void {
  const { data, virtualMcpId, branch } = args;
  if (data?.branch && !branch) args.setCurrentTaskBranch(data.branch);
  if (data?.previewUrl) {
    args.setSeededPreviewUrl({
      key: sandboxPreviewKey(virtualMcpId, data.branch ?? branch),
      url: data.previewUrl,
    });
  }
}

export interface SandboxLifecycleValue {
  branch: string | null;
  previewState: PreviewState;
  status: DrawerStatus;
  vmEntry: SandboxRecord | null;
  previewUrl: string | null;
  userStopped: boolean;
  start: () => void;
  stop: () => Promise<void>;
  restart: () => Promise<void>;
  retry: () => void;
  resume: () => void;
}

const DEFAULT_VALUE: SandboxLifecycleValue = {
  branch: null,
  previewState: { kind: "starting" },
  status: "idle",
  vmEntry: null,
  previewUrl: null,
  userStopped: false,
  start: () => {},
  stop: async () => {},
  restart: async () => {},
  retry: () => {},
  resume: () => {},
};

const SandboxLifecycleContext =
  createContext<SandboxLifecycleValue>(DEFAULT_VALUE);

export function useSandboxLifecycle(): SandboxLifecycleValue {
  return use(SandboxLifecycleContext);
}

const KeyedSandboxLifecycle = createKeyedContext(SandboxLifecycleContext);

/** `resetKey` starts the lifecycle state over (a thread switch) without
 *  remounting `children`. */
export function SandboxLifecycleProvider({
  resetKey,
  children,
  ...props
}: SandboxLifecycleProps & { resetKey: string; children: ReactNode }) {
  return (
    <KeyedSandboxLifecycle.Host
      source={<SandboxLifecycleSource key={resetKey} {...props} />}
    >
      {children}
    </KeyedSandboxLifecycle.Host>
  );
}

function SandboxLifecycleSource(props: SandboxLifecycleProps) {
  KeyedSandboxLifecycle.usePublish(useSandboxLifecycleValue(props));
  return null;
}

interface SandboxLifecycleProps {
  /** False for coding-agent threads the hosted dispatcher cannot run. Keeps
   *  previews readable without adopting branches or mutating hosted sandboxes. */
  executionEnabled: boolean;
  virtualMcpId: string | null;
  branch: string | null;
  userId: string | null;
  hasActiveRepository: boolean;
  vmEntry: SandboxRecord | null;
  /** Active thread id — the row re-read after a successful start (see
   *  `onStarted` below). */
  threadId: string | null;
}

function useSandboxLifecycleValue({
  executionEnabled,
  virtualMcpId,
  branch,
  userId,
  hasActiveRepository,
  vmEntry,
  threadId,
}: SandboxLifecycleProps): SandboxLifecycleValue {
  const { org } = useProjectContext();
  const { setCurrentTaskBranch } = useChatTask();
  const manager = useOptionalThreadManager();
  const events = useSandboxEvents();
  const queryClient = useQueryClient();
  // Sandbox-less mode: Fast Preview projects never auto-provision a pod (see
  // ShouldAutoStartArgs.fastPreviewActive). Self-heal/claim-retry stay ungated —
  // they only ever fire for a sandbox that already exists.
  const session = useSessionRuntime(virtualMcpId);
  const sandboxAvailable = usePublicConfig().runtime.agentSandbox;
  /** `null` until the answer is real — see `ShouldAutoStartArgs.sessionRuntime`. */
  const sessionRuntime = session.resolved ? session.runtime : null;
  /** Sent with every SANDBOX_START so the server's CMS refusal can fire. */
  const startThreadId = useOptionalChatTask()?.taskId ?? null;

  const mcpClient = useMCPClient({
    connectionId: SELF_MCP_ALIAS_ID,
    orgId: org.id,
    orgSlug: org.slug,
  });
  // Re-read the thread row after every successful start: a thread-scoped sandbox
  // (`thread:<id>…` — every `load_repo` sandbox) records itself on the THREAD,
  // not on the agent, so `invalidateVirtualMcpQueries` can't surface it, and the
  // live `data-open-preview` chunk that patches the row client-side only reaches
  // whoever ran the tool. Without this the fresh `previewUrl` never reaches the
  // store and the preview holds the booting overlay until a page reload. Most
  // visible when booting your own sandbox on a teammate's thread — nothing else
  // writes that row for you there.
  const startVm = useSandboxStart(mcpClient, {
    onStarted: () => {
      if (threadId) void manager?.refreshThreadMetadata(threadId);
    },
  });
  // Destructure mutate/reset so they're stable references for effect deps.
  const { mutate: startVmMutate, reset: startVmReset } = startVm;

  // `previewUrl` straight off the claim, until the entity query catches up.
  // Lets Fast Preview render while the dev server is still installing — see
  // resolvePreviewUrl.
  const [seededPreviewUrl, setSeededPreviewUrl] =
    useState<SeededPreviewUrl | null>(null);

  // Branch-keyed dedup (replaces both legacy taskId-keyed (preview.tsx) and
  // branch-keyed (VmEventsBridge) dedup refs).
  const autoStartAttemptedForBranchRef = useRef<Set<string>>(new Set());
  const reprovisionedForVmIdRef = useRef<string | null>(null);
  // Bounded auto-retry of retryable terminal claim failures (see
  // shouldAutoRetryClaim). `count` is the budget for this boot; `handled`
  // fires exactly one retry per failed episode (re-armed when phase leaves
  // `failed`). Both reset on a user-driven retry(), and reconciled against
  // the active branch below (see reconcileClaimRetryEpisode) since this
  // provider outlives a task switch.
  const [claimRetryEpisodeState, setClaimRetryEpisodeState] = useState(
    INITIAL_CLAIM_RETRY_EPISODE,
  );
  const claimRetryEpisode = reconcileClaimRetryEpisode(
    claimRetryEpisodeState,
    branch,
  );
  if (claimRetryEpisode !== claimRetryEpisodeState) {
    setClaimRetryEpisodeState(claimRetryEpisode);
  }

  // Derived values, recomputed each render.
  const failedPhase = events.phase?.kind === "failed" ? events.phase : null;
  const previewUrl = resolvePreviewUrl({
    vmEntry,
    // SANDBOX_START returns a previewUrl at claim time, before the pod is
    // known-healthy. On a terminal claim failure that handle never came up, so
    // drop the seed: computePreviewState reads any previewUrl as "the sandbox
    // is live" and would paint a dead iframe over the errored card. A recorded
    // vmEntry is different — it means the sandbox did serve at some point, and
    // the existing rule (a failed restart shouldn't blank a working preview)
    // still applies.
    seeded: failedPhase ? null : seededPreviewUrl,
    key: sandboxPreviewKey(virtualMcpId, branch),
  });
  const userStopped =
    !!virtualMcpId &&
    !!branch &&
    sandboxUserStop.isStopped(virtualMcpId, branch);
  const appPaused = events.status.state === "paused";
  // A retryable claim failure keeps the booting overlay (deriveStartError
  // returns null) while bounded auto-retry still has budget; once exhausted (or
  // for a non-retryable reason) it surfaces the errored card.
  const claimRetryExhausted =
    !failedPhase ||
    !isRetryableClaimFailure(failedPhase.reason) ||
    claimRetryEpisode.count >= MAX_CLAIM_AUTO_RETRIES;
  const startError = deriveStartError({
    sandboxAvailable,
    mutationError:
      startVm.isError && startVm.error
        ? decodeSandboxStartError(startVm.error.message)
        : null,
    phase: events.phase,
    startPending: startVm.isPending,
    claimRetryExhausted,
  });
  const previewState = computePreviewState({
    previewUrl,
    appPaused,
    userStopped,
    startError,
  });
  const status = computeDrawerStatus(previewState);

  // Auto-start (consolidated): "arrive at a branch with no VM, no user-stop,
  // not already started → fire SANDBOX_START once for this branch."
  // Branch-keyed, not taskId-keyed: that matches useSandboxStart's own
  // dedup and avoids resurrecting a user-killed VM across task switches.
  // `?? ""` only keeps the Set keyed by string — a null branch is never
  // eligible (shouldAutoStart requires one), so the "" bucket is never written.
  const autoStartDedupKey = branch ?? "";
  const attempted =
    // oxlint-disable-next-line ban-ref-current-assignment/ban-ref-current-assignment -- read-only dedup probe; mutation happens inside effect after add()
    autoStartAttemptedForBranchRef.current.has(autoStartDedupKey);
  const autoStartEligible = shouldAutoStart({
    executionEnabled,
    sandboxAvailable,
    hasActiveRepository,
    userId,
    branch,
    vmEntry,
    userStopped,
    isPending: startVm.isPending,
    attempted,
    sessionRuntime,
  });
  // oxlint-disable-next-line ban-use-effect/ban-use-effect -- bridges external state into a one-shot mutation; no render-time equivalent
  useEffect(() => {
    if (!autoStartEligible || !virtualMcpId) return;
    autoStartAttemptedForBranchRef.current.add(autoStartDedupKey);
    const args = buildSandboxStartArgs(virtualMcpId, branch, startThreadId);
    startVmMutate(args, {
      onSuccess: (data) => {
        recordSandboxStart({
          data,
          virtualMcpId,
          branch,
          setCurrentTaskBranch,
          setSeededPreviewUrl,
        });
      },
      onError: (err) => {
        console.error("[sandbox-lifecycle] auto-start failed:", err);
      },
    });
  }, [
    autoStartEligible,
    autoStartDedupKey,
    branch,
    virtualMcpId,
    startThreadId,
    startVmMutate,
    setCurrentTaskBranch,
    setSeededPreviewUrl,
  ]);

  // Self-heal: SSE emits `gone` → reprovision via SANDBOX_START. Dedup by
  // dead handle so we don't loop on repeat 404s; a new dead handle is fine.
  const deadVmId = events.notFound ? (vmEntry?.sandboxHandle ?? null) : null;
  const selfHealEligible = shouldSelfHeal({
    executionEnabled,
    notFound: events.notFound,
    deadVmId,
    // oxlint-disable-next-line ban-ref-current-assignment/ban-ref-current-assignment -- read-only dedup probe; recorded inside effect after firing
    lastDeadVmId: reprovisionedForVmIdRef.current,
    isPending: startVm.isPending,
    userStopped,
  });
  // oxlint-disable-next-line ban-use-effect/ban-use-effect -- one-shot reprovision trigger gated on notFound→deadVmId
  useEffect(() => {
    if (!selfHealEligible || !deadVmId || !virtualMcpId) return;
    // oxlint-disable-next-line ban-ref-current-assignment/ban-ref-current-assignment -- record dead handle to dedup repeat 404s
    reprovisionedForVmIdRef.current = deadVmId;
    const args = buildSandboxStartArgs(virtualMcpId, branch, startThreadId);
    startVmMutate(args, {
      onSuccess: (data) => {
        recordSandboxStart({
          data,
          virtualMcpId,
          branch,
          setCurrentTaskBranch,
          setSeededPreviewUrl,
        });
      },
      onError: (err) => {
        console.error("[sandbox-lifecycle] self-heal failed:", err);
      },
    });
  }, [
    selfHealEligible,
    deadVmId,
    virtualMcpId,
    branch,
    startThreadId,
    startVmMutate,
    setCurrentTaskBranch,
    setSeededPreviewUrl,
  ]);

  // Wake: the sandbox on record stopped answering. SANDBOX_START resumes the
  // same handle, so dedup per unreachable episode, not per handle forever.
  const unreachableVmId =
    events.unreachable && !events.notFound
      ? (vmEntry?.sandboxHandle ?? null)
      : null;
  const wokenVmIdRef = useRef<string | null>(null);
  // oxlint-disable-next-line ban-use-effect/ban-use-effect -- re-arms the wake once the daemon answers again
  useEffect(() => {
    if (!events.unreachable) wokenVmIdRef.current = null;
  }, [events.unreachable]);
  const wakeEligible = shouldWakeUnreachable({
    executionEnabled,
    unreachable: events.unreachable,
    vmId: unreachableVmId,
    // oxlint-disable-next-line ban-ref-current-assignment/ban-ref-current-assignment -- read-only dedup probe; recorded inside effect after firing
    lastWokenVmId: wokenVmIdRef.current,
    isPending: startVm.isPending,
    userStopped,
  });
  // oxlint-disable-next-line ban-use-effect/ban-use-effect -- one-shot SANDBOX_START per unreachable episode
  useEffect(() => {
    if (!wakeEligible || !unreachableVmId || !virtualMcpId) return;
    // oxlint-disable-next-line ban-ref-current-assignment/ban-ref-current-assignment -- record the woken handle for this episode
    wokenVmIdRef.current = unreachableVmId;
    const args = buildSandboxStartArgs(virtualMcpId, branch, startThreadId);
    startVmMutate(args, {
      onSuccess: (data) => {
        recordSandboxStart({
          data,
          virtualMcpId,
          branch,
          setCurrentTaskBranch,
          setSeededPreviewUrl,
        });
      },
      onError: (err) => {
        console.error("[sandbox-lifecycle] wake failed:", err);
      },
    });
  }, [
    wakeEligible,
    unreachableVmId,
    virtualMcpId,
    branch,
    startThreadId,
    startVmMutate,
    setCurrentTaskBranch,
    setSeededPreviewUrl,
  ]);

  // Auto-retry: a *retryable* terminal claim failure (capacity/scheduling/
  // control-plane hiccup — not a bad image or crash-loop) reprovisions in place
  // a bounded number of times before falling through to the errored card, so
  // the common transient-infra failure self-heals without a user click.
  const claimRetryEligible = shouldAutoRetryClaim({
    executionEnabled,
    failedReason: failedPhase?.reason ?? null,
    attempts: claimRetryEpisode.count,
    isPending: startVm.isPending,
    userStopped,
    alreadyHandled: claimRetryEpisode.handled,
  });
  // oxlint-disable react/set-state-in-effect
  // A one-shot latch consuming a retry budget: running it during render would
  // fire it again on every re-render, which is the bug the `handled` flag exists
  // to prevent.
  // oxlint-disable-next-line ban-use-effect/ban-use-effect -- bridges the SSE failed phase into a one-shot bounded reprovision
  useEffect(() => {
    if (!failedPhase) {
      // Left the failed state (new claim in progress / ready) → re-arm so the
      // next distinct failure episode can fire its own retry. Bails out (same
      // reference) when already re-armed, so this doesn't cause a render loop.
      setClaimRetryEpisodeState((prev) =>
        prev.handled ? { ...prev, handled: false } : prev,
      );
      return;
    }
    if (!claimRetryEligible || !virtualMcpId) return;
    // Mark this episode handled (fires exactly once) and consume one retry
    // from this branch's boot budget.
    setClaimRetryEpisodeState((prev) => ({
      ...prev,
      handled: true,
      count: prev.count + 1,
    }));
    const args = buildSandboxStartArgs(virtualMcpId, branch, startThreadId);
    startVmMutate(args, {
      onSuccess: (data) => {
        recordSandboxStart({
          data,
          virtualMcpId,
          branch,
          setCurrentTaskBranch,
          setSeededPreviewUrl,
        });
      },
      onError: (err) => {
        console.error("[sandbox-lifecycle] claim auto-retry failed:", err);
      },
    });
  }, [
    failedPhase,
    claimRetryEligible,
    virtualMcpId,
    branch,
    startThreadId,
    startVmMutate,
    setCurrentTaskBranch,
    setSeededPreviewUrl,
  ]);
  // oxlint-enable react/set-state-in-effect

  // User-driven actions.
  const start = () => {
    if (!executionEnabled || !virtualMcpId) return;
    const args = buildSandboxStartArgs(virtualMcpId, branch, startThreadId);
    startVmMutate(args, {
      onSuccess: (data) => {
        recordSandboxStart({
          data,
          virtualMcpId,
          branch,
          setCurrentTaskBranch,
          setSeededPreviewUrl,
        });
      },
      onError: (err) => {
        console.error("[sandbox-lifecycle] user start failed:", err);
      },
    });
  };

  const stop = async () => {
    if (!executionEnabled || !virtualMcpId || !branch) return;
    if (!vmEntry) return;
    sandboxUserStop.mark(virtualMcpId, branch);
    try {
      await mcpClient.callTool({
        name: "SANDBOX_DELETE",
        arguments: {
          virtualMcpId,
          branch,
        },
      });
    } catch {
      // Best effort
    }
    invalidateVirtualMcpQueries(queryClient);
  };

  const restart = async () => {
    await stop();
    start();
  };

  // Retry / Resume: clear dedup refs and re-fire start. The drawer toolbar
  // calls onRetry for `errored` and onResume for `suspended`; both reduce
  // to the same operation in the provider.
  const retry = () => {
    // oxlint-disable-next-line ban-ref-current-assignment/ban-ref-current-assignment -- reset dedup so a fresh start can fire
    autoStartAttemptedForBranchRef.current = new Set();
    // oxlint-disable-next-line ban-ref-current-assignment/ban-ref-current-assignment -- reset dedup so self-heal can fire on next gone
    reprovisionedForVmIdRef.current = null;
    // Fresh auto-retry budget for the user-driven attempt.
    setClaimRetryEpisodeState({ branch, count: 0, handled: false });
    startVmReset();
    start();
  };
  const resume = retry;

  // Value is recomputed each render; React 19 Compiler handles memoization.
  const value: SandboxLifecycleValue = {
    branch,
    previewState,
    status,
    vmEntry,
    previewUrl,
    userStopped,
    start,
    stop,
    restart,
    retry,
    resume,
  };

  return value;
}
