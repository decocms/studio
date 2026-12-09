import { channelAccountEmail } from "@decocms/shared/auth/bot-account";
import { type Kysely, sql, type Transaction } from "kysely";
import type { ChannelAccountRef } from "./channel-accounts";
import type { Database } from "./types";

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

/** Whether the user has any way to sign in (an `account` row). */
export async function hasLogin(
  db: Kysely<Database>,
  userId: string,
): Promise<boolean> {
  const rows = await sql<{ one: number }>`
    select 1 as one from account where "userId" = ${userId} limit 1
  `.execute(db);
  return rows.rows.length > 0;
}

/**
 * Whether `userId` is the provisional user Studio made for this channel
 * account: it has the account's address and no way to sign in. Someone who
 * registered that address themselves is a person, not a placeholder.
 */
export async function isProvisionalUser(
  db: Kysely<Database>,
  userId: string,
  ref: ChannelAccountRef,
): Promise<boolean> {
  const user = await db
    .selectFrom("user")
    .select("email")
    .where("id", "=", userId)
    .executeTakeFirst();
  if (user?.email !== channelAccountEmail(ref.channel, ref.accountId)) {
    return false;
  }
  return !(await hasLogin(db, userId));
}

/** Rows that are the user's identity rather than something made in the org. */
const IDENTITY_TABLES = new Set([
  "public.session",
  "public.account",
  "public.passkey",
  "public.twoFactor",
  "public.member",
  "public.channel_accounts",
]);

/**
 * Columns that name who made or changed a row without a foreign key to the
 * user (automations, AI provider keys, task cards…). Only read in tables
 * with an `organization_id`, and only that org's rows are touched.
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
  return rows.filter((r) => !IDENTITY_TABLES.has(`${r.schema}.${r.table}`));
}

function isUniqueViolation(error: unknown): boolean {
  return error instanceof Error && "code" in error && error.code === "23505";
}

/**
 * Point one column's rows from `from` to `to`. A row the move would make a
 * duplicate (a per-user setting `to` already has) stays behind and goes with
 * the provisional user.
 */
async function reassign(
  trx: Transaction<Database>,
  ref: UserReference,
  move: { organizationId: string; from: string; to: string },
): Promise<void> {
  const column = sql.id(ref.column);
  const inOrg = ref.org_column
    ? sql`and ${sql.id(ref.org_column)} = ${move.organizationId}`
    : sql``;
  await sql`savepoint channel_takeover`.execute(trx);
  try {
    await sql`
      update ${sql.id(ref.schema, ref.table)} set ${column} = ${move.to}
      where ${column} = ${move.from} ${inOrg}
    `.execute(trx);
  } catch (error) {
    if (!isUniqueViolation(error)) throw error;
    await sql`rollback to savepoint channel_takeover`.execute(trx);
  }
  await sql`release savepoint channel_takeover`.execute(trx);
}

/** `to` owns the org: their membership promoted, or the provisional one's moved to them. */
async function makeOwner(
  trx: Transaction<Database>,
  move: { organizationId: string; from: string; to: string },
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
 * for it: they become its owner, everything the provisional user made or
 * holds in the org (the self connection and its API key, agents,
 * automations, AI provider key, chats…) becomes theirs, and the provisional
 * user is deleted. Other members, Dex among them, are left as they are.
 *
 * Runs inside the claim's transaction, so a failure here leaves the claim
 * unspent and the org as it was.
 */
export async function takeOverProvisionalUser(
  trx: Transaction<Database>,
  input: { organizationId: string; provisionalUserId: string; userId: string },
): Promise<void> {
  const move = {
    organizationId: input.organizationId,
    from: input.provisionalUserId,
    to: input.userId,
  };
  await makeOwner(trx, move);
  for (const ref of await userReferences(trx)) {
    await reassign(trx, ref, move);
  }
  await trx.deleteFrom("member").where("userId", "=", move.from).execute();
  await trx.deleteFrom("user").where("id", "=", move.from).execute();
}
