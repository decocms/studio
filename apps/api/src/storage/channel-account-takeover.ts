import { createHash } from "node:crypto";
import {
  channelAccountEmail,
  DEX_EMAIL,
} from "@decocms/shared/auth/bot-account";
import { getWellKnownSelfConnection } from "@decocms/shared/sdk";
import { type Kysely, sql, type Transaction } from "kysely";
import { getBaseUrl } from "../core/server-constants";
import type { ChannelAccountRef } from "./channel-accounts";
import type { Database } from "./types";

/**
 * How a connect link's token is stored (migration 297): it signs a person
 * in, so the database never holds it as it is.
 */
export function claimTokenHash(token: string): string {
  return createHash("sha256").update(token).digest("hex");
}

/**
 * The stored ids a link's token matches: its hash, and, while pods from
 * before migration 297 may still write them, the token itself. A token
 * always starts `chc_`, which a hash never does, so a hash sent as a token
 * matches nothing.
 */
// ponytail: drop the plaintext match one release after 297 is everywhere.
export function claimIdsOf(token: string): string[] {
  const hash = claimTokenHash(token);
  return token.startsWith("chc_") ? [hash, token] : [hash];
}

/**
 * Serializes work on one channel account across transactions: provisioning
 * its user and org, and handing that org to the person who claims it.
 */
export async function lockChannelAccount(
  trx: Transaction<Database>,
  ref: ChannelAccountRef,
): Promise<void> {
  await sql`select pg_advisory_xact_lock(hashtext(${`channel-account:${ref.channel}:${ref.accountId}`})::bigint)`.execute(
    trx,
  );
}

/**
 * Whether the user has a login of its own: an `account` row (password,
 * social, SSO) or a passkey. A session alone isn't one: a provisional user
 * signs in by following a connect link sent to its channel account
 * (`auth/channel-claim-sign-in.ts`), which only proves it holds the
 * account.
 */
export async function hasLogin(
  db: Kysely<Database>,
  userId: string,
): Promise<boolean> {
  const rows = await sql<{ one: number }>`
    select 1 as one from account where "userId" = ${userId}
    union all
    select 1 from passkey where "userId" = ${userId}
    limit 1
  `.execute(db);
  return rows.rows.length > 0;
}

/**
 * Record that `provisionChannelAccount` made `userId` for this account. A
 * user it made before the record existed (no login, the account's address)
 * is recorded on the next call for the account.
 */
export async function markProvisionalUser(
  db: Kysely<Database>,
  userId: string,
  ref: ChannelAccountRef,
): Promise<void> {
  await db
    .insertInto("channel_account_provisional_users")
    .values({
      user_id: userId,
      channel: ref.channel,
      account_id: ref.accountId,
    })
    .onConflict((oc) => oc.doNothing())
    .execute();
}

/**
 * Whether `userId` is the provisional user Studio made for this channel
 * account: provisioning recorded it, it still has the account's address, and
 * it has no login of its own. Anyone else is a person, not a placeholder.
 */
export async function isProvisionalUser(
  db: Kysely<Database>,
  userId: string,
  ref: ChannelAccountRef,
): Promise<boolean> {
  const row = await db
    .selectFrom("channel_account_provisional_users as p")
    .innerJoin("user as u", "u.id", "p.user_id")
    .select("u.email")
    .where("p.user_id", "=", userId)
    .where("p.channel", "=", ref.channel)
    .where("p.account_id", "=", ref.accountId)
    .executeTakeFirst();
  if (row?.email !== channelAccountEmail(ref.channel, ref.accountId)) {
    return false;
  }
  return !(await hasLogin(db, userId));
}

/**
 * The takeover stopped before deleting anything: deleting the provisional
 * user would have taken rows with it that the move left behind. The whole
 * transaction rolls back, the claim included.
 */
export class ChannelTakeoverBlockedError extends Error {
  constructor(
    readonly reason: "member_elsewhere" | "duplicate" | "still_referenced",
    readonly where?: string,
  ) {
    super(
      "This organization can't be handed over automatically. Nothing was changed; contact support.",
    );
    this.name = "ChannelTakeoverBlockedError";
  }
}

/**
 * Not moved to the claimant. Login rows must not exist for a provisional
 * user, and the check after the move refuses any; memberships are handled on
 * their own; the provisional record goes with the user.
 */
const NOT_MOVED = new Set([
  "public.account",
  "public.passkey",
  "public.twoFactor",
  "public.member",
  "public.channel_accounts",
  "public.channel_account_takeover_codes",
  "public.channel_account_provisional_users",
]);

/**
 * Credentials the provisional user holds are revoked rather than moved: they
 * would act as the claimant. That includes its sessions, from following
 * a connect link sent to the account. Its API keys bound to this org from
 * before it ever signed in are the exception (`keptKeys`).
 */
const REVOKED = new Set([
  "public.session",
  "public.oauthClient",
  "public.oauth2AccessToken",
  "public.oauthRefreshToken",
  "public.oauth2Consent",
  // Tables of the OAuth plugin Better Auth 1.7 removed; kept until dropped.
  "public.oauthAccessToken",
  "public.oauthConsent",
  "public.oauthApplication",
]);

/** Left in place when the user is deleted, and deleted with it. */
const DELETED_WITH_USER = new Set([
  "public.member",
  "public.channel_account_provisional_users",
]);

/**
 * Columns that name who made or changed a row without a foreign key to the
 * user (automations, AI provider keys, task cards…). Only read in tables
 * with an `organization_id`.
 */
const AUTHOR_COLUMNS = [
  "created_by",
  "updated_by",
  "assignee_id",
  "assigned_by",
  "author_id",
  "actor_id",
];

interface UserReference {
  schema: string;
  table: string;
  column: string;
  org_column: string | null;
}

const nameOf = (ref: UserReference) => `${ref.schema}.${ref.table}`;

/**
 * Every column that can hold a user id: foreign keys to `user`, and the
 * author columns above. Read from the catalog so a table added later is
 * covered without touching this file.
 */
async function userReferences(
  trx: Transaction<Database>,
): Promise<UserReference[]> {
  const { rows } = await sql<UserReference>`
    with refs as (
      select k.conrelid as rel, a.attname::text as col
      from pg_constraint k
      join pg_attribute a on a.attrelid = k.conrelid and a.attnum = k.conkey[1]
      where k.contype = 'f'
        and k.confrelid = 'public."user"'::regclass
        and cardinality(k.conkey) = 1
        and k.conparentid = 0
      union
      select a.attrelid, a.attname::text
      from pg_attribute a
      join pg_class c on c.oid = a.attrelid
      join pg_attribute o on o.attrelid = a.attrelid
        and o.attname = 'organization_id' and not o.attisdropped
      where c.relkind in ('r', 'p')
        and not c.relispartition
        and a.attname::text = any(${AUTHOR_COLUMNS}::text[])
        and not a.attisdropped
        and a.atttypid in ('text'::regtype, 'varchar'::regtype)
    )
    select n.nspname::text as "schema", c.relname::text as "table", refs.col as "column",
      (
        select o.attname::text from pg_attribute o
        where o.attrelid = c.oid
          and o.attname in ('organization_id', 'organizationId')
          and not o.attisdropped
        limit 1
      ) as "org_column"
    from refs
    join pg_class c on c.oid = refs.rel
    join pg_namespace n on n.oid = c.relnamespace
    order by 1, 2, 3
  `.execute(trx);
  return rows;
}

function isUniqueViolation(error: unknown): boolean {
  return error instanceof Error && "code" in error && error.code === "23505";
}

interface Move {
  organizationId: string;
  from: string;
  to: string;
}

/** Tables some foreign key points at: deleting one of their rows can cascade. */
async function referencedTables(
  trx: Transaction<Database>,
): Promise<Set<string>> {
  const { rows } = await sql<{ name: string }>`
    select distinct n.nspname::text || '.' || c.relname::text as name
    from pg_constraint k
    join pg_class c on c.oid = k.confrelid
    join pg_namespace n on n.oid = c.relnamespace
    where k.contype = 'f'
  `.execute(trx);
  return new Set(rows.map((r) => r.name));
}

/**
 * Point one column's rows from `from` to `to`, only this org's where the
 * table has an org column. When the move would duplicate a row `to` already
 * has (a per-user setting), the rows are moved one by one: the provisional
 * user's duplicate is deleted when nothing references its table, so the
 * delete reaches nothing else; otherwise the takeover stops. Each drop is
 * logged.
 */
async function reassign(
  trx: Transaction<Database>,
  ref: UserReference,
  move: Move,
  referenced: Set<string>,
): Promise<void> {
  const table = sql.id(ref.schema, ref.table);
  const column = sql.id(ref.column);
  const inOrg = ref.org_column
    ? sql`and ${sql.id(ref.org_column)} = ${move.organizationId}`
    : sql``;
  const attempt = async (run: () => Promise<unknown>): Promise<boolean> => {
    await sql`savepoint channel_takeover`.execute(trx);
    try {
      await run();
    } catch (error) {
      if (!isUniqueViolation(error)) throw error;
      await sql`rollback to savepoint channel_takeover`.execute(trx);
      return false;
    }
    await sql`release savepoint channel_takeover`.execute(trx);
    return true;
  };

  const moved = await attempt(() =>
    sql`update ${table} set ${column} = ${move.to} where ${column} = ${move.from} ${inOrg}`.execute(
      trx,
    ),
  );
  if (moved) return;

  const where = `${nameOf(ref)}.${ref.column}`;
  if (referenced.has(nameOf(ref))) {
    throw new ChannelTakeoverBlockedError("duplicate", where);
  }
  const { rows } = await sql<{ row: string }>`
    select ctid::text as row from ${table} where ${column} = ${move.from} ${inOrg}
  `.execute(trx);
  let dropped = 0;
  for (const { row } of rows) {
    // The user column too: on a partitioned table a ctid repeats across
    // partitions.
    const one = sql`ctid = ${row}::tid and ${column} = ${move.from} ${inOrg}`;
    const ok = await attempt(() =>
      sql`update ${table} set ${column} = ${move.to} where ${one}`.execute(trx),
    );
    if (ok) continue;
    await sql`delete from ${table} where ${one}`.execute(trx);
    dropped++;
  }
  console.info(
    JSON.stringify({
      event: "channel_takeover_duplicates_dropped",
      where,
      dropped,
      organizationId: move.organizationId,
    }),
  );
}

/**
 * Whether an API key's metadata binds it to `organizationId`. Better Auth
 * stores it as JSON text, stringified twice on older rows.
 */
function isBoundTo(metadata: unknown, organizationId: string): boolean {
  let parsed: unknown = metadata;
  for (let depth = 0; depth < 2 && typeof parsed === "string"; depth++) {
    try {
      parsed = JSON.parse(parsed);
    } catch {
      return false;
    }
  }
  if (!parsed || typeof parsed !== "object" || !("organization" in parsed)) {
    return false;
  }
  const org = parsed.organization;
  return (
    !!org && typeof org === "object" && "id" in org && org.id === organizationId
  );
}

/**
 * The provisional user's API keys that go to the claimant: those bound to
 * this org (`isBoundTo`), which Studio minted for the org's own connections.
 * They keep working only in this org, and its owner already holds that
 * much. None once anyone signed in as the user (`cleanSlate`).
 */
async function keptKeys(
  trx: Transaction<Database>,
  move: Move,
  signedIn: boolean,
): Promise<Set<string>> {
  if (signedIn) return new Set();
  const { rows } = await sql<{ id: string; metadata: unknown }>`
    select id, metadata from apikey where "userId" = ${move.from}
  `.execute(trx);
  return new Set(
    rows
      .filter((key) => isBoundTo(key.metadata, move.organizationId))
      .map((key) => key.id),
  );
}

/** Whether `userId` is a channel account's provisional user. */
export async function isProvisionalUserId(
  db: Kysely<Database>,
  userId: string,
): Promise<boolean> {
  const row = await db
    .selectFrom("channel_account_provisional_users")
    .select("user_id")
    .where("user_id", "=", userId)
    .executeTakeFirst();
  return !!row;
}

/**
 * Whether anyone signed in as the provisional user, by a link sent to its
 * account: its org is then handed over clean (`cleanSlate`).
 */
export async function hasSignedIn(
  db: Kysely<Database>,
  userId: string,
): Promise<boolean> {
  const row = await db
    .selectFrom("channel_account_provisional_users")
    .select("verified_at")
    .where("user_id", "=", userId)
    .executeTakeFirst();
  return !!row?.verified_at;
}

/**
 * Whoever followed a link sent to the account held a session as the
 * provisional user, the org's owner, and could plant what would act for
 * the claimant later. Once anyone has, the org is handed over clean: only
 * Dex and the claimant stay members, invitations and invite links go, the
 * automations and connections the user made are turned off, its model keys
 * and the org's SSO go, the self connection is put back as provisioning
 * made it, and none of its keys are kept (`keptKeys`; the caller mints the
 * self connection a new one: `reissueSelfConnection`).
 */
async function cleanSlate(
  trx: Transaction<Database>,
  move: Move,
): Promise<string[]> {
  const { rows: removed } = await sql<{ userId: string }>`
    delete from member m
    where m."organizationId" = ${move.organizationId}
      and m."userId" not in (${move.from}, ${move.to})
      and not exists (
        select 1 from "user" u where u.id = m."userId" and u.email = ${DEX_EMAIL}
      )
    returning m."userId"
  `.execute(trx);
  await sql`
    delete from invitation where "organizationId" = ${move.organizationId}
  `.execute(trx);
  await trx
    .updateTable("organization_invite_links")
    .set({ revoked_at: new Date() })
    .where("organization_id", "=", move.organizationId)
    .where("revoked_at", "is", null)
    .execute();
  const made = trx
    .selectFrom("automations")
    .select("id")
    .where("organization_id", "=", move.organizationId)
    .where("created_by", "=", move.from)
    // Built-ins can't be edited, and run as the org, not as their creator.
    .where("system_key", "is", null);
  await trx
    .deleteFrom("automation_triggers")
    .where("automation_id", "in", made)
    .execute();
  await trx
    .updateTable("automations")
    .set({ active: false })
    .where("id", "in", made)
    .execute();
  // Its connections would get the claimant's x-studio-token on the next
  // call; the claimant turns each back on. Agents (VIRTUAL) send nothing.
  const self = `${move.organizationId}_self`;
  const planted = trx
    .selectFrom("connections")
    .select("id")
    .where("organization_id", "=", move.organizationId)
    .where("created_by", "=", move.from);
  await trx
    .deleteFrom("downstream_tokens")
    .where("connectionId", "in", planted)
    .execute();
  await trx
    .updateTable("connections")
    .set({ status: "inactive" })
    .where("id", "in", planted)
    .where("id", "!=", self)
    .where("connection_type", "!=", "VIRTUAL")
    .execute();
  // The self connection as provisioning made it; the caller mints its key
  // (`reissueSelfConnection`). Until then it has none.
  await trx
    .updateTable("connections")
    .set({
      connection_url: getWellKnownSelfConnection(
        getBaseUrl(),
        move.organizationId,
      ).connection_url,
      connection_headers: null,
      oauth_config: null,
      connection_token: null,
    })
    .where("id", "=", self)
    .execute();
  // Model keys it added could send the claimant's chats to its own
  // endpoint or account; the org's provisioned Deco key stays.
  await trx
    .deleteFrom("ai_provider_keys")
    .where("organization_id", "=", move.organizationId)
    .where("created_by", "=", move.from)
    .where("provider_id", "!=", "deco")
    .execute();
  // Only an owner sets SSO, and it was the only one.
  await trx
    .deleteFrom("org_sso_config")
    .where("organization_id", "=", move.organizationId)
    .execute();
  return removed.map((row) => row.userId);
}

/** The provisional user's credentials, except the keys it hands over. */
async function revokeCredentials(
  trx: Transaction<Database>,
  refs: UserReference[],
  move: Move,
  signedIn: boolean,
): Promise<void> {
  for (const ref of refs) {
    if (!REVOKED.has(nameOf(ref))) continue;
    await sql`
      delete from ${sql.id(ref.schema, ref.table)}
      where ${sql.id(ref.column)} = ${move.from}
    `.execute(trx);
  }
  const kept = await keptKeys(trx, move, signedIn);
  const { rows: keys } = await sql<{ id: string }>`
    select id from apikey where "userId" = ${move.from}
  `.execute(trx);
  const revoked = keys.filter((key) => !kept.has(key.id)).map((key) => key.id);
  if (revoked.length > 0) {
    await sql`delete from apikey where id = any(${revoked}::text[])`.execute(
      trx,
    );
  }
}

/** A reference to `from` still left anywhere the user's deletion would reach. */
async function leftover(
  trx: Transaction<Database>,
  refs: UserReference[],
  from: string,
): Promise<string | null> {
  for (const ref of refs) {
    if (DELETED_WITH_USER.has(nameOf(ref))) continue;
    const { rows } = await sql<{ one: number }>`
      select 1 as one from ${sql.id(ref.schema, ref.table)}
      where ${sql.id(ref.column)} = ${from} limit 1
    `.execute(trx);
    if (rows.length > 0) return `${nameOf(ref)}.${ref.column}`;
  }
  return null;
}

/** `to` owns the org: their membership promoted, or the provisional one's moved to them. */
async function makeOwner(
  trx: Transaction<Database>,
  move: Move,
): Promise<void> {
  const promoted = await trx
    .updateTable("member")
    .set({ role: "owner" })
    .where("organizationId", "=", move.organizationId)
    .where("userId", "=", move.to)
    .executeTakeFirst();
  if (Number(promoted.numUpdatedRows) > 0) return;
  const moved = await trx
    .updateTable("member")
    .set({ userId: move.to, role: "owner" })
    .where("organizationId", "=", move.organizationId)
    .where("userId", "=", move.from)
    .executeTakeFirst();
  if (Number(moved.numUpdatedRows) > 0) return;
  await trx
    .insertInto("member")
    .values({
      id: crypto.randomUUID(),
      organizationId: move.organizationId,
      userId: move.to,
      role: "owner",
      createdAt: new Date().toISOString(),
    })
    .execute();
}

/**
 * The person who claimed a channel account takes over the org Studio made
 * for it: they become its owner, what the provisional user made or holds in
 * the org (the self connection and its API key, agents, automations, AI
 * provider key, chats…) becomes theirs, its other credentials are revoked,
 * and the provisional user is deleted. Other members, Dex among them, are
 * left as they are, unless someone signed in as the user (`cleanSlate`).
 *
 * Fails closed: a provisional user that is a member elsewhere, a duplicate
 * the move can't drop safely (`reassign`), or any reference still left
 * after the move (another org's rows, a sign-in) throws
 * `ChannelTakeoverBlockedError` before the user is deleted, so its deletion
 * can't cascade into data nobody moved.
 *
 * Runs inside the claim's transaction, so a failure here leaves the claim
 * unspent and the org as it was.
 */
export async function takeOverProvisionalUser(
  trx: Transaction<Database>,
  input: { organizationId: string; provisionalUserId: string; userId: string },
): Promise<{ cleanSlate: boolean; removedMembers: string[] }> {
  const move = {
    organizationId: input.organizationId,
    from: input.provisionalUserId,
    to: input.userId,
  };
  const elsewhere = await trx
    .selectFrom("member")
    .select("id")
    .where("userId", "=", move.from)
    .where("organizationId", "<>", move.organizationId)
    .executeTakeFirst();
  if (elsewhere) throw new ChannelTakeoverBlockedError("member_elsewhere");

  const signedIn = await hasSignedIn(trx, move.from);
  const removedMembers = signedIn ? await cleanSlate(trx, move) : [];

  await makeOwner(trx, move);
  const refs = await userReferences(trx);
  const referenced = await referencedTables(trx);
  await revokeCredentials(trx, refs, move, signedIn);
  for (const ref of refs) {
    const name = nameOf(ref);
    if (NOT_MOVED.has(name) || REVOKED.has(name)) continue;
    await reassign(trx, ref, move, referenced);
  }
  const left = await leftover(trx, refs, move.from);
  if (left) throw new ChannelTakeoverBlockedError("still_referenced", left);

  await trx.deleteFrom("member").where("userId", "=", move.from).execute();
  await trx.deleteFrom("user").where("id", "=", move.from).execute();
  return {
    cleanSlate: signedIn,
    removedMembers: [move.from, ...removedMembers],
  };
}
