import { type Kysely, sql } from "kysely";
import {
  channelAccountEmail,
  DEX_EMAIL,
} from "@decocms/shared/auth/bot-account";
import { BOT_EXTRAS_ROLE, BOT_MEMBER_ROLE } from "@decocms/shared/auth/roles";
import { isOrgArchived } from "@decocms/shared/organization/org-archived";
import {
  dexUserId,
  ensureBotExtrasRole,
  FOUNDER_DEX_TOOLS,
} from "@/auth/bot-role";
import { placeProvisionedOrgPlan } from "./provisioned-plan";
import {
  addMemberIdempotent,
  type AuthOrganizationApi,
  createNamedOrganization,
} from "@/auth/ensure-user-organization";
import {
  hasLogin,
  isProvisionalUser,
  lockChannelAccount,
  markProvisionalUser,
} from "@/storage/channel-account-takeover";
import {
  type ChannelAccount,
  type ChannelAccountRef,
  ChannelAccountStorage,
} from "@/storage/channel-accounts";
import type { Database } from "@/storage/types";
import {
  type DmChannelDeps,
  dmConversationId,
  dropEarlierDmAutomation,
  ensureDmAutomation,
  ensureMorningFollowUp,
  shareDmChannel,
} from "./dm-channel";

export interface ProvisionChannelAccountInput extends ChannelAccountRef {
  accountName: string;
  /**
   * For an account a real user connected: answer with an org made for its
   * direct chat, not with the org they connected it in.
   */
  ownOrg?: boolean;
}

export interface ProvisionedChannelAccount {
  userId: string;
  organizationId: string;
  organizationSlug: string;
  /** False when the account already had the org before this call. */
  created: boolean;
}

/** No verified Dex user on this deployment: nobody could answer in the org. */
export class DexUserMissingError extends Error {
  constructor() {
    super(`No verified user ${DEX_EMAIL}`);
    this.name = "DexUserMissingError";
  }
}

/** The provisional address belongs to someone who can sign in with it. */
export class ChannelAccountEmailTakenError extends Error {
  constructor(email: string) {
    super(`${email} is a user that can sign in`);
    this.name = "ChannelAccountEmailTakenError";
  }
}

/**
 * Gives a channel account that has no Studio user one: a provisional user
 * (an identity only, with no login), a new organization it owns, Dex as a
 * member there with the bot role (its `bot-extras` created with
 * `FOUNDER_DEX_TOOLS`), and the `channel_accounts` row. Runs in that
 * org act as Dex; the provisional user never runs anything.
 *
 * Idempotent per account. A second call returns the existing mapping with
 * `created: false`, and restores Dex's membership when the mapping is still a
 * provisional user's; `bot-extras` stays as the org edited it. A mapping to a
 * real user is returned as it is, `ownOrg` aside. Calls for one account are
 * serialized by an advisory lock, and each step finds what an interrupted
 * earlier call left before creating anything.
 *
 * With `ownOrg`, an account a real user holds gets an org made for its direct
 * chat, which that user owns (`createOwnOrganization`), set up as a
 * provisional user's is. Their mapping stays as it is. An org they took over
 * from this account's provisional user (`tookOverOrg`) is already that: it is
 * returned. Once made, it is the chat's: calls without `ownOrg` answer it
 * too, so a channels release from before the option stays in it.
 *
 * With `dm` given, a provisional user's org also gets the account's direct
 * chat with the deployment's number as a channel (`shareDmChannel`), on the
 * first call and on any later one while it has none, with the automation
 * that answers it there (`ensureDmAutomation`). The org a real user
 * connected the account in doesn't: their chat with the number may be about
 * any of their orgs.
 *
 * The provisional user is recorded in `channel_account_provisional_users`.
 * When the person signs in through a connect link and types the code Studio
 * sends to the account, spending the claim makes them the org's owner and
 * deletes the provisional user (`takeOverProvisionalUser`).
 *
 * After the transaction, a provisional user's org, or one made for a real
 * user's chat, that is still on no plan is put on the gateway's internal
 * Channel plan (`placeProvisionedOrgPlan`), on the first call and on any later
 * one. A failure there is logged and the call still succeeds.
 */
export async function provisionChannelAccount(
  deps: {
    db: Kysely<Database>;
    authApi: AuthOrganizationApi;
    dm?: Omit<DmChannelDeps, "db">;
  },
  input: ProvisionChannelAccountInput,
): Promise<ProvisionedChannelAccount> {
  const { db, authApi, dm } = deps;
  const dexId = await dexUserId(db);
  if (!dexId) throw new DexUserMissingError();
  const shareDm = async (organizationId: string) => {
    if (dm) {
      await addDmChannel({ ...dm, db }, input, organizationId, dexId);
    }
  };
  const email = channelAccountEmail(input.channel, input.accountId);

  const result = await db.transaction().execute(async (trx) => {
    await lockChannelAccount(trx, input);

    // Better Auth writes on its own connections, which can't see rows
    // uncommitted in `trx`; the lock is what keeps concurrent calls apart.
    const existing = await new ChannelAccountStorage(trx).get(input);
    if (existing) {
      if (await adoptedProvisionalUser(trx, existing.userId, email, input)) {
        await addDex(db, authApi, dexId, existing.organizationId);
        await shareDm(existing.organizationId);
      } else {
        const kept = await ownOrganization(trx, existing);
        const own =
          kept ??
          (input.ownOrg && !(await tookOverOrg(trx, existing))
            ? await createOwnOrganization(db, authApi, input, existing.userId)
            : null);
        if (own) {
          await addDex(db, authApi, dexId, own);
          await shareDm(own);
          return {
            userId: existing.userId,
            organizationId: own,
            organizationSlug: await slugOf(trx, own),
            created: !kept,
            ownOrg: true,
          };
        }
      }
      return {
        userId: existing.userId,
        organizationId: existing.organizationId,
        organizationSlug: await slugOf(trx, existing.organizationId),
        created: false,
        ownOrg: false,
      };
    }

    const userId = await provisionalUser(db, email, input);
    const organizationId =
      (await ownedOrganization(db, userId)) ??
      (
        await createNamedOrganization(authApi, {
          baseName: orgBaseName(input.accountName),
          userId,
        })
      ).id;
    await addDex(db, authApi, dexId, organizationId);
    await trx
      .insertInto("channel_accounts")
      .values({
        channel: input.channel,
        account_id: input.accountId,
        account_name: input.accountName,
        user_id: userId,
        organization_id: organizationId,
      })
      .execute();
    await shareDm(organizationId);
    return {
      userId,
      organizationId,
      organizationSlug: await slugOf(trx, organizationId),
      created: true,
      ownOrg: false,
    };
  });
  const { ownOrg, ...provisioned } = result;
  if (
    provisioned.created ||
    ownOrg ||
    (await emailOf(db, provisioned.userId)) === email
  ) {
    await placeProvisionedOrgPlan(provisioned.organizationId, dexId);
  }
  return provisioned;
}

async function emailOf(
  db: Kysely<Database>,
  userId: string,
): Promise<string | null> {
  const row = await db
    .selectFrom("user")
    .select("email")
    .where("id", "=", userId)
    .executeTakeFirst();
  return row?.email ?? null;
}

/**
 * The direct chat's channel, and the automation that answers it there
 * (`ensureDmAutomation`, Dex's), are extra to the org:
 * whatever stops them is logged, and the account still gets its org now and
 * the channel on a later call.
 */
async function addDmChannel(
  deps: DmChannelDeps,
  account: ChannelAccountRef,
  organizationId: string,
  dexId: string,
): Promise<void> {
  try {
    const result = await shareDmChannel(deps, {
      account,
      organizationId,
      issuerUserId: dexId,
    });
    if (result.status === "added" || result.status === "skipped") {
      console.info(
        JSON.stringify({
          event: `channel_account_dm_${result.status}`,
          channel: account.channel,
          organizationId,
          ...(result.status === "added"
            ? { connectionId: result.connectionId }
            : { reason: result.reason }),
        }),
      );
    }
    // Only with the channel: a person's later choice (the automation
    // removed) stands. Orgs that had it before are migration 308's. One an
    // earlier release made on a channel already there is made Dex's now.
    const channel =
      result.status === "added" || result.status === "present"
        ? result.connectionId
        : undefined;
    const chat = dmConversationId(account);
    // One transaction: an earlier one is never taken out without Dex's
    // added in its place.
    const replace = async (trx: Kysely<Database>, connectionId: string) => {
      const earlier =
        result.status === "present" && chat
          ? await dropEarlierDmAutomation(trx, {
              organizationId,
              dexId,
              connectionId,
              chat,
            })
          : 0;
      if (result.status !== "added" && earlier === 0) return null;
      const input = { organizationId, dexId, connectionId, account };
      const added = await ensureDmAutomation(trx, input);
      await ensureMorningFollowUp(trx, input);
      return added;
    };
    const automation = channel
      ? await (deps.db.isTransaction
          ? replace(deps.db, channel)
          : deps.db.transaction().execute((trx) => replace(trx, channel)))
      : null;
    if (automation === "added") {
      console.info(
        JSON.stringify({
          event: "channel_account_dm_automation_added",
          channel: account.channel,
          organizationId,
        }),
      );
    }
  } catch (err) {
    console.error(
      JSON.stringify({
        event: "channel_account_dm_failed",
        channel: account.channel,
        organizationId,
        error: String(err).slice(0, 300),
      }),
    );
  }
}

/**
 * The account's provisional user, made on first use. Written directly rather
 * than through Better Auth, whose user-create hook would also make the user a
 * personal org (and spend the user's AI trial credit on it).
 */
async function provisionalUser(
  db: Kysely<Database>,
  email: string,
  input: ProvisionChannelAccountInput,
): Promise<string> {
  const found = await db
    .selectFrom("user")
    .select("id")
    .where("email", "=", email)
    .executeTakeFirst();
  if (found) {
    // One this function made has never signed in. Anything else is a person
    // who registered the address, and must not be handed the org.
    if (await hasLogin(db, found.id)) {
      throw new ChannelAccountEmailTakenError(email);
    }
    await markProvisionalUser(db, found.id, input);
    return found.id;
  }
  const id = crypto.randomUUID();
  const now = new Date().toISOString();
  await sql`
    insert into "user" (id, email, "emailVerified", name, "createdAt", "updatedAt")
    values (${id}, ${email}, false, ${input.accountName || input.accountId}, ${now}, ${now})
  `.execute(db);
  await markProvisionalUser(db, id, input);
  return id;
}

/**
 * Whether the mapped user is this account's provisional user. One made
 * before provisioning recorded its users (the account's address, never
 * signed in) is recorded now.
 */
async function adoptedProvisionalUser(
  db: Kysely<Database>,
  userId: string,
  email: string,
  ref: ChannelAccountRef,
): Promise<boolean> {
  if (await isProvisionalUser(db, userId, ref)) return true;
  if ((await emailOf(db, userId)) !== email || (await hasLogin(db, userId))) {
    return false;
  }
  const recorded = await db
    .selectFrom("channel_account_provisional_users")
    .select("user_id")
    .where("channel", "=", ref.channel)
    .where("account_id", "=", ref.accountId)
    .executeTakeFirst();
  if (recorded) return false;
  await markProvisionalUser(db, userId, ref);
  return true;
}

/** The org an earlier, interrupted call made for this user, if any. */
async function ownedOrganization(
  db: Kysely<Database>,
  userId: string,
): Promise<string | null> {
  const rows = await db
    .selectFrom("member")
    .innerJoin("organization", "organization.id", "member.organizationId")
    .select(["organization.id", "organization.metadata"])
    .where("member.userId", "=", userId)
    .where("member.role", "=", "owner")
    .orderBy("member.createdAt", "asc")
    .execute();
  return rows.find((org) => !isOrgArchived(org))?.id ?? null;
}

/** Whether the mapped user was handed this org by this account's provisional
 *  user: the code sent to the account for it was used. */
async function tookOverOrg(
  db: Kysely<Database>,
  account: ChannelAccount,
): Promise<boolean> {
  const row = await db
    .selectFrom("channel_account_takeover_codes")
    .select("id")
    .where("channel", "=", account.channel)
    .where("account_id", "=", account.accountId)
    .where("user_id", "=", account.userId)
    .where("organization_id", "=", account.organizationId)
    .where("consumed_at", "is not", null)
    .executeTakeFirst();
  return !!row;
}

/**
 * The org made for this account's direct chat while its user holds it
 * (`channel_account_own_orgs`): never one picked because they own it. Null
 * when there is none, or it is archived, deleted or left by them.
 */
async function ownOrganization(
  db: Kysely<Database>,
  account: ChannelAccount,
): Promise<string | null> {
  const kept = await db
    .selectFrom("channel_account_own_orgs as own")
    .innerJoin("organization", "organization.id", "own.organization_id")
    .innerJoin("member", (join) =>
      join
        .onRef("member.organizationId", "=", "own.organization_id")
        .onRef("member.userId", "=", "own.user_id"),
    )
    .select(["organization.id", "organization.metadata"])
    .where("own.channel", "=", account.channel)
    .where("own.account_id", "=", account.accountId)
    .where("own.user_id", "=", account.userId)
    .executeTakeFirst();
  return kept && !isOrgArchived(kept) ? kept.id : null;
}

/**
 * Makes the org `ownOrganization` finds. Recorded on a connection of its own
 * as soon as it exists: whatever fails later in the call finds it next time
 * instead of making another.
 */
async function createOwnOrganization(
  db: Kysely<Database>,
  authApi: AuthOrganizationApi,
  input: ProvisionChannelAccountInput,
  userId: string,
): Promise<string> {
  const { id } = await createNamedOrganization(authApi, {
    baseName: orgBaseName(input.accountName),
    userId,
  });
  await db.transaction().execute(async (trx) => {
    // A real user made it, so Dex joined it with none of a founder org's
    // tools (`addDexToNewOrg`). Nobody has edited the role yet.
    await trx
      .updateTable("organizationRole")
      .set({ permission: JSON.stringify({ self: FOUNDER_DEX_TOOLS }) })
      .where("organizationId", "=", id)
      .where("role", "=", BOT_EXTRAS_ROLE)
      .execute();
    await trx
      .insertInto("channel_account_own_orgs")
      .values({
        channel: input.channel,
        account_id: input.accountId,
        user_id: userId,
        organization_id: id,
      })
      .onConflict((oc) =>
        oc.columns(["channel", "account_id"]).doUpdateSet({
          user_id: userId,
          organization_id: id,
          created_at: new Date(),
        }),
      )
      .execute();
  });
  return id;
}

/** The first word of the name, unless it has no letters (a phone number). */
function orgBaseName(accountName: string): string {
  const first = accountName.trim().split(/\s+/)[0] ?? "";
  return /\p{L}/u.test(first) ? first : "Workspace";
}

/**
 * Creating the org already did this (`addDexToNewOrg`), unless it failed
 * there or the role or membership is gone since. The tools come only with a
 * new `bot-extras` row: one an owner took off the role stays off.
 */
async function addDex(
  db: Kysely<Database>,
  authApi: AuthOrganizationApi,
  dexId: string,
  organizationId: string,
): Promise<void> {
  await ensureBotExtrasRole(db, organizationId, FOUNDER_DEX_TOOLS);
  await addMemberIdempotent(authApi, dexId, organizationId, BOT_MEMBER_ROLE);
}

async function slugOf(
  db: Kysely<Database>,
  organizationId: string,
): Promise<string> {
  const org = await db
    .selectFrom("organization")
    .select("slug")
    .where("id", "=", organizationId)
    .executeTakeFirstOrThrow();
  return org.slug;
}
