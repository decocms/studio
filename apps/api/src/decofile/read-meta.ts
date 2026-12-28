import { createHash } from "node:crypto";
import { repoIdentityKey } from "@decocms/shared/git-providers";
import type { RepoContentClient } from "@/git-providers";
import { getMerged, putMerged } from "./disk-cache";
import { createSingleFlight } from "./single-flight";

const metaFlight = createSingleFlight<string | null>();

/** Names the schema at `path` in a commit, here and in the copy a browser keeps. */
export function committedMetaKey(sha: string, path: string): string {
  return createHash("sha1")
    .update(JSON.stringify(["committed-meta-v1", sha, path]))
    .digest("hex");
}

/**
 * The schema committed at `sha`, or null when the site commits none. Resolve
 * `sha` from its branch on every request: that call is also what checks the
 * credential still reads the repository before a cached copy is served.
 */
export async function readCommittedMeta(
  client: RepoContentClient,
  sha: string,
  path: string,
): Promise<string | null> {
  const key = committedMetaKey(sha, path);
  return metaFlight.run(`${repoIdentityKey(client.repo)}:${key}`, async () => {
    const { host, path: repoPath } = client.repo;
    // Schemas often exceed the blob area's 1 MiB cap. The document area has
    // bounded admission and eviction too, with room for the complete schema.
    const cached = await getMerged(host, repoPath, key);
    if (cached !== null) return cached;
    const text = await client.readFileAtRef(sha, path);
    if (text !== null) await putMerged(host, repoPath, key, text);
    return text;
  });
}
