import type { SandboxImage } from "@decocms/shared/git-providers";
import type { VmSize } from "@decocms/shared/runtime-defaults";

/** Shared inputs and outputs for the hosted AgentSandboxProvider. */

export interface SandboxId {
  userId: string;
  /** Opaque routing key; compose via `composeSandboxRef()`. */
  projectRef: string;
}

/** Opaque handle; transport details stay inside AgentSandboxProvider. */
export interface Sandbox {
  handle: string;
  workdir: string;
  /**
   * Same as `provider.getPreviewUrl(handle)`, returned eagerly. Non-null as
   * long as the sandbox exists — the iframe may still show a connection
   * error if the dev server inside never binds (e.g. repo has no `dev`/
   * `start` script), which is what the UI's booting/ready state tracks.
   */
  previewUrl: string | null;
  /**
   * This sandbox is a pod adopted from its tenant's warm pool: the repository is
   * already cloned, dependencies installed, and the dev server running. False
   * for a cold pod, which is a bare checkout with nothing installed.
   *
   * Callers that put an agent inside the pod must say which of the two it got —
   * the model cannot tell without spending turns on it, and both guesses are
   * expensive (a needless cold start, or minutes polling a dead port).
   */
  warmPoolAdopted: boolean;
  /** Where the sandbox runs. */
  provider: SandboxProviderKind;
  /** Why it runs there, when `SandboxProviderRouter` had a choice to make. */
  placement?: SandboxPlacement;
  /** What an ensure with `recover` did. Absent on a provider that ignores it. */
  recovered?: "restarted" | "replaced";
}

export const SANDBOX_PLACEMENT_REASONS = [
  "existing",
  "requested",
  "split",
  "capacity",
  "fallback",
  "image",
  // No longer chosen, but a control plane on an older controller still sends it.
  "warm-pool",
  "freestyle-unavailable",
] as const;

export type SandboxPlacementReason = (typeof SANDBOX_PLACEMENT_REASONS)[number];

export interface SandboxPlacement {
  reason: SandboxPlacementReason;
  /** The provider whose ensure failed, when `reason` is `fallback`. */
  fallbackFrom?: SandboxProviderKind;
}

/** When omitted, no dev server is started; the default tool image is used. */
export interface Workload {
  runtime: "node" | "bun" | "deno";
  packageManager: "npm" | "pnpm" | "yarn" | "bun" | "deno";
  /**
   * User-pinned dev port. Omit when the user hasn't chosen one — the provider
   * uses its default.
   */
  devPort?: number;
  /** Subdirectory inside the repo where the package manager manifest lives (e.g. `apps/web`). */
  packageManagerPath?: string;
  /**
   * Replaces the package manager's install command. Runs in
   * `packageManagerPath` (repo root when unset). Absent = the default install.
   */
  installCommand?: string;
  /**
   * Replaces the dev-script lookup for the main app. Runs in
   * `packageManagerPath` (repo root when unset). Absent = `dev`/`start`.
   */
  devCommand?: string;
  /** Other monorepo apps to serve beside it, by path. Absent keeps what the sandbox has. */
  apps?: string[];
}

/**
 * What a sandbox is for. AgentSandboxProvider may size, pool, and place the two
 * differently.
 *
 * - `interactive` (default): a person is in the loop — dev server, preview URL,
 *   long-lived, one per (user, project).
 * - `harness-run`: one headless agent loop (Claude Code) dispatched to the
 *   in-pod daemon, torn down when the run settles. `cloneOnly` and the absent
 *   preview are consequences of this, not the definition of it.
 */
export type SandboxPurpose = "interactive" | "harness-run";

/**
 * One repository a sandbox checks out. Shared by the primary (`repo`) and the
 * extra checkouts (`extraRepos`), which the daemon treats identically apart
 * from where they land.
 */
export interface EnsureRepo {
  /**
   * Clone URL. May embed an OAuth credential via userinfo (e.g.
   * `https://x-access-token:TOKEN@github.com/...`) — `git clone` stores
   * the credential on the remote so subsequent fetch/pull/push from
   * inside the sandbox work without further plumbing. The embedded token
   * is short-lived (~1h GitHub App token); callers should pass a freshly
   * minted URL on every ensure. Resume/adopt paths forward the new credential
   * to the daemon so it rotates `origin` in place rather than leaving a stale
   * token.
   */
  cloneUrl: string;
  /**
   * GitHub connection backing `cloneUrl`. Persisted so the runner can
   * re-mint a fresh credential on autonomous recovery (pod recreation
   * under a live claim) instead of replaying the stale token baked into
   * `cloneUrl` at first provision. Absent for anonymous/public clones.
   */
  connectionId?: string;
  /**
   * First-class repository backing `cloneUrl` (Studio-owned credentials).
   * When set, re-minting goes through the repository's provider account and
   * `connectionId` is absent. Absent for legacy and anonymous clones.
   */
  repositoryId?: string;
  userName: string;
  userEmail: string;
  branch?: string;
  /** Human-readable label for logs/UI; no functional effect. */
  displayName?: string;
  /**
   * Resolved per-host PATs for fetching private git submodules whose remotes
   * the main clone's per-repo token can't reach. Delivered to the daemon on
   * the git-only config channel (never the env bag). Absent/empty → submodules
   * are only fetched if public. Like `cloneUrl`, these are resolved fresh on
   * every ensure.
   */
  submoduleCredentials?: { host: string; token: string }[];
  /**
   * Directory name, for a secondary checkout only. The caller sets it through
   * `secondaryRepoDirNames`; nothing derives it here. `TASK_ADD_REPO` names the
   * same repo mid-run and a pod re-provision names it again, and two rules
   * would move a checkout across a restart, breaking the paths the agent had
   * been using.
   */
  directoryName?: string;
  /**
   * When the credential in `cloneUrl` expires (epoch ms); absent when there is
   * none or it is unknown. A host keeps the credential for recovery until then.
   */
  credentialExpiresAt?: number;
}

/** Where a sandbox runs. See `SandboxProviderRouter`. */
export type SandboxProviderKind = "kubernetes" | "freestyle";

export interface EnsureOptions {
  /**
   * Where a NEW sandbox should run, when that provider is configured and can
   * serve the request. An existing sandbox stays where it is. Consumed by
   * `SandboxProviderRouter`; the providers themselves ignore it.
   */
  provider?: SandboxProviderKind;
  /**
   * What AgentSandboxProvider does with a claim left starting that never
   * becomes ready: `recreate` it in place (the default), or delete it and
   * `fail`. Set only by `SandboxProviderRouter` when it can fall back to
   * Freestyle, so a sandbox that cannot start on Kubernetes moves instead of
   * being recreated there again. Not on the wire and never persisted.
   */
  onStuckClaim?: "recreate" | "fail";
  /**
   * The sandbox's daemon has sent nothing since `silentSince` (epoch ms), so it
   * may be frozen: `restart` it from outside, keeping disk and memory, or
   * `replace` it with a new one cloned from the last push. Freestyle only.
   */
  recover?: { step: "restart" | "replace"; silentSince: number };
  /**
   * Defaults to `interactive` when absent. AgentSandboxProvider uses this to
   * decide the SandboxTemplate (memory ceiling) and the warm pool, so it has
   * to survive into the persisted opts a resurrected claim is rebuilt from.
   */
  purpose?: SandboxPurpose;
  /**
   * The image the primary repository asked for, defaulting to `default`.
   * AgentSandboxProvider turns it into a SandboxTemplate suffix — a claim can
   * override neither image nor resources, so each one is its own template —
   * and a non-default image opts out of tenant and warm pools, which are
   * built from the default image's template.
   *
   * Persisted alongside `purpose` for the same reason: a resurrected claim is
   * rebuilt from these opts and must land on the same image.
   */
  sandboxImage?: SandboxImage;
  /**
   * The synthetic isolation key, recorded as the claim's `git-branch`
   * ANNOTATION for operators reading `kubectl get sandboxclaim -o yaml`.
   *
   * NOT an identity input — the handle derives its slug and its hash from
   * `projectRef` alone (see `computeHandle`). Setting this wrong costs you a
   * misleading annotation, nothing more. It used to feed the handle's slug,
   * which is how a caller passing the derived git ref here instead of the
   * synthetic key got a second claim for one sandbox.
   *
   * Prefer it over `repo.branch` for the annotation: `repo.branch` is the real
   * git ref the daemon checks out, which for thread-scoped work is the derived
   * `sandbox/thread-*` name rather than the isolation key.
   */
  branch?: string;
  /**
   * Optional first-provisioning clone. `branch` post-clone:
   * fetch-from-origin-or-create.
   */
  repo?: EnsureRepo;
  /**
   * Extra repositories to check out beside `repo`, for an org whose work spans
   * several. Each needs a `displayName` — it names the directory. Ignored when
   * `repo` is absent: there is no primary to sit beside.
   */
  extraRepos?: EnsureRepo[];
  /** Sandbox image override. */
  image?: string;
  workload?: Workload;
  /**
   * Prepare the checkout only — no dependency install, no dev server. Must be
   * explicit and travel to the daemon: omitting `workload` is NOT enough,
   * because the daemon autodetects a package manager from the lockfile when the
   * config names none, and then installs.
   */
  cloneOnly?: boolean;
  /**
   * Start from a snapshot of `repo` with its dependencies installed and its
   * dev server running, rebuilt whenever its default branch moves. Freestyle only; ignored
   * elsewhere and without `repo`.
   */
  repoSnapshot?: boolean;
  /**
   * With `repoSnapshot`, while the default branch's current head has no
   * snapshot yet, start from the repo's last built one and bring it to the
   * head before the claim, so the daemon's install only adds what changed.
   * Without it, only a sandbox whose branch checkout fetches does that.
   */
  repoSnapshotFallback?: boolean;
  /**
   * The size of a new sandbox's VM; absent is `medium`. Freestyle only. An
   * existing VM keeps the size it was created with.
   */
  vmSize?: VmSize;
  /** Frozen for the sandbox's lifetime — changing requires recreate. */
  env?: Record<string, string>;
  /**
   * Tenant identity for cost attribution, surfaced as platform-native metadata
   * (k8s pod labels) so
   * downstream metrics pipelines can attribute resource usage to the owning
   * org/user. Optional — callers without an org context (smoke tests, internal
   * tool sandboxes) leave it unset and pods get only platform-level labels.
   *
   * `orgId`/`userId` are the stable IDs surfaced as k8s labels (label values
   * are charset-restricted, so UUIDs only). The remaining fields are
   * human-readable identity surfaced as k8s *annotations* (no charset limit) so
   * `kubectl describe sandboxclaim` and dashboards can show who owns a sandbox
   * without a join back to the DB. All optional — absent values are omitted.
   */
  tenant?: {
    orgId: string;
    userId: string;
    orgSlug?: string;
    orgName?: string;
    userEmail?: string;
    userName?: string;
  };
  /**
   * org-fs mount config (a JSON `OrgFsMountConfig`) relayed to the hosted
   * daemon so its privileged sidecar mounts the configured volumes. Absent
   * means no org-fs mount.
   */
  orgFsConfigJson?: string;
}

export interface ProxyRequestInit {
  method: string;
  headers: Headers;
  body: BodyInit | null;
  signal?: AbortSignal;
}

/**
 * How the infrastructure — not the daemon — saw a sandbox stop. An OOM kill is
 * the case that only exists here: the kernel SIGKILLs the process at the cgroup
 * limit, so the dying sandbox reports nothing and Studio just sees the stream
 * break.
 */
export interface PodTermination {
  /** k8s `terminated.reason`, e.g. `OOMKilled`, `Error`, `Completed`. */
  reason: string;
  oomKilled: boolean;
  exitCode?: number;
  /** The limit that was hit, as k8s spells it (`4Gi`). */
  memoryLimit?: string;
  /**
   * The kubelet's eviction message when `reason` is `Evicted`, verbatim — it
   * names the resource and the limit, e.g.
   * `Usage of EmptyDir volume "tmp" exceeds the limit "1Gi".`
   *
   * Without it an eviction is indistinguishable from any other lost pod, which
   * is how a run that filled a volume looked like "the sandbox went away".
   */
  evictionMessage?: string;
}

export function sandboxIdKey(id: SandboxId): string {
  return `${id.userId}:${id.projectRef}`;
}
