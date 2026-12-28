import type { Kysely } from "kysely";
import type { CredentialVault } from "../encryption/credential-vault";
import type { Database } from "./types";

/** A linked subscription, as callers see it. The token is never in the shape. */
export interface ClaudeSubscriptionInfo {
  linkedAt: string;
  /** Null when the token carries no expiry we can read — see migration 162. */
  expiresAt: string | null;
}

/** Whether a linked plan's token is still usable. A null `expiresAt` is live:
 *  the lifetime is unknown, not zero. */
export function isLiveSubscription(
  info: Pick<ClaudeSubscriptionInfo, "expiresAt">,
  now: Date = new Date(),
): boolean {
  return info.expiresAt == null || new Date(info.expiresAt) > now;
}

/** A Claude plan, or a GitHub token for a Copilot plan: same per-user shape. */
type SubscriptionTable =
  | "claude_subscriptions"
  | "github_copilot_subscriptions";

export class ClaudeSubscriptionStorage {
  constructor(
    private db: Kysely<Database>,
    private vault: CredentialVault,
    private table: SubscriptionTable = "claude_subscriptions",
  ) {}

  /** Link (or re-link) a user's subscription token. One row per user. */
  async upsert(params: {
    userId: string;
    accessToken: string; // plaintext — encrypted before storage
    expiresAt?: Date | null;
  }): Promise<ClaudeSubscriptionInfo> {
    const encrypted = await this.vault.encrypt(params.accessToken);
    const expiresAt = params.expiresAt ?? null;
    const createdAt = new Date();
    await this.db
      .insertInto(this.table)
      .values({
        user_id: params.userId,
        encrypted_access_token: encrypted,
        expires_at: expiresAt,
        created_at: createdAt,
      })
      .onConflict((oc) =>
        oc.column("user_id").doUpdateSet({
          encrypted_access_token: encrypted,
          expires_at: expiresAt,
          created_at: createdAt,
        }),
      )
      .execute();
    return {
      linkedAt: createdAt.toISOString(),
      expiresAt: expiresAt?.toISOString() ?? null,
    };
  }

  /** Metadata only — for the settings UI, which must never see the token. */
  async find(userId: string): Promise<ClaudeSubscriptionInfo | null> {
    const row = await this.db
      .selectFrom(this.table)
      .select(["created_at", "expires_at"])
      .where("user_id", "=", userId)
      .executeTakeFirst();
    if (!row) return null;
    return {
      linkedAt: new Date(row.created_at).toISOString(),
      expiresAt: row.expires_at ? new Date(row.expires_at).toISOString() : null,
    };
  }

  /**
   * The decrypted token, or null when absent or known-expired. A null
   * `expires_at` is live: it means the token's lifetime is unknown, not zero.
   *
   * Expired rows are not deleted here — the dispatch path is a reader, and the
   * row is what lets the UI say "expired, paste a new one" rather than "never
   * linked".
   */
  async findLiveToken(userId: string): Promise<string | null> {
    const row = await this.db
      .selectFrom(this.table)
      .select(["encrypted_access_token", "expires_at"])
      .where("user_id", "=", userId)
      .executeTakeFirst();
    if (!row) return null;
    if (row.expires_at && new Date(row.expires_at).getTime() <= Date.now()) {
      return null;
    }
    return this.vault.decrypt(row.encrypted_access_token);
  }

  /**
   * Expire a token the provider rejected (a 401 on a run), so dispatch skips
   * it and the settings UI shows it as expired. Studio never learns a PAT's
   * real lifetime, so a rejection is the only expiry signal it gets.
   *
   * `linkedBefore` is when the failing run read the token: a row linked after
   * that holds a newer token the run never used, and is left alone. Re-linking
   * (`upsert`) clears the expiry. Returns whether a row was expired.
   */
  async markRejected(userId: string, linkedBefore: Date): Promise<boolean> {
    const result = await this.db
      .updateTable(this.table)
      .set({ expires_at: new Date() })
      .where("user_id", "=", userId)
      .where("created_at", "<=", linkedBefore)
      .executeTakeFirst();
    return Number(result.numUpdatedRows) > 0;
  }

  async delete(userId: string): Promise<void> {
    await this.db
      .deleteFrom(this.table)
      .where("user_id", "=", userId)
      .execute();
  }
}
