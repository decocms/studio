import { generatePrefixedId } from "@decocms/shared/utils/generate-id";
import { type Kysely, sql } from "kysely";
import { claimIdsOf, claimTokenHash } from "./channel-account-takeover";
import type { ChannelAccountClaim } from "./channel-accounts";
import type { Database } from "./types";

/** How long a code sent to a channel account can be entered. */
const TAKEOVER_CODE_TTL_SECONDS = 10 * 60;
/** Tries per code, the right one included. */
export const TAKEOVER_CODE_MAX_ATTEMPTS = 5;
/** Codes one person can have sent for one claim. */
const TAKEOVER_CODE_MAX_SENDS = 3;
/** Codes everyone together can have sent for one claim. */
const TAKEOVER_CODE_MAX_CLAIM_SENDS = 5;
/** The wait before the same person can have another code sent. */
const TAKEOVER_CODE_RESEND_SECONDS = 30;

interface TakeoverCodeOwner {
  claimId: string;
  userId: string;
  organizationId: string;
}

type IssuedTakeoverCode =
  | { id: string; expiresAt: Date }
  | { refused: "too_soon" | "too_many" };

/**
 * Codes Studio sends to a channel account's direct chat before a claim
 * hands the account's org over (migration 294). Each row is one person's
 * code for one claim, in one org: only its hash, how often it was tried,
 * and how often one was sent.
 */
export class ChannelTakeoverCodeStorage {
  constructor(private readonly db: Kysely<Database>) {}

  /**
   * Store a new code's hash for `userId` on `claim`, replacing the one they
   * had. Refused while the last one is younger than the resend wait, or
   * when this person, or everyone together, already had as many sent as a
   * claim allows. A code never outlives its claim.
   */
  async issue(
    claim: ChannelAccountClaim,
    owner: TakeoverCodeOwner,
    codeHash: string,
  ): Promise<IssuedTakeoverCode> {
    return this.db.transaction().execute(async (trx) => {
      await sql`select pg_advisory_xact_lock(hashtext(${`channel-takeover-code:${claim.id}`})::bigint)`.execute(
        trx,
      );
      const rows = await trx
        .selectFrom("channel_account_takeover_codes")
        .select(["id", "user_id", "sends", "sent_at"])
        .where("claim_id", "in", claimIdsOf(claim.id))
        .execute();
      const total = rows.reduce((sum, row) => sum + row.sends, 0);
      const mine = rows.find((row) => row.user_id === owner.userId);
      if (
        total >= TAKEOVER_CODE_MAX_CLAIM_SENDS ||
        (mine && mine.sends >= TAKEOVER_CODE_MAX_SENDS)
      ) {
        return { refused: "too_many" as const };
      }
      const now = Date.now();
      if (
        mine &&
        now - new Date(mine.sent_at).getTime() <
          TAKEOVER_CODE_RESEND_SECONDS * 1000
      ) {
        return { refused: "too_soon" as const };
      }
      const expiresAt = new Date(
        Math.min(
          now + TAKEOVER_CODE_TTL_SECONDS * 1000,
          new Date(claim.expiresAt).getTime(),
        ),
      );
      const fresh = {
        organization_id: owner.organizationId,
        channel: claim.channel,
        account_id: claim.accountId,
        code_hash: codeHash,
        attempts: 0,
        sent_at: new Date(now),
        expires_at: expiresAt,
      };
      const row = mine
        ? await trx
            .updateTable("channel_account_takeover_codes")
            .set({ ...fresh, sends: mine.sends + 1, consumed_at: null })
            .where("id", "=", mine.id)
            .returning("id")
            .executeTakeFirstOrThrow()
        : await trx
            .insertInto("channel_account_takeover_codes")
            .values({
              ...fresh,
              id: generatePrefixedId("ctc"),
              claim_id: claimTokenHash(claim.id),
              user_id: owner.userId,
              sends: 1,
            })
            .returning("id")
            .executeTakeFirstOrThrow();
      return { id: row.id, expiresAt };
    });
  }

  /** A code that couldn't be delivered stops working; its send still counts. */
  async discard(id: string): Promise<void> {
    await this.db
      .updateTable("channel_account_takeover_codes")
      .set({ expires_at: new Date() })
      .where("id", "=", id)
      .execute();
  }

  /**
   * Spend one try of `owner`'s live code and return its hash to compare.
   * Null when there is no code to try: none sent, expired, used, or out of
   * tries. The try is counted before the comparison, so concurrent guesses
   * can't get past the limit.
   */
  async attempt(
    owner: TakeoverCodeOwner,
  ): Promise<{ id: string; codeHash: string; attemptsLeft: number } | null> {
    const row = await this.db
      .updateTable("channel_account_takeover_codes")
      .set((eb) => ({ attempts: eb("attempts", "+", 1) }))
      .where("claim_id", "in", claimIdsOf(owner.claimId))
      .where("user_id", "=", owner.userId)
      .where("organization_id", "=", owner.organizationId)
      .where("consumed_at", "is", null)
      .where("expires_at", ">", new Date())
      .where("attempts", "<", TAKEOVER_CODE_MAX_ATTEMPTS)
      .returning(["id", "code_hash", "attempts"])
      .executeTakeFirst();
    return row
      ? {
          id: row.id,
          codeHash: row.code_hash,
          attemptsLeft: TAKEOVER_CODE_MAX_ATTEMPTS - row.attempts,
        }
      : null;
  }

  /**
   * Use up the code `id` of `owner`, once, while it is live. Runs in the
   * transaction that spends the claim. Returns the account it was sent to.
   */
  async consume(
    id: string,
    owner: TakeoverCodeOwner,
  ): Promise<{ channel: string; accountId: string } | null> {
    const row = await this.db
      .updateTable("channel_account_takeover_codes")
      .set({ consumed_at: new Date() })
      .where("id", "=", id)
      .where("claim_id", "in", claimIdsOf(owner.claimId))
      .where("user_id", "=", owner.userId)
      .where("organization_id", "=", owner.organizationId)
      .where("consumed_at", "is", null)
      .where("expires_at", ">", new Date())
      .returning(["channel", "account_id"])
      .executeTakeFirst();
    return row ? { channel: row.channel, accountId: row.account_id } : null;
  }
}
