import { createHmac } from "node:crypto";
import { activeOrganizations } from "@decocms/shared/organization/org-archived";
import { generatePrefixedId } from "@decocms/shared/utils/generate-id";
import { type Kysely, sql } from "kysely";
import { getSigningKey } from "@/core/signing-key";
import { ChannelTakeoverCodeStorage } from "./channel-account-codes";
import {
  claimIdsOf,
  claimTokenHash,
  isProvisionalUser,
  lockChannelAccount,
  takeOverProvisionalUser,
} from "./channel-account-takeover";
import type { Database } from "./types";

export interface ChannelAccountRef {
  channel: string;
  accountId: string;
}

export interface ChannelAccount extends ChannelAccountRef {
  accountName: string;
  accountWhere: string | null;
  userId: string;
  organizationId: string;
  createdAt: string;
  lastUsedAt: string | null;
}

export interface ChannelAccountClaim extends ChannelAccountRef {
  /** The link's token. Only its hash is stored (`claimTokenHash`). */
  id: string;
  organizationId: string;
  accountName: string;
  accountWhere: string | null;
  accountEmail: string | null;
  returnUrl: string;
  expiresAt: string;
}

export interface NewChannelAccountClaim extends ChannelAccountRef {
  organizationId: string;
  accountName: string;
  accountWhere?: string | null;
  accountEmail?: string | null;
  returnUrl: string;
}

/**
 * Whether following a claim's link may sign in as its account's provisional
 * user: only for a channel whose bot sends the link to the account's own
 * direct chat, where nobody else can tap it first.
 */
export function signsIn(ref: ChannelAccountRef): boolean {
  return ref.channel === "whatsapp";
}

/**
 * A claim spent with a takeover code, or to sign in as its account's
 * provisional user, whose account isn't held by that provisional user in
 * the claim's org. Nothing was spent.
 */
export class ChannelClaimNotProvisionalError extends Error {
  constructor() {
    super("This link doesn't hand over an organization.");
    this.name = "ChannelClaimNotProvisionalError";
  }
}

/**
 * A claim that would hand its org over, spent without a takeover code.
 * Nothing was spent.
 */
export class ChannelClaimNeedsCodeError extends Error {
  constructor() {
    super(
      "This link hands over the organization Studio made for this account. Open it in your browser and confirm with the code sent to the account.",
    );
    this.name = "ChannelClaimNeedsCodeError";
  }
}

/** How long a connect link lives. */
export const CHANNEL_CLAIM_TTL_SECONDS = 15 * 60;

/** How long the messages of one answer share a claim (`linkClaim`). */
const LINK_CLAIM_SHARED_MS = 2 * 60_000;

/**
 * The token of the claim `linkClaim` made at `createdAt`: made again from
 * the row, which only has its hash. In hex, so no chat app takes its last
 * character for punctuation or mark-up.
 */
function linkClaimToken(
  { channel, accountId, organizationId }: NewChannelAccountClaim,
  createdAt: Date,
): string {
  const mac = createHmac("sha256", getSigningKey())
    .update(
      `channel-link-claim:${channel}:${accountId}:${organizationId}:${createdAt.getTime()}`,
    )
    .digest("hex");
  return `chc_${mac}`;
}

/** `%` and `_` are literal in an account-id prefix. */
const likePrefix = (prefix: string) =>
  `${prefix.replace(/[\\%_]/g, (c) => `\\${c}`)}%`;

/** Channel accounts and the claims that create them (migrations 271, 294). */
export class ChannelAccountStorage {
  /** The codes that confirm a claim handing an org over. */
  readonly takeoverCodes: ChannelTakeoverCodeStorage;

  constructor(private readonly db: Kysely<Database>) {
    this.takeoverCodes = new ChannelTakeoverCodeStorage(db);
  }

  /**
   * A link for this account, replacing any it had: one live link at a time.
   * Its token is in the answer and nowhere else.
   */
  async createClaim(
    input: NewChannelAccountClaim,
  ): Promise<ChannelAccountClaim> {
    return this.saveClaim(input, generatePrefixedId("chc"), new Date());
  }

  /**
   * The token that signs in the provisional user holding this account, for
   * the links of a message Studio sends to the account's own direct chat.
   * Null when no provisional user holds it in that org. One answer often
   * goes out as several messages, and a new claim ends the links of the one
   * before: a claim made here in the last two minutes is given again. Null
   * too when `createClaim` made one in that time: the channel's worker asked
   * for it, to put on these links itself, and a new one would end it.
   */
  async linkClaim(input: NewChannelAccountClaim): Promise<string | null> {
    if (!signsIn(input)) return null;
    return this.db.transaction().execute(async (trx) => {
      await lockChannelAccount(trx, input);
      const accounts = new ChannelAccountStorage(trx);
      if (!(await accounts.provisionalHolder(input))) return null;
      const now = new Date();
      const last = await trx
        .selectFrom("channel_account_claims")
        .select(["id", "created_at"])
        .where("channel", "=", input.channel)
        .where("account_id", "=", input.accountId)
        .where("organization_id", "=", input.organizationId)
        .where("used_at", "is", null)
        .where(
          "created_at",
          ">",
          new Date(now.getTime() - LINK_CLAIM_SHARED_MS),
        )
        .executeTakeFirst();
      if (last) {
        const token = linkClaimToken(input, last.created_at);
        return claimTokenHash(token) === last.id ? token : null;
      }
      return (await accounts.saveClaim(input, linkClaimToken(input, now), now))
        .id;
    });
  }

  private async saveClaim(
    input: NewChannelAccountClaim,
    token: string,
    createdAt: Date,
  ): Promise<ChannelAccountClaim> {
    const claim = {
      id: claimTokenHash(token),
      organization_id: input.organizationId,
      account_name: input.accountName,
      account_where: input.accountWhere ?? null,
      account_email: input.accountEmail?.trim().toLowerCase() || null,
      return_url: input.returnUrl,
      created_at: createdAt,
      expires_at: new Date(
        createdAt.getTime() + CHANNEL_CLAIM_TTL_SECONDS * 1000,
      ),
    };
    const row = await this.db
      .insertInto("channel_account_claims")
      .values({ ...claim, channel: input.channel, account_id: input.accountId })
      .onConflict((oc) =>
        oc
          .columns(["channel", "account_id"])
          .doUpdateSet({ ...claim, used_at: null }),
      )
      .returningAll()
      .executeTakeFirstOrThrow();
    return claimOf(row, token);
  }

  /** A claim that can still be spent, in this org, by its token. */
  async getClaim(
    organizationId: string,
    id: string,
  ): Promise<ChannelAccountClaim | null> {
    const row = await this.db
      .selectFrom("channel_account_claims")
      .selectAll()
      .where("id", "in", claimIdsOf(id))
      .where("organization_id", "=", organizationId)
      .where("used_at", "is", null)
      .where("expires_at", ">", new Date())
      .executeTakeFirst();
    return row ? claimOf(row, id) : null;
  }

  /**
   * Whether spending `claim` would hand its org to `userId`: the account is
   * still held by the provisional user Studio made for it, in the claim's
   * org.
   */
  async handsOverOrg(
    claim: ChannelAccountClaim,
    userId: string,
  ): Promise<boolean> {
    const holder = await this.provisionalHolder(claim);
    return !!holder && holder !== userId;
  }

  /**
   * The provisional user Studio made for the claim's account, while it still
   * holds the account in the claim's org.
   */
  async provisionalHolder(
    claim: ChannelAccountRef & { organizationId: string },
  ): Promise<string | null> {
    const current = await this.get(claim);
    return current &&
      current.organizationId === claim.organizationId &&
      (await isProvisionalUser(this.db, current.userId, claim))
      ? current.userId
      : null;
  }

  /**
   * Spend a claim, by its token, for the provisional user that holds its
   * account in the claim's org: following the link is how that user signs
   * in, and proves the account holds its number (`verified_at`, the first
   * time). Once only, while it is live: null otherwise, also to a concurrent
   * call that lost. Throws `ChannelClaimNotProvisionalError`, spending
   * nothing, when the account isn't held that way or its channel can't sign
   * in (`signsIn`).
   */
  async spendForProvisionalUser(
    organizationId: string,
    token: string,
  ): Promise<{ userId: string } | null> {
    return this.db.transaction().execute(async (trx) => {
      const claim = await trx
        .updateTable("channel_account_claims")
        .set({ used_at: new Date() })
        .where("id", "in", claimIdsOf(token))
        .where("organization_id", "=", organizationId)
        .where("used_at", "is", null)
        .where("expires_at", ">", new Date())
        .returning(["channel", "account_id"])
        .executeTakeFirst();
      if (!claim) return null;
      const ref = { channel: claim.channel, accountId: claim.account_id };
      if (!signsIn(ref)) throw new ChannelClaimNotProvisionalError();
      await lockChannelAccount(trx, ref);
      const userId = await new ChannelAccountStorage(trx).provisionalHolder({
        ...ref,
        organizationId,
      });
      if (!userId) throw new ChannelClaimNotProvisionalError();
      await trx
        .updateTable("channel_account_provisional_users")
        .set({ verified_at: sql`coalesce(verified_at, now())` })
        .where("user_id", "=", userId)
        .execute();
      return { userId };
    });
  }

  /** Make a claim spent by `spendForProvisionalUser` live again. */
  async unspend(organizationId: string, token: string): Promise<void> {
    await this.db
      .updateTable("channel_account_claims")
      .set({ used_at: null })
      .where("id", "in", claimIdsOf(token))
      .where("organization_id", "=", organizationId)
      .execute();
  }

  /**
   * Spend a claim: the account becomes `userId`'s. The claim is marked used
   * first and only once, so two clicks, or a click after it expired, link
   * nothing. A link someone else had to this account is replaced.
   *
   * When the account is still held by the provisional user Studio made for
   * it, in this same org, spending it also hands that org to `userId`
   * (`takeOverProvisionalUser`), and only with `takeoverCode`: the id of the
   * code Studio sent to the account for this claim and this user, already
   * compared. That code is used up in the same transaction. Without it the
   * claim throws `ChannelClaimNeedsCodeError`; with it, a claim that hands
   * nothing over throws `ChannelClaimNotProvisionalError`. Either way
   * nothing is spent. Null when the claim or the code is no longer live.
   */
  async connect(
    organizationId: string,
    claimId: string,
    userId: string,
    options: { takeoverCode?: string } = {},
  ): Promise<{
    account: ChannelAccount;
    returnUrl: string;
    tookOver: boolean;
    /** The org was handed over clean (`takeOverProvisionalUser`)… */
    cleanSlate: boolean;
    /** …without these members. */
    removedMembers: string[];
  } | null> {
    return this.db.transaction().execute(async (trx) => {
      const code = options.takeoverCode
        ? await new ChannelTakeoverCodeStorage(trx).consume(
            options.takeoverCode,
            { claimId, userId, organizationId },
          )
        : null;
      if (options.takeoverCode && !code) return null;
      const claim = await trx
        .updateTable("channel_account_claims")
        .set({ used_at: new Date() })
        .where("id", "in", claimIdsOf(claimId))
        .where("organization_id", "=", organizationId)
        .where("used_at", "is", null)
        .where("expires_at", ">", new Date())
        .returningAll()
        .executeTakeFirst();
      if (!claim) return null;
      const ref = { channel: claim.channel, accountId: claim.account_id };
      if (
        code &&
        (code.channel !== ref.channel || code.accountId !== ref.accountId)
      ) {
        throw new ChannelClaimNotProvisionalError();
      }
      await lockChannelAccount(trx, ref);
      const current = await new ChannelAccountStorage(trx).get(ref);
      const tookOver =
        !!current &&
        current.organizationId === organizationId &&
        current.userId !== userId &&
        (await isProvisionalUser(trx, current.userId, ref));
      if (code && !tookOver) throw new ChannelClaimNotProvisionalError();
      if (!code && tookOver) throw new ChannelClaimNeedsCodeError();
      const row = await trx
        .insertInto("channel_accounts")
        .values({
          channel: claim.channel,
          account_id: claim.account_id,
          account_name: claim.account_name,
          account_where: claim.account_where,
          user_id: userId,
          organization_id: organizationId,
        })
        .onConflict((oc) =>
          oc.columns(["channel", "account_id"]).doUpdateSet({
            account_name: claim.account_name,
            account_where: claim.account_where,
            user_id: userId,
            organization_id: organizationId,
            created_at: new Date(),
            last_used_at: null,
          }),
        )
        .returningAll()
        .executeTakeFirstOrThrow();
      const taken =
        current && tookOver
          ? await takeOverProvisionalUser(trx, {
              organizationId,
              provisionalUserId: current.userId,
              userId,
            })
          : null;
      return {
        account: accountOf(row),
        returnUrl: claim.return_url,
        tookOver,
        cleanSlate: !!taken?.cleanSlate,
        removedMembers: taken?.removedMembers ?? [],
      };
    });
  }

  async get(ref: ChannelAccountRef): Promise<ChannelAccount | null> {
    const row = await this.db
      .selectFrom("channel_accounts")
      .selectAll()
      .where("channel", "=", ref.channel)
      .where("account_id", "=", ref.accountId)
      .executeTakeFirst();
    return row ? accountOf(row) : null;
  }

  async touch(ref: ChannelAccountRef): Promise<void> {
    await this.db
      .updateTable("channel_accounts")
      .set({ last_used_at: new Date() })
      .where("channel", "=", ref.channel)
      .where("account_id", "=", ref.accountId)
      .execute();
  }

  /** Whether the account is linked to a member of the organization. */
  async isMember(
    ref: ChannelAccountRef,
    organizationId: string,
  ): Promise<boolean> {
    const row = await this.db
      .selectFrom("channel_accounts as a")
      .innerJoin("member as m", "m.userId", "a.user_id")
      .select("m.id")
      .where("a.channel", "=", ref.channel)
      .where("a.account_id", "=", ref.accountId)
      .where("m.organizationId", "=", organizationId)
      .executeTakeFirst();
    return row !== undefined;
  }

  /** The person an account stands for, as Studio knows them. */
  async person(userId: string): Promise<{
    id: string;
    email: string;
    name: string;
    emailVerified: boolean;
  } | null> {
    const row = await this.db
      .selectFrom("user")
      .select(["id", "email", "name", "emailVerified"])
      .where("id", "=", userId)
      .executeTakeFirst();
    return row ? { ...row, emailVerified: Boolean(row.emailVerified) } : null;
  }

  /** The organizations a person is a member of, archived ones left out. */
  async organizationsOf(
    userId: string,
  ): Promise<{ id: string; slug: string; name: string }[]> {
    const rows = await this.db
      .selectFrom("member")
      .innerJoin("organization", "organization.id", "member.organizationId")
      .select([
        "organization.id",
        "organization.slug",
        "organization.name",
        "organization.metadata",
      ])
      .where("member.userId", "=", userId)
      .execute();
    return activeOrganizations(rows).map(({ id, slug, name }) => ({
      id,
      slug,
      name,
    }));
  }

  /** A person's own accounts, newest first. */
  async listForUser(userId: string): Promise<ChannelAccount[]> {
    const rows = await this.db
      .selectFrom("channel_accounts")
      .selectAll()
      .where("user_id", "=", userId)
      .orderBy("created_at", "desc")
      .execute();
    return rows.map(accountOf);
  }

  /** A person disconnects one of their own accounts. */
  async disconnectOwn(
    userId: string,
    ref: ChannelAccountRef,
  ): Promise<boolean> {
    const res = await this.db
      .deleteFrom("channel_accounts")
      .where("channel", "=", ref.channel)
      .where("account_id", "=", ref.accountId)
      .where("user_id", "=", userId)
      .executeTakeFirst();
    return Number(res.numDeletedRows) > 0;
  }

  /**
   * The channels service disconnects accounts connected in this org: one, or
   * every one under a prefix (a workspace whose bot was removed).
   */
  async disconnectInOrg(
    organizationId: string,
    channel: string,
    which: { accountId: string } | { accountPrefix: string },
  ): Promise<number> {
    let q = this.db
      .deleteFrom("channel_accounts")
      .where("organization_id", "=", organizationId)
      .where("channel", "=", channel);
    q =
      "accountId" in which
        ? q.where("account_id", "=", which.accountId)
        : q.where("account_id", "like", likePrefix(which.accountPrefix));
    const res = await q.executeTakeFirst();
    return Number(res.numDeletedRows);
  }
}

const iso = (d: Date | string) => new Date(d).toISOString();

function accountOf(row: {
  channel: string;
  account_id: string;
  account_name: string;
  account_where: string | null;
  user_id: string;
  organization_id: string;
  created_at: Date;
  last_used_at: Date | null;
}): ChannelAccount {
  return {
    channel: row.channel,
    accountId: row.account_id,
    accountName: row.account_name,
    accountWhere: row.account_where,
    userId: row.user_id,
    organizationId: row.organization_id,
    createdAt: iso(row.created_at),
    lastUsedAt: row.last_used_at ? iso(row.last_used_at) : null,
  };
}

function claimOf(
  row: {
    organization_id: string;
    channel: string;
    account_id: string;
    account_name: string;
    account_where: string | null;
    account_email: string | null;
    return_url: string;
    expires_at: Date;
  },
  token: string,
): ChannelAccountClaim {
  return {
    id: token,
    organizationId: row.organization_id,
    channel: row.channel,
    accountId: row.account_id,
    accountName: row.account_name,
    accountWhere: row.account_where,
    accountEmail: row.account_email,
    returnUrl: row.return_url,
    expiresAt: iso(row.expires_at),
  };
}
