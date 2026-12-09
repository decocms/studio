/**
 * Run-end notify targets (migration 295): where to tell a caller that the run
 * it started on a thread has ended. The thread gate arms one when the run
 * starts; the run's terminal writer claims it once.
 */

import type { Kysely } from "kysely";
import type { Database } from "./types";

export interface RunNotifyTarget {
  threadId: string;
  organizationId: string;
  messageId: string;
  fenceToken: string;
  url: string;
  encryptedSecret: string;
}

export class RunNotifyStorage {
  constructor(private db: Kysely<Database>) {}

  /** One target per thread: the run that holds the thread's gate owns it. */
  async arm(target: RunNotifyTarget): Promise<void> {
    const row = {
      organization_id: target.organizationId,
      message_id: target.messageId,
      fence_token: target.fenceToken,
      url: target.url,
      encrypted_secret: target.encryptedSecret,
      created_at: new Date(),
    };
    await this.db
      .insertInto("thread_run_notify")
      .values({ thread_id: target.threadId, ...row })
      .onConflict((oc) => oc.column("thread_id").doUpdateSet(row))
      .execute();
  }

  /**
   * Delete the thread's target and return it when it belongs to the thread's
   * current run (same fence). A target left behind by an earlier run whose
   * end was missed is deleted without being returned.
   */
  async claim(threadId: string): Promise<RunNotifyTarget | null> {
    const row = await this.db
      .deleteFrom("thread_run_notify")
      .using("threads")
      .whereRef("threads.id", "=", "thread_run_notify.thread_id")
      .where("thread_run_notify.thread_id", "=", threadId)
      .returning([
        "thread_run_notify.thread_id",
        "thread_run_notify.organization_id",
        "thread_run_notify.message_id",
        "thread_run_notify.fence_token",
        "thread_run_notify.url",
        "thread_run_notify.encrypted_secret",
        "threads.run_fence_token",
      ])
      .executeTakeFirst();
    if (!row || row.run_fence_token !== row.fence_token) return null;
    return {
      threadId: row.thread_id,
      organizationId: row.organization_id,
      messageId: row.message_id,
      fenceToken: row.fence_token,
      url: row.url,
      encryptedSecret: row.encrypted_secret,
    };
  }
}
