/**
 * The last repo snapshot that finished building for an org's repo and install
 * override, shared by every replica. Freestyle reads it when the snapshot for
 * the default branch's current head is not built yet, so a sandbox can start
 * from the previous one.
 * Storage-agnostic, like `RunnerStateStore`, so this package stays DB-free.
 */

export interface RepoSnapshotPointer {
  /** The base snapshot the repo snapshot was forked from; it names the image. */
  baseSnapshot: string;
  slug: string;
  /** The default-branch commit it was built from. */
  head: string;
  /** Hash of the repo's tracked lockfiles at `head`; null when not measured. */
  lockfileHash: string | null;
}

/** Which repo snapshot a pointer is for: one per org, repo and install. */
export interface RepoSnapshotRef {
  orgId: string;
  /** Normalized and credential-free. */
  repoUrl: string;
  /** The project's install override; null for the default install. */
  installCommand: string | null;
}

export interface RepoSnapshotStore {
  get(ref: RepoSnapshotRef): Promise<RepoSnapshotPointer | null>;
  /** Replaces the pointer: the last build to finish wins. */
  put(ref: RepoSnapshotRef, pointer: RepoSnapshotPointer): Promise<void>;
  /** Drops the pointer only while it still names `slug`. */
  forget(ref: RepoSnapshotRef, slug: string): Promise<void>;
}
