/**
 * Run-end notify targets (migration 295): where to tell a caller that the run
 * it started on a thread has ended. The thread gate arms one when the run
 * claims its fence; the run's projector claims it once, by that fence.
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

/** A target whose run never ended (its gate cancelled before the run started) is dropped after this. */
const RUN_NOTIFY_TTL_MS = 7 * 24 * 60 * 60_000;

export class RunNotifyStorage {
  constructor(private db: Kysely<Database>) {}

  async arm(target: RunNotifyTarget): Promise<void> {
    const row = {
      organization_id: target.organizationId,
      message_id: target.messageId,
      url: target.url,
      encrypted_secret: target.encryptedSecret,
      created_at: new Date(),
    };
    await this.db
      .insertInto("thread_run_notify")
      .values({
        thread_id: target.threadId,
        fence_token: target.fenceToken,
        ...row,
      })
      .onConflict((oc) =>
        oc.columns(["thread_id", "fence_token"]).doUpdateSet(row),
      )
      .execute();
    await this.db
      .deleteFrom("thread_run_notify")
      .where("created_at", "<", new Date(Date.now() - RUN_NOTIFY_TTL_MS))
      .execute();
  }

  /**
   * Delete the target of this run (thread and fence) and return it: once,
   * whoever asks. With the thread's status when it is still this run's.
   */
  async claim(
    threadId: string,
    fenceToken: string,
  ): Promise<(RunNotifyTarget & { threadStatus: string | null }) | null> {
    const row = await this.db
      .deleteFrom("thread_run_notify")
      .using("threads")
      .whereRef("threads.id", "=", "thread_run_notify.thread_id")
      .where("thread_run_notify.thread_id", "=", threadId)
      .where("thread_run_notify.fence_token", "=", fenceToken)
      .returning([
        "thread_run_notify.thread_id",
        "thread_run_notify.organization_id",
        "thread_run_notify.message_id",
        "thread_run_notify.fence_token",
        "thread_run_notify.url",
        "thread_run_notify.encrypted_secret",
        "threads.status",
        "threads.run_fence_token",
      ])
      .executeTakeFirst();
    return row
      ? {
          threadId: row.thread_id,
          organizationId: row.organization_id,
          messageId: row.message_id,
          fenceToken: row.fence_token,
          url: row.url,
          encryptedSecret: row.encrypted_secret,
          threadStatus: row.run_fence_token === fenceToken ? row.status : null,
        }
      : null;
  }

  /** This run's target, kept: what an `in_progress` notify is sent to. */
  async peek(
    threadId: string,
    fenceToken: string,
  ): Promise<RunNotifyTarget | null> {
    const row = await this.db
      .selectFrom("thread_run_notify")
      .select([
        "thread_id",
        "organization_id",
        "message_id",
        "fence_token",
        "url",
        "encrypted_secret",
      ])
      .where("thread_id", "=", threadId)
      .where("fence_token", "=", fenceToken)
      .executeTakeFirst();
    return row
      ? {
          threadId: row.thread_id,
          organizationId: row.organization_id,
          messageId: row.message_id,
          fenceToken: row.fence_token,
          url: row.url,
          encryptedSecret: row.encrypted_secret,
        }
      : null;
  }
}
