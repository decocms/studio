import { type Kysely, sql } from "kysely";
import {
  channelAccountEmail,
  DEX_EMAIL,
} from "@decocms/shared/auth/bot-account";
import { BOT_EXTRAS_ROLE, BOT_MEMBER_ROLE } from "@decocms/shared/auth/roles";
import { isOrgArchived } from "@decocms/shared/organization/org-archived";
import type { ToolName } from "@decocms/shared/tools/registry-metadata";
import { dexUserId, ensureBotExtrasRole } from "@/auth/bot-role";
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
  type ChannelAccountRef,
  ChannelAccountStorage,
} from "@/storage/channel-accounts";
import { PermissionRequestStorage } from "@/storage/permission-requests";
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
}

export interface ProvisionedChannelAccount {
  userId: string;
  organizationId: string;
  organizationSlug: string;
  /** False when the account was already mapped before this call. */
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
 * member there with the bot role (its `bot-extras` holding
 * `FOUNDER_DEX_TOOLS`), and the `channel_accounts` row. Runs in that
 * org act as Dex; the provisional user never runs anything.
 *
 * Idempotent per account. A second call returns the existing mapping with
 * `created: false`, and restores Dex's membership and tools when the mapping
 * is still a provisional user's. A mapping to a real user is returned as it
 * is. Calls for
 * one account are serialized by an advisory lock, and each step finds what an
 * interrupted earlier call left before creating anything.
 *
 * With `dm` given, a provisional user's org also gets the account's direct
 * chat with the deployment's number as a channel (`shareDmChannel`), on the
 * first call and on any later one while it has none, with the automation
 * that answers it there (`ensureDmAutomation`). A real user's org doesn't:
 * their chat with the number may be about any of their orgs.
 *
 * The provisional user is recorded in `channel_account_provisional_users`.
 * When the person signs in through a connect link and types the code Studio
 * sends to the account, spending the claim makes them the org's owner and
 * deletes the provisional user (`takeOverProvisionalUser`).
 *
 * After the transaction, a provisional user's org that is still on no plan is
 * put on the gateway's internal Channel plan (`placeProvisionedOrgPlan`), on
 * the first call and on any later one. A failure there is logged and the call
 * still succeeds.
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

  const provisioned = await db.transaction().execute(async (trx) => {
    await lockChannelAccount(trx, input);

    // Better Auth writes on its own connections, which can't see rows
    // uncommitted in `trx`; the lock is what keeps concurrent calls apart.
    const existing = await new ChannelAccountStorage(trx).get(input);
    if (existing) {
      if (await adoptedProvisionalUser(trx, existing.userId, email, input)) {
        await addDex(db, authApi, dexId, existing.organizationId);
        await shareDm(existing.organizationId);
      }
      return {
        userId: existing.userId,
        organizationId: existing.organizationId,
        organizationSlug: await slugOf(trx, existing.organizationId),
        created: false,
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
    };
  });
  if (
    provisioned.created ||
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

/** The first word of the name, unless it has no letters (a phone number). */
function orgBaseName(accountName: string): string {
  const first = accountName.trim().split(/\s+/)[0] ?? "";
  return /\p{L}/u.test(first) ? first : "Workspace";
}

/**
 * What Dex may do in a founder's org beyond the `bot` role: open a pull
 * request on the org's repository and merge it (`changes:propose` and
 * `changes:publish`). In the org's `bot-extras`, not in `bot`: Dex is a
 * member of every org. Merging only once the founder approves is Dex's
 * instruction, not a grant. Migration 320 gave the orgs provisioned before.
 */
export const FOUNDER_DEX_TOOLS: readonly ToolName[] = [
  "CHANGE_REQUEST_MERGE",
  "CHANGE_REQUEST_OPEN",
  "REPOSITORY_COMMIT_FILES",
  "REPOSITORY_READ_FILE",
];

async function addDex(
  db: Kysely<Database>,
  authApi: AuthOrganizationApi,
  dexId: string,
  organizationId: string,
): Promise<void> {
  await ensureBotExtrasRole(db, organizationId);
  await new PermissionRequestStorage(db).addToRole(
    organizationId,
    BOT_EXTRAS_ROLE,
    { self: [...FOUNDER_DEX_TOOLS] },
  );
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
