/**
 * Kysely-backed `RepoSnapshotStore`: one row per organization repository and
 * install override, naming the last Freestyle repo snapshot that finished
 * building for it. See packages/sandbox/server/provider/repo-snapshot-store.ts.
 */

import { sql, type Kysely } from "kysely";
import type {
  RepoSnapshotPointer,
  RepoSnapshotRef,
  RepoSnapshotStore,
} from "@decocms/sandbox/provider";
import type { Database } from "./types";

/** The row's key; the default install is stored as ''. */
function keyOf(ref: RepoSnapshotRef) {
  return {
    organization_id: ref.orgId,
    repo_url: ref.repoUrl,
    install_command: ref.installCommand ?? "",
  };
}

export class KyselyRepoSnapshotStore implements RepoSnapshotStore {
  constructor(private readonly db: Kysely<Database>) {}

  async get(ref: RepoSnapshotRef): Promise<RepoSnapshotPointer | null> {
    const key = keyOf(ref);
    const row = await this.db
      .selectFrom("sandbox_repo_snapshots")
      .select([
        "base_snapshot",
        "snapshot_slug",
        "head_commit",
        "lockfile_hash",
      ])
      .where("organization_id", "=", key.organization_id)
      .where("repo_url", "=", key.repo_url)
      .where("install_command", "=", key.install_command)
      .executeTakeFirst();
    if (!row) return null;
    return {
      baseSnapshot: row.base_snapshot,
      slug: row.snapshot_slug,
      head: row.head_commit,
      lockfileHash: row.lockfile_hash,
    };
  }

  async put(ref: RepoSnapshotRef, pointer: RepoSnapshotPointer): Promise<void> {
    const values = {
      base_snapshot: pointer.baseSnapshot,
      snapshot_slug: pointer.slug,
      head_commit: pointer.head,
      lockfile_hash: pointer.lockfileHash,
    };
    await this.db
      .insertInto("sandbox_repo_snapshots")
      .values({ ...keyOf(ref), ...values })
      .onConflict((oc) =>
        oc
          .columns(["organization_id", "repo_url", "install_command"])
          .doUpdateSet({ ...values, updated_at: sql`now()` }),
      )
      .execute();
  }

  async forget(ref: RepoSnapshotRef, slug: string): Promise<void> {
    const key = keyOf(ref);
    await this.db
      .deleteFrom("sandbox_repo_snapshots")
      .where("organization_id", "=", key.organization_id)
      .where("repo_url", "=", key.repo_url)
      .where("install_command", "=", key.install_command)
      .where("snapshot_slug", "=", slug)
      .execute();
  }
}
