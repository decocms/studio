/**
 * SANDBOX_START. Keyed by (userId, branch, "agent-sandbox") in the Virtual
 * MCP's `sandboxMap`, where `userId` is the sandbox's OWNER — the thread's
 * creator on a thread-scoped branch, so a member opening a teammate's thread
 * resumes that thread's single sandbox instead of booting a private copy of the
 * same git branch (see `resolveSandboxUserId`).
 * Branch is minted from the caller's
 * slug + a timestamp (`generateBranchName`) when omitted — a fresh identity, so
 * callers that have a branch must pass it or they get a second sandbox.
 */

import { markTurn } from "@/harnesses/turn-latency";
import { orgFlagEnabled } from "@decocms/shared/organization/schema";
import { sameRepositoryBinding } from "@decocms/shared/repository-binding";
import { z } from "zod";
import type { SandboxRecord } from "@decocms/shared/sdk";
import {
  composeSandboxRef,
  type EnsureOptions,
  type Sandbox,
  type SandboxProviderKind,
  type SandboxPurpose,
  type Workload,
} from "@decocms/sandbox/provider";
import type { SandboxProvider } from "@decocms/sandbox/provider/agent-sandbox";
import { ConfigRequestError } from "@decocms/sandbox/daemon-client";
import type { EnsureRepo } from "@decocms/sandbox/provider";
import type { SandboxImage } from "@decocms/shared/git-providers";
import { secondaryRepoDirNames } from "@decocms/shared/secondary-repo-dirs";
import { sleep } from "@decocms/shared/std";
import { defineTool } from "../../core/define-tool";
import {
  getUserId,
  requireAuth,
  requireOrganization,
  type StudioContext,
} from "../../core/studio-context";
import {
  readValidatedRuntimeEnv,
  resolveRuntimeConfig,
  type RuntimeConfigMeta,
} from "./helpers";
import { resolveAndPushEnv } from "./resolve-env";
import { resolveSubmoduleCredentials } from "./resolve-submodule-creds";
import {
  readSandboxMap,
  removeSandboxMapEntry,
  resolveVm,
} from "./sandbox-map";
import {
  findReusableRepoConnection,
  getRepoScope,
} from "@decocms/shared/github-repo-scope";
import {
  buildAnonymousCloneInfo,
  buildCloneInfo,
  ensureGithubCloneToken,
} from "../../shared/github-clone-info";
import {
  detectRepoRuntime,
  detectRepoRuntimeAnonymous,
} from "../../shared/github-runtime-detect";
import {
  branchUserLabel,
  generateBranchName,
} from "@decocms/shared/branch-name";
import { PACKAGE_MANAGER_CONFIG } from "@decocms/shared/runtime-defaults";
import { getAgentSandboxProvider } from "../../sandbox/lifecycle";
import { timeProvision } from "../../sandbox/provision-metrics";
import { stampRuntimeIfAbsent } from "../thread/stamp-runtime-if-absent";
import { parseThreadRuntime } from "@decocms/shared/thread/session-runtime";
import {
  flatSandboxRef,
  getThreadRepository,
  getThreadAdditionalRepositories,
  getThreadHeadRef,
  resolveSandboxUserId,
  removeThreadSandboxMapEntry,
  setThreadSandboxMapEntry,
  syntheticBranchToGitRef,
  threadIdFromBranch,
} from "./thread-repo";
import { pickGitBranch } from "../../sandbox/head-ref";
import { getSettings } from "../../settings";
import { getPublicUrl } from "../../core/server-constants";
import { mintOrgFsConfigJson } from "../../file-storage/mount/provisioning";
import { setSandboxMapEntry } from "./sandbox-map";
import { lookupRecordedSandbox } from "./recorded-sandbox";
import { isBoardRunThread } from "../task-board/task-run-context";
import {
  rotateReusedSandboxGitCredential,
  SandboxTokenRejectedError,
} from "./sync-git-credentials";
import {
  cloneInfoForRepository,
  findRepositoryForBinding,
  repositoryUsesStudioCredentials,
} from "@/git-providers";
import type { RepoCloneInfo } from "../../git-providers/credentials";
import { GitProviderError } from "../../git-providers/types";
import { credentialExpiresAt } from "@/sandbox/credential-push";
import type { RepositoryRecord } from "../../storage/repositories";
import {
  decodeSandboxStartError,
  encodeSandboxStartError,
  SANDBOX_START_ERROR_CODES,
} from "@decocms/shared/sandbox-start-errors";
import type { VirtualMCPUpdateData } from "../virtual/schema";

import type { RepositoryBinding } from "@decocms/shared/sdk";

type RepositoryMetadata = {
  repository?: RepositoryBinding | null;
};

export const SANDBOX_START = defineTool({
  name: "SANDBOX_START",
  description: "Start a sandbox with the connected repository and dev server.",
  annotations: {
    title: "Start VM Preview",
    readOnlyHint: false,
    destructiveHint: false,
    idempotentHint: false,
    openWorldHint: true,
  },
  _meta: { ui: { visibility: "app" } },
  inputSchema: z.object({
    virtualMcpId: z.string().describe("Virtual MCP ID"),
    branch: z
      .string()
      .min(1)
      .optional()
      .describe(
        "Git branch to check out. Pass the thread's branch whenever the caller has one: when omitted the handler mints a fresh `<user-slug>-<timestamp>` name, which becomes a SEPARATE sandbox from the one the thread's own branch resolves to. The resolved branch is returned in the response so callers can persist it.",
      ),
    threadId: z
      .string()
      .optional()
      .describe(
        "The session asking for a sandbox. A thread stamped `cms` is refused — that session reads and writes over the decofile API and a pod would be invisible to it. Optional: an unstamped (legacy) thread is always allowed, and so is a caller with no thread.",
      ),
    provider: z
      .enum(["kubernetes", "freestyle"])
      .optional()
      .describe(
        "Where to run a NEW sandbox, when that provider is configured and can run it; otherwise the other one is used. An existing sandbox stays where it is. Omitted: Kubernetes while it has room, else Freestyle.",
      ),
  }),
  outputSchema: z.object({
    previewUrl: z.string().nullable(),
    sandboxHandle: z.string(),
    branch: z.string(),
    isNewVm: z.boolean(),
  }),

  handler: async (input, ctx) => {
    requireAuth(ctx);
    const organization = requireOrganization(ctx);
    await ctx.access.check();
    const resolvedBranch =
      input.branch ?? generateBranchName(branchUserLabel(ctx.auth.user));

    // A CMS session must never provision: the pod it got would be unreachable
    // from its own surfaces. Only a LITERAL stamp refuses — an unstamped legacy
    // thread still has to be able to start one.
    const askingThreadId =
      threadIdFromBranch(resolvedBranch) ??
      input.threadId ??
      ctx.metadata?.threadId;
    if (askingThreadId) {
      const asking = await ctx.storage.threads
        .get(askingThreadId)
        .catch(() => null);
      const stamp = parseThreadRuntime(
        (asking?.metadata as { runtime?: unknown } | null)?.runtime,
      );
      if (stamp === "cms") {
        throw new Error(
          "This chat is a CMS session and does not use a sandbox. Start a coding session to get one.",
        );
      }
      if (
        await ctx.storage.demoBoard.isFrozenThread(
          organization.id,
          askingThreadId,
        )
      ) {
        throw new Error(
          "This run is frozen for the demo board and does not use a sandbox. Open its pull request preview instead.",
        );
      }
    }

    const userId = getUserId(ctx);
    if (!userId) throw new Error("User ID required");

    // Whose sandbox this is: the thread's creator for a thread-scoped branch, so
    // a member opening a teammate's thread resumes the ONE sandbox that thread
    // has instead of booting a private copy of the same git branch. `userId`
    // stays the caller for credential resolution + audit — see
    // resolveSandboxUserId.
    const sandboxUserId = await resolveSandboxUserId(
      ctx,
      resolvedBranch,
      userId,
    );

    const virtualMcp = await ctx.storage.virtualMcps.findById(
      input.virtualMcpId,
    );
    if (!virtualMcp || virtualMcp.organization_id !== organization.id) {
      throw new Error("Virtual MCP not found");
    }
    const metadata = (virtualMcp.metadata ?? {}) as Record<string, unknown>;

    const runner = await getAgentSandboxProvider(ctx);

    const existing: SandboxRecord | null = resolveVm(
      readSandboxMap(metadata),
      sandboxUserId,
      resolvedBranch,
    );

    // Thread-scoped repo wins over the agent's repo — reuse askingThreadId (not a re-derivation that drops input.threadId).
    const threadRepo = await getThreadRepository(ctx, askingThreadId);
    const repository =
      threadRepo ?? (metadata as RepositoryMetadata).repository ?? null;

    const { entry, isNewVm } = await provisionSandbox({
      ctx,
      userId,
      sandboxUserId,
      orgId: organization.id,
      virtualMcpId: input.virtualMcpId,
      branch: resolvedBranch,
      metadata,
      repository,
      threadRepos: await getThreadAdditionalRepositories(ctx, askingThreadId),
      askingThreadId,
      existing,
      runner,
      ...(input.provider ? { provider: input.provider } : {}),
    });
    // A pod means a coding session. This is the web's path — `ensureSandbox`'s
    // own drain never runs here — so record it where the id is known.
    if (askingThreadId) {
      void stampRuntimeIfAbsent(ctx, askingThreadId, "sandbox");
    }
    return {
      ...entry,
      branch: resolvedBranch,
      isNewVm,
    };
  },
});

/**
 * Reuse returns before `provider.ensure`, the only place a sandbox otherwise
 * gets a fresh git token. Best-effort: the turn still runs on the old token.
 * Returns false when the daemon rejected Studio's token, so the caller rebinds
 * the sandbox through `provider.ensure` instead of reusing it.
 */
async function rotateGitCredentialOnReuse(
  ctx: StudioContext,
  runner: SandboxProvider,
  handle: string,
  threadId: string | undefined,
  metadata: Record<string, unknown>,
): Promise<boolean> {
  try {
    await rotateReusedSandboxGitCredential(
      ctx,
      runner,
      handle,
      threadId,
      (metadata as RepositoryMetadata).repository,
    );
  } catch (err) {
    if (err instanceof SandboxTokenRejectedError) return false;
    console.warn(
      "[ensureSandbox] git credential rotation on reuse failed",
      err instanceof Error ? err.message : String(err),
    );
  }
  return true;
}

/**
 * Lazy provisioner for the always-on sandbox tools path. Mirrors SANDBOX_START's
 * flow but: (a) tolerates a missing GitHub repo (boots a blank sandbox),
 * and (b) takes a fast path when the existing sandboxMap entry already
 * matches — avoiding a full `provider.ensure` round-trip
 * on every fresh stream when the sandbox is already registered.
 */
export async function ensureSandbox(
  input: {
    virtualMcpId: string;
    branch: string;
    /**
     * What the sandbox is for. `harness-run` — one headless agent loop, no
     * preview — drops the application workload (install + dev server) from the
     * daemon config and, on the hosted runner, moves the pod onto the
     * agent-run SandboxTemplate + warm pool. Defaults to `interactive`.
     */
    purpose?: SandboxPurpose;
    /**
     * Fired only when this call actually has to provision a pod — i.e. the
     * resume fast path below did NOT hit. Callers that show a "booting the
     * sandbox" status use this so a warm resume doesn't announce a boot that
     * isn't happening. Best-effort: a throw here must not fail the ensure.
     */
    onColdStart?: () => Promise<void>;
    /**
     * The pod this call bound, once it is known: `warmPoolAdopted` means the
     * tenant warm pool handed over a pod that is already cloned, installed and
     * serving, rather than a bare `cloneOnly` checkout.
     *
     * A callback rather than a return field because `SandboxRecord` is
     * persisted (thread + agent metadata) and this is a fact about ONE claim,
     * not about the sandbox. Not fired on the resume fast path — no pod was
     * bound there, so a caller keeps whatever it already assumed.
     */
    onBound?: (info: Pick<Sandbox, "warmPoolAdopted" | "recovered">) => void;
    /**
     * Skip the resume fast path, for a caller that just lost this sandbox
     * mid-turn. A claim or VM that still exists says nothing about the daemon
     * behind it: a pod recreated under its claim, or a rebooted VM, comes back
     * on the shared bootstrap token and rejects ours. `provider.ensure` rebinds
     * it.
     */
    revalidate?: boolean;
    /** See `EnsureOptions.recover`. Needs `revalidate`. */
    recover?: EnsureOptions["recover"];
  },
  ctx: StudioContext,
): Promise<SandboxRecord> {
  // Storage writes below still go through the per-port authorization hooks.
  const {
    organization,
    userId,
    metadata,
    sandboxUserId,
    recordThreadId,
    agentEntry,
    existing,
  } = await lookupRecordedSandbox(input, ctx);

  const runner = await getAgentSandboxProvider(ctx);

  // A recorded entry is trusted only if a pod actually answers at it. Nothing
  // but SANDBOX_DELETE removes a cell, so an evicted pod leaves one behind
  // forever; probing it is what makes that self-healing rather than sticky.
  let revalidate = input.revalidate === true;
  if (existing && !revalidate) {
    // A probe that ERRORS is not evidence the pod is gone — treat it as alive,
    // the same way the events handler does. Reaping on a throttled control-plane
    // call would tear down a healthy sandbox and re-clone it from scratch.
    const alive = await runner.alive(existing.sandboxHandle).catch(() => true);
    // A stale sandbox goes on to `ensure`, which replaces it.
    const stale =
      alive &&
      ((await runner.stale?.(existing.sandboxHandle).catch(() => false)) ??
        false);
    if (stale) {
      revalidate = true;
    } else if (alive) {
      const accepted = await rotateGitCredentialOnReuse(
        ctx,
        runner,
        existing.sandboxHandle,
        recordThreadId,
        metadata,
      );
      if (accepted) return existing;
      revalidate = true;
    } else if (agentEntry) {
      await removeSandboxMapEntry(
        ctx.storage.virtualMcps,
        input.virtualMcpId,
        userId,
        sandboxUserId,
        input.branch,
      ).catch((err) => {
        console.warn("[ensureSandbox] failed to reap stale entry", err);
      });
    } else if (recordThreadId) {
      await removeThreadSandboxMapEntry(
        ctx,
        recordThreadId,
        sandboxUserId,
        input.branch,
      );
    }
  }

  // Thread-scoped repo wins over the agent's own repo: `load_repo` binds a repo
  // to the thread (the only place it can persist for the synthetic Decopilot
  // agent), and it's the per-conversation override for real repo-agents too.
  // Recover the thread id from the branch (`thread:<id>[/<conn>]`) so the
  // repo binding is found even on the frontend's SANDBOX_START auto-start path,
  // which doesn't set `ctx.metadata.threadId`. Falls back to the ctx value.
  const provisioningThreadId =
    threadIdFromBranch(input.branch) ?? ctx.metadata?.threadId;
  // A pod means a coding session; record it so the claim never has to guess.
  if (provisioningThreadId) {
    void stampRuntimeIfAbsent(ctx, provisioningThreadId, "sandbox");
  }
  const threadRepo = await getThreadRepository(ctx, provisioningThreadId);
  const repository =
    threadRepo ?? (metadata as RepositoryMetadata).repository ?? null;
  // Past the resume fast path: this call is a real boot, so tell the caller.
  await input.onColdStart?.().catch((err) => {
    console.warn(
      "[ensureSandbox] onColdStart callback failed",
      err instanceof Error ? err.message : String(err),
    );
  });
  const threadRepos = await getThreadAdditionalRepositories(
    ctx,
    provisioningThreadId,
  );
  const provision = (primary: RepositoryBinding | null) =>
    provisionSandbox({
      ctx,
      userId,
      sandboxUserId,
      orgId: organization.id,
      virtualMcpId: input.virtualMcpId,
      branch: input.branch,
      metadata,
      repository: primary,
      threadRepos,
      askingThreadId: provisioningThreadId,
      existing: revalidate ? existing : null,
      runner,
      ...(input.purpose ? { purpose: input.purpose } : {}),
      recover: input.recover,
    });
  let provisioned: Awaited<ReturnType<typeof provision>>;
  try {
    provisioned = await provision(repository);
  } catch (error) {
    // A repo Studio can't clone must not cost the run: boot blank, the way a
    // thread with no repo does. The credential is resolved before any pod is
    // claimed, so this provisions from scratch.
    if (
      !repository ||
      !(error instanceof Error) ||
      !decodeSandboxStartError(error.message).code
    )
      throw error;
    console.warn("[ensureSandbox] starting without the primary repository", {
      virtualMcpId: input.virtualMcpId,
      repo: `${repository.owner}/${repository.name}`,
      error: error.message,
    });
    provisioned = await provision(null);
  }
  input.onBound?.(provisioned);
  // A VM that was only rebound still has its other checkouts, on the tokens
  // they were cloned with: `provider.ensure` renews the first one alone.
  if (revalidate && threadRepos.length > 0) {
    await rotateGitCredentialOnReuse(
      ctx,
      runner,
      provisioned.entry.sandboxHandle,
      provisioningThreadId,
      metadata,
    );
  }
  return provisioned.entry;
}

type StartParams = {
  ctx: StudioContext;
  /** The caller. Resolves credentials (env secrets, submodule PATs) and stamps
   *  the audit fields on storage writes. */
  userId: string;
  /** Whose sandbox this is — the thread's creator for a thread-scoped branch,
   *  else the caller. Keys the claim, the runner state and the sandboxMap. See
   *  resolveSandboxUserId. */
  sandboxUserId: string;
  orgId: string;
  virtualMcpId: string;
  branch: string;
  metadata: Record<string, unknown>;
  repository: RepositoryBinding | null;
  /** The thread's secondary checkouts, accumulated by `TASK_ADD_REPO`. */
  threadRepos?: RepositoryBinding[];
  /** The thread this is for. A real branch doesn't name it, and the browser's
   *  call has it only in its input. */
  askingThreadId: string | undefined;
  existing: SandboxRecord | null;
  runner: SandboxProvider;
  /** See `ensureSandbox`'s `purpose`. `harness-run` implies checkout-only. */
  purpose?: SandboxPurpose;
  /** See SANDBOX_START's `provider`. */
  provider?: SandboxProviderKind;
  recover?: EnsureOptions["recover"];
};

/**
 * The `repository` row to clone through Studio-owned credentials, or null to
 * fall back to the legacy connection path — either because it's a bare
 * credentialless legacy binding (no account, no connection at all) or because
 * its account is actually servable by Studio.
 */
async function resolveStudioRepository(
  ctx: StudioContext,
  repository: RepositoryRecord | null,
  rawConnectionId: string | undefined,
): Promise<RepositoryRecord | null> {
  if (!repository) return null;
  const credentialless =
    repository.accountId === null &&
    !rawConnectionId &&
    !repository.legacyConnectionId;
  if (credentialless) return repository;
  return (await repositoryUsesStudioCredentials(ctx.storage, repository))
    ? repository
    : null;
}

/**
 * `EnsureRepo` entries for a thread's secondary checkouts.
 *
 * Skips the primary when it turns up in the list, so a repo cannot be cloned
 * twice into two directories. A repo whose connection has since gone is dropped
 * with a log rather than sent with a dead clone URL: one revoked connection
 * should cost its own checkout, never the pod.
 */
export async function buildExtraRepoOpts(args: {
  ctx: StudioContext;
  orgId: string;
  repos: RepositoryBinding[];
  primary: RepositoryBinding | null;
  gitUserName: string;
  gitUserEmail: string;
  submoduleCredentials: { host: string; token: string }[];
}): Promise<EnsureRepo[]> {
  const secondaries = args.repos.filter(
    (repo) => !args.primary || !sameRepositoryBinding(repo, args.primary),
  );
  const dirNames = secondaryRepoDirNames(secondaries);
  const out: EnsureRepo[] = [];
  for (const [i, repo] of secondaries.entries()) {
    try {
      /**
       * A secondary may come from either model, and the two can mix in one
       * sandbox: the daemon clones each checkout from its own credentialed
       * URL, so a GitHub primary alongside a GitLab secondary is just two
       * independent clones.
       */
      const repositoryRecord = await findRepositoryForBinding(
        args.ctx.storage,
        args.orgId,
        repo,
      );
      const studioRepository = await resolveStudioRepository(
        args.ctx,
        repositoryRecord,
        repo.connectionId,
      );
      const connectionId =
        repo.connectionId ?? repositoryRecord?.legacyConnectionId;
      if (!studioRepository && !connectionId) continue;
      const { cloneUrl, expiresAt } = studioRepository
        ? await cloneInfoForRepository(args.ctx, studioRepository, {
            forceRefresh: true,
          })
        : await buildCloneInfo(
            connectionId!,
            repo.owner,
            repo.name,
            args.ctx.db,
            args.ctx.vault,
          );
      out.push({
        cloneUrl,
        credentialExpiresAt: credentialExpiresAt(expiresAt),
        ...(studioRepository
          ? { repositoryId: studioRepository.id }
          : { connectionId: connectionId! }),
        userName: args.gitUserName,
        userEmail: args.gitUserEmail,
        displayName: studioRepository
          ? studioRepository.path
          : `${repo.owner}/${repo.name}`,
        directoryName: dirNames[i]!,
        submoduleCredentials: args.submoduleCredentials,
      });
    } catch (err) {
      console.warn(
        `[provisionSandbox] skipping secondary ${repo.owner}/${repo.name}:`,
        err instanceof Error ? err.message : err,
      );
    }
  }
  return out;
}

async function provisionSandbox(params: StartParams): Promise<{
  entry: SandboxRecord;
  isNewVm: boolean;
  warmPoolAdopted: boolean;
  recovered?: Sandbox["recovered"];
}> {
  const {
    ctx,
    userId,
    sandboxUserId,
    orgId,
    virtualMcpId,
    branch,
    metadata,
    threadRepos,
    askingThreadId,
    existing,
    runner,
    purpose,
    provider,
  } = params;
  const turnId = threadIdFromBranch(branch) ?? ctx.metadata?.threadId;
  const mark = (stage: string) =>
    turnId && markTurn(turnId, `provision:${stage}`);
  // A card's run writes nothing on its project. It checks out the card's
  // repository, which may not be the project's, and a project collects a run
  // per card: each would stay in its branch picker and hide the member's own
  // sandbox from what looks for the newest one.
  const cardRun = isBoardRunThread(
    askingThreadId
      ? await ctx.storage.threads.get(askingThreadId).catch(() => null)
      : null,
  );
  // One agent loop needs the checkout, not the install + dev server.
  const cloneOnly = purpose === "harness-run";
  // Set from the primary repository below, once it is resolved.
  let sandboxImage: SandboxImage = "default";

  // A recorded connectionId can dangle — deleting a connection (force-delete,
  // or another agent's delete tearing down its repo-scoped child) removes
  // aggregation rows but never rewrites `metadata.repository` on other agents
  // that recorded it — and the clone path below fails loudly on a connectionId
  // with no connection behind it. Re-point at a live connection covering the
  // same repo when one exists.
  const repository = params.repository
    ? await healDanglingRepoConnection({
        ctx,
        orgId,
        virtualMcpId,
        userId,
        repository: params.repository,
      })
    : null;

  let {
    runtime,
    packageManager,
    port,
    packageManagerPath,
    apps,
    installCommand,
    devCommand,
  } = resolveRuntimeConfig(metadata);

  // Submodules and private package deps live in repos a per-repo clone token
  // can't reach. Read off the ORG, not this agent: a task-board run's sandbox
  // may be Decopilot's, which has no metadata to hold them (migration 222).
  const orgSettings = await ctx.storage.organizationSettings.get(orgId);
  const submoduleCredentials = await resolveSubmoduleCredentials({
    ctx,
    orgId,
    userId,
    entries: orgSettings?.submodule_credentials,
  });

  // Skip clone + lockfile probe entirely when no repo is connected — the
  // sandbox boots blank.
  let repoOpts:
    | {
        cloneUrl: string;
        connectionId?: string;
        repositoryId?: string;
        userName: string;
        userEmail: string;
        branch: string;
        displayName: string;
        submoduleCredentials?: { host: string; token: string }[];
        credentialExpiresAt?: number;
      }
    | undefined;

  if (repository) {
    // Studio-owned credentials mint through the repository's provider account.
    const repositoryRecord = await findRepositoryForBinding(
      ctx.storage,
      orgId,
      repository,
    );
    // The PRIMARY repo decides the image: one pod, one toolchain. A secondary
    // checkout that wanted another image does not get one, and saying so here
    // beats a sandbox that silently disagrees with one of its repos.
    sandboxImage = repositoryRecord?.sandboxImage ?? "default";
    const studioRepository = await resolveStudioRepository(
      ctx,
      repositoryRecord,
      repository.connectionId,
    );

    const connectionId =
      repository.connectionId ??
      repositoryRecord?.legacyConnectionId ??
      undefined;

    // Legacy repo-scoped children may mint through their source connection here.
    // buildCloneInfo and detectRepoRuntime refresh OAuth-shaped tokens before
    // using them, including refreshable repo-scoped GitHub children.
    if (!studioRepository && connectionId) {
      await ensureGithubCloneToken({
        ctx,
        connectionId,
        organizationId: orgId,
        forceRefresh: true,
        onLegacyMintError: (error) => {
          // Swallow + log: a failed mint intentionally falls through to
          // buildCloneInfo's own "No GitHub token found" throw below (sandbox
          // start fails loudly — never an unauthenticated clone).
          console.error(
            "[provisionSandbox] repo-scoped legacy token mint failed",
            {
              connectionId,
              error: (error as Error).message,
            },
          );
        },
      });
    }

    // Connection-backed (authenticated) vs public-clone (anonymous). The
    // daemon's clone behavior is identical — only the URL and identity
    // change. Push-back fails in the anonymous case; that's the documented
    // trade-off of linking a repo without a GitHub connection.
    const { cloneUrl, gitUserName, gitUserEmail, expiresAt } = studioRepository
      ? await studioCloneInfo(ctx, studioRepository)
      : connectionId
        ? await buildCloneInfo(
            connectionId,
            repository.owner,
            repository.name,
            ctx.db,
            ctx.vault,
          )
        : buildAnonymousCloneInfo(repository.owner, repository.name);

    // Lockfile probe only when metadata has no PM. Used to be client-side in
    // the repo picker, but that introduced a race — SANDBOX_START fired from the
    // auto-start paths before `runtime` landed in metadata, and the daemon
    // got baked clone-only (no install, no dev server, UI stuck on setup).
    // Running it here piggybacks on the same request so the baked workload
    // always matches the detected PM; the result is persisted so subsequent
    // starts skip the probe.
    // Studio-credentialed repos skip the probe: the daemon reads the lockfile.
    if (!packageManager && !studioRepository) {
      const detected = connectionId
        ? await detectRepoRuntime(
            connectionId,
            repository.owner,
            repository.name,
            ctx.db,
            ctx.vault,
          )
        : await detectRepoRuntimeAnonymous(repository.owner, repository.name);
      if (detected) {
        packageManager = detected.packageManager;
        runtime = PACKAGE_MANAGER_CONFIG[detected.packageManager].runtime;
        port = detected.devPort ?? port;
        if (!cardRun) {
          await persistDetectedRuntime(
            ctx,
            virtualMcpId,
            userId,
            detected.packageManager,
            detected.devPort,
          );
        }
      }
    }

    // The git branch the daemon actually checks out and pushes. A synthetic
    // isolation key (thread:*) maps to a real, deterministic ref so work is
    // persisted to git on its own branch — never the repo default. The isolation
    // key itself (projectRef, handle, sandboxMap) stays synthetic below.
    //
    // A recorded `headRef` (the branch a live daemon last reported for this
    // thread — e.g. the PR branch the Super Agent committed on) wins over the
    // derived ref: the derived ref may never have been pushed, in which case
    // cloning it forks from the repo default and the preview serves pre-change
    // code while the work sits on the PR branch. Flagged off by default.
    const stickyHeadRef = getSettings().sandboxStickyHeadRefEnabled;
    const gitBranch = pickGitBranch({
      branch,
      derivedRef: syntheticBranchToGitRef(branch, {
        flat: flatSandboxRef(repositoryRecord?.provider),
      }),
      recordedHeadRef: stickyHeadRef
        ? await getThreadHeadRef(ctx, threadIdFromBranch(branch))
        : null,
      sticky: stickyHeadRef,
    });

    repoOpts = {
      cloneUrl,
      credentialExpiresAt: credentialExpiresAt(expiresAt),
      // Persisted so the runner can re-mint on recovery; absent for anonymous.
      ...(studioRepository
        ? { repositoryId: studioRepository.id }
        : connectionId
          ? { connectionId }
          : {}),
      userName: gitUserName,
      userEmail: gitUserEmail,
      branch: gitBranch,
      displayName: studioRepository
        ? studioRepository.path
        : `${repository.owner}/${repository.name}`,
      // Always set, empty included — see buildConfigPayload: an absent field
      // means "keep current" to the daemon, which would make a revoked PAT
      // outlive its deletion.
      submoduleCredentials,
    };
  }

  // The secondaries this thread accumulated through `TASK_ADD_REPO`. Sent on
  // every provision, so a recreated pod gets every checkout back instead of
  // just the primary. Their clone URLs are minted here for the same reason the
  // primary's are: the embedded token lives an hour.
  const extraRepos = await buildExtraRepoOpts({
    ctx,
    orgId,
    repos: threadRepos ?? [],
    primary: repository,
    gitUserName: repoOpts?.userName ?? "",
    gitUserEmail: repoOpts?.userEmail ?? "",
    submoduleCredentials,
  });

  // Missing workload = clone-only; the runner picks its default. `devPort` is
  // omitted unless the user explicitly pinned one.
  const workload: Workload | undefined =
    runtime && packageManager && !cloneOnly
      ? {
          runtime,
          packageManager,
          ...(port !== null ? { devPort: Number(port) } : {}),
          ...(packageManagerPath ? { packageManagerPath } : {}),
          ...(installCommand ? { installCommand } : {}),
          ...(devCommand ? { devCommand } : {}),
          ...(orgFlagEnabled(orgSettings?.flags, "multi_app_preview")
            ? { apps }
            : {}),
        }
      : undefined;

  const projectRef = composeSandboxRef({
    orgId,
    virtualMcpId,
    branch,
  });

  // Org-fs mounts: mint an fs-scoped token and build the daemon config payload.
  // Hosted pods mount through the privileged org-fs sidecar shipped in the
  // default deployment. Guarded inside the helper: a mint failure → undefined
  // → no mounting, never breaks provisioning.
  //
  // DISABLE_ORGFS_MOUNTS is a debug escape hatch (opt-out, default off): it
  // skips provisioning the mount so a sandbox boots without org-fs, for
  // low-level mount debugging. NOT a supported "org-fs-off" product mode —
  // the prompt/tools still assume org-fs, so the agent's `/app/org/` paths
  // just won't exist while it's set.
  const wantsOrgFs = !getSettings().orgFsMountsDisabled;
  // ctx.organization is unset on the decopilot vm-tools dispatch path (the
  // org travels as the `orgId` param there) — resolve the slug from the row
  // so chat-ephemeral sandboxes get mounts too.
  let orgFsConfigJson: string | undefined;
  if (wantsOrgFs) {
    const orgSlug =
      ctx.organization?.slug ??
      (
        await ctx.db
          .selectFrom("organization")
          .select(["slug"])
          .where("id", "=", orgId)
          .executeTakeFirst()
      )?.slug;
    if (orgSlug) {
      orgFsConfigJson = await mintOrgFsConfigJson(ctx, {
        orgSlug,
        orgId,
        baseUrl: getPublicUrl(),
      });
    }
  }

  // Ask before claiming: a sandbox the cluster cannot place sits `Pending`
  // (`FailedScheduling: Insufficient memory`) until the readiness wait's
  // scheduling timeout fails the run. On a node with room for 4, an 8-card auto-fix produced 4
  // failures that way, and each retry re-entered the same full node. Waiting
  // here turns over-admission into a queue. Bounded well under the readiness
  // timeout this call already tolerates, so it adds no new liveness risk; past
  // the bound the error is phrased for the task-board retry to recognize as
  // infrastructure.
  // Timed with the ensure: the wait is part of what a Kubernetes sandbox costs.
  const sandbox = await timeProvision(
    {
      start: existing ? "resume" : "fresh",
      purpose: purpose ?? "interactive",
    },
    async () => {
      mark("prep");
      await waitForSchedulableCapacity(runner);
      mark("capacity");
      return ensureOrRephrase(
        runner,
        { userId: sandboxUserId, projectRef },
        {
          // Annotation only — the handle comes from `projectRef`, which already
          // carries this branch, so runner and proxy agree without being told.
          branch,
          repo: repoOpts,
          extraRepos,
          workload,
          // Explicit, not implied by the absent `workload`: the daemon autodetects a
          // package manager from the lockfile when the config names none, so an
          // omitted workload still installed (404 packages, competing with the run
          // that only wanted the checkout).
          cloneOnly,
          // Every org: a new Freestyle sandbox forks its repo's snapshot,
          // already cloned, installed and serving. While the default branch's
          // head has none, it forks the previous one when the claim's checkout
          // fetches, or with `sandbox_snapshot_fallback` brings it to the
          // head first; otherwise it clones fresh (see pickRepoSnapshot).
          // STUDIO_SANDBOX_REPO_SNAPSHOTS=false turns it off fleet-wide.
          ...(getSettings().sandboxRepoSnapshotsEnabled
            ? {
                repoSnapshot: true,
                ...(orgFlagEnabled(
                  orgSettings?.flags,
                  "sandbox_snapshot_fallback",
                )
                  ? { repoSnapshotFallback: true }
                  : {}),
              }
            : {}),
          ...(purpose ? { purpose } : {}),
          ...(provider ? { provider } : {}),
          ...(params.recover ? { recover: params.recover } : {}),
          // Absent is `medium`; the metadata column is JSON, so only `small` is trusted.
          ...((metadata as RuntimeConfigMeta).runtime?.vmSize === "small"
            ? { vmSize: "small" as const }
            : {}),
          ...(sandboxImage !== "default" ? { sandboxImage } : {}),
          tenant: {
            orgId,
            // The sandbox's owner, so the pod's `user_id` label/metric matches the
            // claim handle it answers on.
            userId: sandboxUserId,
            ...(ctx.organization?.slug
              ? { orgSlug: ctx.organization.slug }
              : {}),
            ...(ctx.organization?.name
              ? { orgName: ctx.organization.name }
              : {}),
            ...(ctx.auth.user?.email ? { userEmail: ctx.auth.user.email } : {}),
            ...(ctx.auth.user?.name ? { userName: ctx.auth.user.name } : {}),
          },
          ...(orgFsConfigJson ? { orgFsConfigJson } : {}),
        },
      );
    },
  );

  // Resolve declared env (literals + secret refs) and push to the daemon
  // *before* it can start install/dev. Daemon deep-merges, so resuming an
  // already-claimed sandbox stays idempotent.
  mark("provider-ensure");
  const envEntries = readValidatedRuntimeEnv(metadata);
  await resolveAndPushEnv({
    ctx,
    runner,
    handle: sandbox.handle,
    orgId,
    userId,
    entries: envEntries,
  });
  mark("env");

  // Preserve `createdAt` across resumes so the booting overlay's elapsed
  // timer doesn't reset on re-run.
  const isResume = !!existing && existing.sandboxHandle === sandbox.handle;
  const createdAt =
    isResume && existing?.createdAt ? existing.createdAt : Date.now();

  const runtimeSelected =
    (metadata as RuntimeConfigMeta).runtime?.selected ?? null;
  const runtimePort = (metadata as RuntimeConfigMeta).runtime?.port ?? null;
  const runtimePath = (metadata as RuntimeConfigMeta).runtime?.path ?? null;

  const entry: SandboxRecord = {
    sandboxHandle: sandbox.handle,
    previewUrl: sandbox.previewUrl,
    createdAt,
    startedWith: {
      packageManager: runtimeSelected,
      port: runtimePort,
      path: runtimePath,
      apps: workload?.apps ?? null,
      installCommand,
      devCommand,
    },
  };

  if (!cardRun) {
    await setSandboxMapEntry(
      ctx.storage.virtualMcps,
      virtualMcpId,
      userId,
      sandboxUserId,
      branch,
      entry,
    );
  }
  // Thread-scoped branch: the agent write above is a no-op for the synthetic
  // Decopilot agent, so also persist the record on the thread — the only place
  // the frontend reads previewUrl/handle from for these sandboxes. Applies to
  // EVERY provisioning path (load_repo, SANDBOX_START auto-start, fs tools).
  // ctx fallback: a `pinnedRef` run is keyed by a real git ref, not `thread:<id>`.
  const threadId = cardRun
    ? askingThreadId
    : (threadIdFromBranch(branch) ?? ctx.metadata?.threadId);
  if (threadId) {
    await setThreadSandboxMapEntry(ctx, threadId, sandboxUserId, branch, entry);
  }

  mark("map-writes");
  // Different handle = new sandbox (stale entry / orphan recovery / state miss).
  const isNewVm = !existing || existing.sandboxHandle !== sandbox.handle;
  const { warmPoolAdopted, recovered } = sandbox;
  return { entry, isNewVm, warmPoolAdopted, recovered };
}

/**
 * Falls back to a live connection covering the same repo when the recorded
 * `repository.connectionId` no longer resolves (see the call site for how it
 * dangles). Org-shared connections win — findReusableRepoConnection. The heal
 * is persisted back onto the agent's metadata (best-effort) so every other
 * consumer of the recorded id — git publish, credential sync, the companion
 * repo-reuse plan — reads the live connection too, instead of re-healing here
 * on every start. With no replacement the repo is returned unchanged and
 * buildCloneInfo keeps failing loudly (GITHUB_NOT_AUTHENTICATED → the client's
 * reconnect affordance); stripping the id would silently downgrade a private
 * repo to an anonymous clone that can't push.
 */
async function healDanglingRepoConnection(params: {
  ctx: StudioContext;
  orgId: string;
  virtualMcpId: string;
  userId: string;
  repository: RepositoryBinding;
}): Promise<RepositoryBinding> {
  const { ctx, orgId, virtualMcpId, userId, repository } = params;
  if (!repository.connectionId) return repository;
  const recorded = await ctx.storage.connections.findById(
    repository.connectionId,
    orgId,
  );
  if (recorded) return repository;

  const { items } = await ctx.storage.connections.list(orgId);
  const replacement = findReusableRepoConnection(
    items,
    repository.owner,
    repository.name,
  );
  if (!replacement) {
    console.warn(
      "[provisionSandbox] recorded repo connection no longer exists and no live connection covers the repo",
      { virtualMcpId, connectionId: repository.connectionId },
    );
    return repository;
  }
  console.warn("[provisionSandbox] healed dangling repo connection", {
    virtualMcpId,
    staleConnectionId: repository.connectionId,
    connectionId: replacement.id,
  });

  // Persist only while the agent's own metadata still records the stale id —
  // a thread-scoped repo or a concurrent update must not be overwritten.
  try {
    const virtualMcp = await ctx.storage.virtualMcps.findById(virtualMcpId);
    const meta = (virtualMcp?.metadata ?? {}) as Record<string, unknown>;
    const current = (meta as RepositoryMetadata).repository;
    if (current?.connectionId === repository.connectionId) {
      const scope = getRepoScope(replacement);
      await ctx.storage.virtualMcps.update(virtualMcpId, userId, {
        metadata: {
          ...meta,
          repository: {
            ...current,
            connectionId: replacement.id,
            ...(scope ? { installationId: scope.installationId } : {}),
          },
        } as VirtualMCPUpdateData["metadata"],
      });
    }
  } catch (err) {
    console.warn(
      "[provisionSandbox] failed to persist healed repo connection",
      {
        virtualMcpId,
        error: (err as Error).message,
      },
    );
  }

  return { ...repository, connectionId: replacement.id };
}

/**
 * Writes back the detected runtime so subsequent SANDBOX_STARTs for this virtual
 * MCP skip the GitHub probe and the client surfaces the resolved PM. Shape
 * matches what the picker previously wrote (`{ selected, port }`), so
 * readers (resolveRuntimeConfig, any client inspectors) keep working.
 */
async function persistDetectedRuntime(
  ctx: StudioContext,
  virtualMcpId: string,
  actingUserId: string,
  packageManager: string,
  devPort: string | null,
): Promise<void> {
  const virtualMcp = await ctx.storage.virtualMcps.findById(virtualMcpId);
  if (!virtualMcp) return;
  const meta = (virtualMcp.metadata ?? {}) as Record<string, unknown>;
  await ctx.storage.virtualMcps.update(virtualMcpId, actingUserId, {
    metadata: {
      ...meta,
      runtime: { selected: packageManager, port: devPort },
    } as VirtualMCPUpdateData["metadata"],
  });
}

/** How long `ensureSandbox` waits for the cluster to have room. A cluster
 *  still full after this needs nodes, not patience — the run fails and the
 *  task-board retry re-dispatches it with backoff. */
const CAPACITY_WAIT_MS = 150_000;
/** Re-ask this often. The provider caches its answer (3s), so this is the poll
 *  rate that matters. */
const CAPACITY_POLL_MS = 5_000;

/**
 * Park until the provider says another sandbox can actually be scheduled.
 *
 * The signal is the scheduler's own verdict on pods it already refused to place
 * (see `capacity.ts`), so it is lagging by one admission: the first
 * over-subscribed claim is still made, and it is what makes this false for
 * everyone behind it. That is the trade — one run pays the readiness timeout
 * instead of every run in the burst.
 */
/**
 * `runner.ensure`, with daemon-config failures rephrased for the caller.
 *
 * A `ConfigRequestError` is the bootstrap handshake failing against the pod —
 * most often a sentinel 401, meaning the pool handed out a pod already bound to
 * another claim. The runner already tore the claim down, so the correct next
 * step is another attempt on a different pod. Two callers need that said in
 * words: the task board decides a retry by matching the message
 * (`isTransientRunFailure` — "sandbox provisioning failed" is one of its
 * patterns), and the agent gets this as a tool error, where the raw
 * `/_sandbox/config returned 401: {"error":"unauthorized"}` reads as a bug in
 * the tool call it just made and it stops using the filesystem instead of
 * retrying. The status stays in the message for the logs; `cause` keeps the
 * original for anything that wants it.
 */
export async function ensureOrRephrase(
  runner: SandboxProvider,
  ...args: Parameters<SandboxProvider["ensure"]>
): Promise<Awaited<ReturnType<SandboxProvider["ensure"]>>> {
  try {
    return await runner.ensure(...args);
  } catch (err) {
    if (!(err instanceof ConfigRequestError)) throw err;
    throw new Error(
      `sandbox provisioning failed: the sandbox pod rejected the bootstrap handshake (HTTP ${err.status}). The claim was released; retrying gets a different pod.`,
      { cause: err },
    );
  }
}

export async function waitForSchedulableCapacity(
  runner: SandboxProvider,
): Promise<void> {
  const deadline = Date.now() + CAPACITY_WAIT_MS;
  let logged = false;
  while (!(await runner.hasSchedulableCapacity())) {
    if (Date.now() >= deadline) {
      // Phrased so the task-board's `isTransientRunFailure` recognizes it: this
      // is capacity, not the task's fault, so the card must be retried.
      throw new Error(
        "sandbox provisioning failed: the cluster has had no room to schedule " +
          `another sandbox for ${Math.round(CAPACITY_WAIT_MS / 1000)}s`,
      );
    }
    if (!logged) {
      logged = true;
      console.warn(
        "[ensureSandbox] waiting for cluster capacity — a sandbox pod cannot be scheduled right now",
      );
    }
    await sleep(CAPACITY_POLL_MS);
  }
}

/**
 * Clone credentials from a first-class repository, surfaced with the same
 * typed error codes the legacy path emits so the client's reconnect / relink
 * affordances keep working.
 */
async function studioCloneInfo(
  ctx: StudioContext,
  repository: RepositoryRecord,
): Promise<RepoCloneInfo> {
  try {
    return await cloneInfoForRepository(ctx, repository, {
      forceRefresh: true,
    });
  } catch (error) {
    if (error instanceof GitProviderError) {
      const code =
        error.status === 404
          ? SANDBOX_START_ERROR_CODES.githubConnectionMissing
          : SANDBOX_START_ERROR_CODES.githubNotAuthenticated;
      throw new Error(encodeSandboxStartError(code, error.message));
    }
    throw error;
  }
}
