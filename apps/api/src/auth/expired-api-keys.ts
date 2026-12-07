/**
 * Delete API keys whose `expiresAt` has passed.
 *
 * Better Auth's own sweep (`auth.api.deleteAllExpiredApiKeys`, also run on
 * every key create/update/delete) never deletes anything on Postgres: it
 * filters with `expiresAt <> NULL` next to `expiresAt < now`, and the Kysely
 * adapter turns that into `"expiresAt" <> $1` bound to NULL, which is never
 * true. Expired keys already fail verification, so this is about the table:
 * every sandbox run, tool sync and org-fs mount mints a short-lived key, and
 * without a working sweep they stay forever.
 *
 * Keys with no `expiresAt` are long-lived on purpose (default-org connection
 * tokens, webhook trigger tokens, user keys created without an expiry) and are
 * never touched here.
 */

import { type Kysely, sql } from "kysely";
import type { Database } from "../storage/types";

const DEFAULT_BATCH_SIZE = 5000;

export async function deleteExpiredApiKeys(
  db: Kysely<Database>,
  options: { now?: Date; batchSize?: number } = {},
): Promise<number> {
  const now = options.now ?? new Date();
  const batchSize = options.batchSize ?? DEFAULT_BATCH_SIZE;
  let total = 0;
  for (;;) {
    // Batched so the first run on a large backlog doesn't hold one long
    // transaction; SKIP LOCKED lets every replica run this at the same time.
    const result = await sql`
      DELETE FROM apikey
      WHERE id IN (
        SELECT id FROM apikey
        WHERE "expiresAt" IS NOT NULL AND "expiresAt" < ${now}
        LIMIT ${batchSize}
        FOR UPDATE SKIP LOCKED
      )
    `.execute(db);
    const deleted = Number(result.numAffectedRows ?? 0);
    total += deleted;
    if (deleted < batchSize) return total;
  }
}
