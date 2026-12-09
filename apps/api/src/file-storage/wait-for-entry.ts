import { RetryError, retry } from "@decocms/shared/std";
import type { OrgFsEntry } from "../storage/org-fs";
import type { OrgFs } from "./org-fs";

/**
 * ponytail: how long a just-written file may take to show up. A sandbox
 * writes the home folder through rclone with `--vfs-write-back 1s`
 * (packages/sandbox/orgfs/README.md), so a file it just saved lands about a
 * second later, plus the upload. A bound well past that, not a sync protocol.
 */
const SANDBOX_WRITE_WAIT_MS = 6_000;
const POLL_MS = 500;

/**
 * `path`'s entry, waiting up to `timeoutMs` for it to appear: a file the
 * sandbox just saved may still be in rclone's write-back. Returns at once when
 * the entry is there, null when it never shows up; any other error throws as
 * it would from `stat`.
 */
export async function waitForEntry(
  fs: Pick<OrgFs, "stat">,
  volume: string,
  path: string,
  { timeoutMs = SANDBOX_WRITE_WAIT_MS, pollMs = POLL_MS } = {},
): Promise<OrgFsEntry | null> {
  const missing = new Error(`No such path: ${path}`);
  try {
    return await retry(
      async () => (await fs.stat(volume, path)) ?? Promise.reject(missing),
      {
        maxAttempts: Math.floor(timeoutMs / pollMs) + 1,
        minTimeout: pollMs,
        maxTimeout: pollMs,
        multiplier: 1,
        jitter: 0,
        isRetriable: (err) => err === missing,
      },
    );
  } catch (err) {
    if (err instanceof RetryError && err.cause === missing) return null;
    throw err;
  }
}
