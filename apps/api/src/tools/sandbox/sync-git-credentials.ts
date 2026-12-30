import type { RepositoryBinding } from "@decocms/shared/sdk/types";
import type { SandboxProvider } from "@decocms/sandbox/provider/agent-sandbox";
import type { StudioContext } from "../../core/studio-context";
import { RECONNECT_ERROR } from "../../oauth/token-refresh";
import { coAuthorFromStudioContext } from "../../lib/co-author-identity";
import { readBoundedText } from "../../lib/bounded-text";
import { decodeSandboxStartError } from "@decocms/shared/sandbox-start-errors";
import { secondaryRepoDirNames } from "@decocms/shared/secondary-repo-dirs";
import {
  buildCloneInfo,
  ensureGithubCloneToken,
} from "../../shared/github-clone-info";
import {
  cloneInfoForRepository,
  findRepositoryForBinding,
  repositoryUsesStudioCredentials,
} from "@/git-providers";
import {
  getThreadAdditionalRepositories,
  getThreadRepository,
} from "./thread-repo";

/** Matches the cap `sandbox-proxy.ts` applies to `/_sandbox/config` responses. */
const CONFIG_RESPONSE_MAX_BYTES = 10 * 1024 * 1024;

export class GitPushAuthError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "GitPushAuthError";
  }
}

/** The daemon no longer accepts Studio's token: it rebooted onto its snapshot's. */
export class SandboxTokenRejectedError extends Error {
  constructor(handle: string) {
    super(`sandbox ${handle} rejected its daemon token`);
    this.name = "SandboxTokenRejectedError";
  }
}

export function parseRepositoryBinding(
  metadata: Record<string, unknown> | null,
  connectionIds: readonly string[],
): RepositoryBinding | null {
  const repo = metadata?.repository as RepositoryBinding | undefined;
  if (!repo?.owner || !repo?.name) return null;
  if (!repo.connectionId) return repo;
  if (!connectionIds.includes(repo.connectionId)) return null;
  return repo;
}

interface SandboxCloneInfo {
  cloneUrl: string;
  gitUserName: string;
  gitUserEmail: string;
}

/**
 * A sandbox being reused gets a clone URL whose token outlives a long turn's
 * last push; GitHub App installation tokens live about an hour.
 */
const REUSE_TOKEN_BUFFER_MS = 30 * 60_000;

/**
 * Refreshes the GitHub token baked into the sandbox clone URL and patches the
 * running daemon config so git push can sync `origin` before publishing.
 * buildCloneInfo owns token refresh before baking the clone URL.
 */
export async function refreshSandboxGitCredentials(
  ctx: StudioContext,
  runner: Pick<SandboxProvider, "proxyDaemonRequest">,
  handle: string,
  repository: RepositoryBinding,
): Promise<void> {
  const info = await resolveSandboxCloneInfo(ctx, repository, {
    forceRefresh: true,
  });
  const operator = coAuthorFromStudioContext(ctx);
  await putSandboxConfig(runner, handle, {
    git: {
      repository: { cloneUrl: info.cloneUrl },
      identity: { userName: info.gitUserName, userEmail: info.gitUserEmail },
    },
    ...(operator ? { operator } : {}),
  });
}

/**
 * Gives every checkout of a sandbox that is being reused a clone URL with a
 * live token. Only `provider.ensure` bakes a fresh one, and reuse skips it, so
 * without this a long-lived VM keeps the tokens it cloned with and every push
 * fails once those expire. A token still cached costs one request per checkout,
 * which changes nothing.
 *
 * The thread is read on every call because `TASK_ADD_REPO` adds repositories
 * during a run. A checkout that fails never stops the others: the first one's
 * error is thrown, theirs are logged.
 */
export async function rotateReusedSandboxGitCredential(
  ctx: StudioContext,
  runner: Pick<SandboxProvider, "proxyDaemonRequest">,
  handle: string,
  threadId: string | undefined,
  /** The first checkout of a thread that has no repository of its own. */
  projectRepository: RepositoryBinding | null | undefined,
): Promise<void> {
  const primary =
    (await getThreadRepository(ctx, threadId)) ?? projectRepository;
  const secondaries = await getThreadAdditionalRepositories(ctx, threadId);
  const dirNames = secondaryRepoDirNames(secondaries);
  const freshness = { bufferMs: REUSE_TOKEN_BUFFER_MS };

  const others = Promise.all(
    secondaries.map(async (repository, i) => {
      try {
        const info = await resolveSandboxCloneInfo(ctx, repository, freshness);
        await setSecondaryOrigin(runner, handle, dirNames[i]!, info.cloneUrl);
      } catch (err) {
        console.warn(
          `[sandbox] git credential rotation for ${handle} failed in repos/${dirNames[i]}: ${err instanceof Error ? err.message : String(err)}`,
        );
      }
    }),
  );
  try {
    if (!primary) return;
    const { cloneUrl } = await resolveSandboxCloneInfo(ctx, primary, freshness);
    await putSandboxConfig(runner, handle, {
      git: { repository: { cloneUrl } },
    });
  } finally {
    await others;
  }
}

/** Under the reuse buffer, so a running sandbox's tokens always have 20+ minutes left. */
const RUN_TOKEN_CHECK_MS = 10 * 60_000;

/**
 * Rotates a sandbox's git tokens on an interval for as long as a run streams,
 * returning the stop. A token is minted when its repository is cloned and lives
 * an hour, so a longer run's checkpoints and pushes failed once it lapsed. A
 * rotation re-mints only inside the reuse buffer. Best-effort: a failed one
 * waits for the next.
 */
export function rotateGitCredentialWhileRunning(
  ctx: StudioContext,
  runner: Pick<SandboxProvider, "proxyDaemonRequest">,
  handle: string,
  threadId: string,
  projectRepository: RepositoryBinding | null | undefined,
  everyMs = RUN_TOKEN_CHECK_MS,
): () => void {
  const timer = setInterval(
    () =>
      void rotateReusedSandboxGitCredential(
        ctx,
        runner,
        handle,
        threadId,
        projectRepository,
      ).catch((err) =>
        console.warn(
          `[sandbox] git credential rotation for ${handle} failed: ${err instanceof Error ? err.message : String(err)}`,
        ),
      ),
    everyMs,
  );
  timer.unref?.();
  return () => clearInterval(timer);
}

async function resolveSandboxCloneInfo(
  ctx: StudioContext,
  repository: RepositoryBinding,
  freshness: { forceRefresh: true } | { bufferMs: number },
): Promise<SandboxCloneInfo> {
  const organizationId = ctx.organization?.id;
  if (!organizationId) {
    throw new GitPushAuthError(RECONNECT_ERROR);
  }

  // Studio-owned credentials refresh through the repository's provider account.
  const repositoryRecord = await findRepositoryForBinding(
    ctx.storage,
    organizationId,
    repository,
  );
  if (
    repositoryRecord &&
    (await repositoryUsesStudioCredentials(ctx.storage, repositoryRecord))
  ) {
    return cloneInfoForRepository(ctx, repositoryRecord, freshness).catch(
      (error) => {
        throw new GitPushAuthError(
          error instanceof Error ? error.message : RECONNECT_ERROR,
        );
      },
    );
  }

  const connectionId =
    repository.connectionId ?? repositoryRecord?.legacyConnectionId;
  if (!connectionId) {
    throw new GitPushAuthError(
      "Push requires a connected git account. Connect the repository's provider for this project and restart the sandbox.",
    );
  }

  await ensureGithubCloneToken({
    ctx,
    connectionId,
    organizationId,
    forceRefresh: "forceRefresh" in freshness,
    onLegacyMintError: (error) => {
      const message = error instanceof Error ? error.message : RECONNECT_ERROR;
      throw new GitPushAuthError(message);
    },
  });

  return buildCloneInfo(
    connectionId,
    repository.owner,
    repository.name,
    ctx.db,
    ctx.vault,
    "bufferMs" in freshness ? { bufferMs: freshness.bufferMs } : undefined,
  ).catch((error) => {
    // Strip buildCloneInfo's SANDBOX_START_ERROR_CODES prefix so it doesn't leak raw into the publish-dialog UI.
    const { code, message } = decodeSandboxStartError(
      error instanceof Error ? error.message : String(error),
    );
    throw code ? new GitPushAuthError(message) : error;
  });
}

async function putSandboxConfig(
  runner: Pick<SandboxProvider, "proxyDaemonRequest">,
  handle: string,
  patch: Record<string, unknown>,
): Promise<void> {
  const res = await runner.proxyDaemonRequest(handle, "/_sandbox/config", {
    method: "PUT",
    headers: new Headers({ "content-type": "application/json" }),
    body: JSON.stringify(patch),
  });

  if (res.status === 401) {
    await res.body?.cancel().catch(() => {});
    throw new SandboxTokenRejectedError(handle);
  }
  if (!res.ok) {
    const body = await readBoundedText(res, CONFIG_RESPONSE_MAX_BYTES).catch(
      () => res.statusText,
    );
    throw new Error(
      `Failed to refresh sandbox git credentials (${res.status}): ${body}`,
    );
  }
}

/**
 * Sets a secondary checkout's `origin`. Not through the config: the daemon
 * applies a new token there to the first checkout only. A clone writes `index`
 * last, so one without it is still being cloned and is skipped: it brings its
 * own token, and would fail if this held the lock on its config.
 */
async function setSecondaryOrigin(
  runner: Pick<SandboxProvider, "proxyDaemonRequest">,
  handle: string,
  dirName: string,
  cloneUrl: string,
): Promise<void> {
  const dir = `../repos/${dirName}`;
  const res = await runner.proxyDaemonRequest(handle, "/_sandbox/bash", {
    method: "POST",
    // No `x-thread-id`: it would point the org-fs links of another run in this
    // sandbox at this one.
    headers: new Headers({ "content-type": "application/json" }),
    body: JSON.stringify({
      command: `[ ! -e ${dir}/.git/index ] || git -C ${dir} remote set-url origin "$ORIGIN_URL"`,
      // Not in the command, whose text the daemon shows and logs.
      env: { ORIGIN_URL: cloneUrl },
    }),
  });
  if (!res.ok) throw new Error(`sandbox bash failed (${res.status})`);
  const { exitCode } = (await res.json()) as { exitCode?: number };
  if (exitCode !== 0) throw new Error(`git exited with ${exitCode}`);
}
