import { type Kysely, type RawBuilder, sql, type Transaction } from "kysely";
import type { Database } from "./types";

/**
 * Channels: one conversation, one connection. At the source a conversation
 * has one account answering for it, and that account can change (a group
 * handed from a personal number to the bot's). Its events then arrive under
 * another connection of the same organization and source, with the same id.
 * Ingestion keeps a single copy, under the connection that sends it now:
 *
 * - held only by another connection: it moves to the sender's;
 * - held by the sender's and by others (duplicates from before this rule, or
 *   two first batches racing): the others are folded into the sender's;
 * - moved (or put off) less than a day ago: it stays where it is, and the
 *   batch is applied to it there, so two connections that both keep sending
 *   it don't pull it back and forth.
 *
 * Never across organizations or sources. A one-to-one chat is left alone:
 * its id is the other party's, so two accounts talking to the same person
 * share an id without sharing a conversation.
 */

type Db = Kysely<Database> | Transaction<Database>;

/** How long a conversation stays where it is after a move, or a put-off one. */
export const CONVERSATION_MOVE_COOLDOWN_MS = 24 * 60 * 60 * 1000;

/**
 * The longest one statement of a move may run. A conversation with hundreds
 * of thousands of messages rewrites every one of their index entries; past
 * this the whole batch rolls back and is applied without moving.
 */
const MOVE_STATEMENT_TIMEOUT_MS = 10 * 60 * 1000;

/** Conversations named in one structured log line. */
const LOGGED = 20;

/** One stored copy of a conversation id, under one connection. */
export interface ConversationCopy {
  connection_id: string;
  external_id: string;
  kind: string;
  moved_at: Date | null;
}

export interface ConversationPlan {
  /** The connection the batch's rows for this conversation are written under. */
  home: string;
  /** Copies to fold into `home` first; only ever into the sender's. */
  absorb: string[];
  /** Every connection holding a copy once `absorb` is done. */
  holders: string[];
  /** A move the batch asked for and didn't get, and why. */
  putOff: { heldBy: string; reason: "cooldown" | "cost" } | null;
}

/**
 * Whether copies under different connections are one conversation: none is a
 * one-to-one chat, and at least one says what it is. A stub born from a
 * message alone (`unknown`) doesn't say.
 */
function sameConversation(kinds: (string | undefined)[]): boolean {
  const known = kinds.filter((k) => k !== undefined && k !== "unknown");
  return known.length > 0 && !known.includes("direct");
}

/**
 * Where a batch from `connectionId` writes one conversation, given the copies
 * the organization holds for the source. `claims`: the batch upserts the
 * conversation or a message of it (a delete alone moves nothing). `moves`:
 * false applies everything in place.
 */
export function planConversation(input: {
  connectionId: string;
  copies: ConversationCopy[];
  claims: boolean;
  /** The kind the batch gives it, when it gives one. */
  kind?: string;
  now: Date;
  moves: boolean;
}): ConversationPlan {
  const { connectionId, copies } = input;
  const own = copies.some((c) => c.connection_id === connectionId);
  const others = copies
    .filter((c) => c.connection_id !== connectionId)
    .map((c) => c.connection_id)
    .sort();
  const first = others[0];
  if (
    first === undefined ||
    !sameConversation([...copies.map((c) => c.kind), input.kind])
  ) {
    return {
      home: connectionId,
      absorb: [],
      holders: [connectionId],
      putOff: null,
    };
  }
  const holder = own ? connectionId : first;
  const inPlace = {
    home: holder,
    absorb: [],
    holders: copies.map((c) => c.connection_id),
  };
  if (!input.claims) return { ...inPlace, putOff: null };
  const cooling = copies.some(
    (c) =>
      c.moved_at !== null &&
      input.now.getTime() - new Date(c.moved_at).getTime() <
        CONVERSATION_MOVE_COOLDOWN_MS,
  );
  if (cooling || !input.moves) {
    return {
      ...inPlace,
      putOff: { heldBy: holder, reason: cooling ? "cooldown" : "cost" },
    };
  }
  return {
    home: connectionId,
    absorb: others,
    holders: [connectionId],
    putOff: null,
  };
}

/**
 * The copies of these conversation ids that the organization holds under a
 * connection of the same source as `connectionId`, its own included: a
 * lookup by `conversations_pk` per connection.
 */
const copiesOf = (
  organizationId: string,
  connectionId: string,
  ids: string[],
) => sql`
  FROM channels.conversations c
  WHERE c.organization_id = ${organizationId}
    AND c.external_id IN (${sql.join(ids)})
    AND c.connection_id IN (
      SELECT k.id FROM channels.connections k
      JOIN channels.connections me
        ON me.organization_id = k.organization_id AND me.source = k.source
      WHERE me.id = ${connectionId} AND me.organization_id = ${organizationId})`;

/** The copies changed while this transaction waited for them: start over. */
export class ConversationCopiesChanged extends Error {
  constructor() {
    super("Channel conversations changed connection during the batch.");
  }
}

const copyKey = (c: { connection_id: string; external_id: string }) =>
  `${c.connection_id}\u0000${c.external_id}`;

/**
 * Lock every copy of these conversation ids that the organization holds under
 * a connection of the same source as `connectionId`, the sender's own
 * included, in one order for every caller. Whoever writes a conversation, its
 * messages or its labels takes this lock first, so a batch and a move wait
 * for each other instead of deadlocking.
 *
 * A copy another transaction inserted while this one waited isn't in the
 * locked set (the statement's snapshot is older), so a second look compares
 * and, when it differs, the transaction starts over with nothing held.
 */
async function lockConversationCopies(
  trx: Transaction<Database>,
  organizationId: string,
  connectionId: string,
  ids: string[],
): Promise<ConversationCopy[]> {
  if (ids.length === 0) return [];
  const copies = copiesOf(organizationId, connectionId, ids);
  const { rows: locked } = await sql<ConversationCopy>`
    SELECT c.connection_id, c.external_id, c.kind, c.moved_at ${copies}
    ORDER BY c.external_id, c.connection_id
    FOR UPDATE OF c
  `.execute(trx);
  const { rows: seen } = await sql<{
    connection_id: string;
    external_id: string;
  }>`SELECT c.connection_id, c.external_id ${copies}`.execute(trx);
  const held = new Set(locked.map(copyKey));
  if (seen.length !== held.size || seen.some((c) => !held.has(copyKey(c)))) {
    throw new ConversationCopiesChanged();
  }
  return locked;
}

/**
 * Where each of these conversation ids is stored for a writer that names
 * them by `connectionId`: under it, or else under the other connections of
 * the organization and source that hold the same conversation. Takes no
 * lock; ids stored nowhere are left out.
 */
export async function conversationHolders(
  db: Db,
  organizationId: string,
  connectionId: string,
  ids: string[],
): Promise<Map<string, string[]>> {
  const holders = new Map<string, string[]>();
  if (ids.length === 0) return holders;
  const { rows } = await sql<ConversationCopy>`
    SELECT c.connection_id, c.external_id, c.kind, c.moved_at
    ${copiesOf(organizationId, connectionId, ids)}
  `.execute(db);
  const byId = new Map<string, ConversationCopy[]>();
  for (const copy of rows) {
    byId.set(copy.external_id, [...(byId.get(copy.external_id) ?? []), copy]);
  }
  for (const [id, copies] of byId) {
    if (copies.some((c) => c.connection_id === connectionId)) {
      holders.set(id, [connectionId]);
    } else if (sameConversation(copies.map((c) => c.kind))) {
      holders.set(id, copies.map((c) => c.connection_id).sort());
    }
  }
  return holders;
}

/**
 * Lock these conversations of one connection, in the order
 * `lockConversationCopies` takes them, and return the ids still stored.
 */
export async function lockConversations(
  trx: Transaction<Database>,
  connectionId: string,
  ids: string[],
): Promise<Set<string>> {
  if (ids.length === 0) return new Set();
  const rows = await trx
    .selectFrom("channels.conversations")
    .select("external_id")
    .where("connection_id", "=", connectionId)
    .where("external_id", "in", ids)
    .orderBy("external_id")
    .forUpdate()
    .execute();
  return new Set(rows.map((r) => r.external_id));
}

/**
 * Copy people from one connection to another, so the authors of messages
 * that now live under `to` still resolve to a name and a picture there (a
 * picture's file is per channel and person, not per connection). `source`
 * selects the `(connection_id, external_id)` of the rows to copy. Where `to`
 * already has the person, `prefer` says whose fields win; the other side
 * only fills what is missing.
 */
export async function copyPeople(
  db: Db,
  input: {
    organizationId: string;
    /** The connections copied from: bounds the read to their rows. */
    from: string[];
    to: string;
    source: RawBuilder<unknown>;
    prefer: "stored" | "copied";
    now: Date;
  },
): Promise<void> {
  const field = (column: string) => {
    const stored = sql.ref(`people.${column}`);
    const copied = sql.ref(`excluded.${column}`);
    return input.prefer === "stored"
      ? sql`coalesce(${stored}, ${copied})`
      : sql`coalesce(${copied}, ${stored})`;
  };
  const stored = sql`coalesce(people.raw, '{}'::jsonb)`;
  const copied = sql`coalesce(excluded.raw, '{}'::jsonb)`;
  // One row per person (two source connections may both have them), in id
  // order so concurrent copies take the rows in the same order.
  await sql`
    INSERT INTO channels.people
      (connection_id, organization_id, external_id, name, email, phone, raw, updated_at)
    SELECT DISTINCT ON (p.external_id)
      ${input.to}::text, p.organization_id, p.external_id, p.name, p.email, p.phone, p.raw,
      ${input.now}::timestamptz
    FROM channels.people p
    WHERE p.organization_id = ${input.organizationId}
      AND p.connection_id IN (${sql.join(input.from)})
      AND p.connection_id <> ${input.to}
      AND (p.connection_id, p.external_id) IN (${input.source})
    ORDER BY p.external_id, p.updated_at DESC, p.connection_id
    ON CONFLICT (connection_id, external_id) DO UPDATE SET
      name = ${field("name")},
      email = ${field("email")},
      phone = ${field("phone")},
      raw = CASE WHEN people.raw IS NULL AND excluded.raw IS NULL THEN NULL
        ELSE ${input.prefer === "stored" ? sql`${copied} || ${stored}` : sql`${stored} || ${copied}`} END
  `.execute(db);
}

/** Only a label rule shares one of the two copies. */
const byRule = sql`'rule' IN (coalesce(conversations.visibility_source, ''),
  coalesce(excluded.visibility_source, ''))`;

interface Move {
  id: string;
  from: string;
  /** `to` already holds a copy: fold into it instead of carrying over. */
  merge: boolean;
}

const WITHHELD = sql`'{"withheld": true}'::jsonb`;

/** The moving copy's dispatcher position is past the staying copy's. */
const laterCursor = sql`(conversations.dispatched_through_ts IS NULL
  OR (excluded.dispatched_through_ts, excluded.dispatched_through_id)
    > (conversations.dispatched_through_ts, conversations.dispatched_through_id))`;

/**
 * Move conversations to connection `to`, at most one source copy per
 * conversation id, in a fixed number of statements whatever the number of
 * conversations or messages. Every copy involved is already locked.
 *
 * Carried over as they are: the conversation, its messages, its labels and
 * the people who wrote its messages. When `to` already holds a copy:
 *
 * - visibility: `external` only if both copies are, and neither only by a
 *   label rule. Whoever reads through a share key must not gain messages
 *   because two copies became one. A person's `internal` on either stays
 *   theirs. The caller then applies the rules of `to` (`applyLabelRules`);
 * - participants: the staying copy's, or the other's when it has none;
 * - labels: the ones a person set on either copy, and the ingestion labels
 *   of the copy that stays (the other's may be stale; the source sends them
 *   again);
 * - messages: one per id, the row of the copy that stays, deleted or
 *   withheld if either copy had it so, addressed if either copy's sender
 *   said so, its mentions the claimer's (filled from the other where empty)
 *   and none once withheld;
 * - dispatcher: on if either copy had it on, dispatched through the later of
 *   the two positions;
 * - other fields: the copy that stays, filled from the other where empty.
 */
async function moveConversations(
  trx: Transaction<Database>,
  organizationId: string,
  to: string,
  moves: Move[],
  now: Date,
): Promise<void> {
  if (moves.length === 0) return;
  const values = (rows: Move[]) =>
    sql`(VALUES ${sql.join(rows.map((m) => sql`(${m.from}, ${m.id})`))}) AS mv(from_id, id)`;
  const all = values(moves);
  const merges = moves.filter((m) => m.merge);

  // Before the messages change connection: their authors, for `to`.
  await copyPeople(trx, {
    organizationId,
    from: [...new Set(moves.map((m) => m.from))],
    to,
    source: sql`
      SELECT DISTINCT m.connection_id, m.author_id
      FROM channels.messages m
      JOIN ${all} ON m.connection_id = mv.from_id AND m.conversation_id = mv.id
      WHERE m.author_id IS NOT NULL`,
    prefer: "stored",
    now,
  });

  // Listed column by column: a new column of `conversations` that should
  // follow a move has to be added here. `not_receiving_since` doesn't: it is
  // about the account the conversation leaves.
  await sql`
    INSERT INTO channels.conversations
      (connection_id, organization_id, external_id, kind, title, parent_id, space,
       started_at, last_message_at, deleted_at, raw, updated_at, visibility, visibility_source,
       moved_at, moved_from, dispatcher_enabled, dispatched_through_ts,
       dispatched_through_id)
    SELECT ${to}::text, a.organization_id, a.external_id, a.kind, a.title, a.parent_id, a.space,
      a.started_at, a.last_message_at, a.deleted_at, a.raw, ${now}::timestamptz, a.visibility, a.visibility_source,
      ${now}::timestamptz, a.connection_id, a.dispatcher_enabled, a.dispatched_through_ts,
      a.dispatched_through_id
    FROM channels.conversations a
    JOIN ${all} ON a.connection_id = mv.from_id AND a.external_id = mv.id
    WHERE a.organization_id = ${organizationId}
    ON CONFLICT (connection_id, external_id) DO UPDATE SET
      kind = CASE WHEN conversations.kind = 'unknown' THEN excluded.kind ELSE conversations.kind END,
      title = coalesce(conversations.title, excluded.title),
      parent_id = coalesce(conversations.parent_id, excluded.parent_id),
      space = coalesce(conversations.space, excluded.space),
      started_at = least(conversations.started_at, excluded.started_at),
      last_message_at = greatest(conversations.last_message_at, excluded.last_message_at),
      raw = coalesce(conversations.raw, excluded.raw),
      visibility = CASE WHEN conversations.visibility = 'external'
        AND excluded.visibility = 'external' AND NOT ${byRule}
        THEN 'external' ELSE 'internal' END,
      visibility_source = CASE
        WHEN (conversations.visibility, conversations.visibility_source) = ('internal', 'manual')
          OR (excluded.visibility, excluded.visibility_source) = ('internal', 'manual') THEN 'manual'
        WHEN conversations.visibility = 'external' AND excluded.visibility = 'external'
          AND NOT ${byRule}
          THEN coalesce(conversations.visibility_source, excluded.visibility_source) END,
      updated_at = excluded.updated_at,
      moved_at = excluded.moved_at,
      moved_from = excluded.moved_from,
      dispatcher_enabled = conversations.dispatcher_enabled OR excluded.dispatcher_enabled,
      dispatched_through_ts = CASE WHEN ${laterCursor}
        THEN excluded.dispatched_through_ts ELSE conversations.dispatched_through_ts END,
      dispatched_through_id = CASE WHEN ${laterCursor}
        THEN excluded.dispatched_through_id ELSE conversations.dispatched_through_id END
  `.execute(trx);

  if (merges.length > 0) {
    const merged = values(merges);
    await sql`
      UPDATE channels.conversation_labels AS b
      SET source = 'manual', rule_state = NULL
      FROM channels.conversation_labels a
      JOIN ${merged} ON a.connection_id = mv.from_id AND a.conversation_id = mv.id
      WHERE b.connection_id = ${to}
        AND b.conversation_id = a.conversation_id
        AND b.label_value_id = a.label_value_id
        AND a.source = 'manual'
        AND b.source = 'ingest'
    `.execute(trx);
    await sql`
      DELETE FROM channels.conversation_labels a
      USING ${merged}
      WHERE a.connection_id = mv.from_id
        AND a.conversation_id = mv.id
        AND (a.source = 'ingest' OR EXISTS (
          SELECT 1 FROM channels.conversation_labels b
          WHERE b.connection_id = ${to}
            AND b.conversation_id = a.conversation_id
            AND b.label_value_id = a.label_value_id))
    `.execute(trx);

    await sql`
      DELETE FROM channels.conversation_participants a
      USING ${merged}
      WHERE a.connection_id = mv.from_id
        AND a.conversation_id = mv.id
        AND EXISTS (
          SELECT 1 FROM channels.conversation_participants b
          WHERE b.connection_id = ${to} AND b.conversation_id = a.conversation_id)
    `.execute(trx);

    const withheld = sql`coalesce(a.raw @> ${WITHHELD}, false)`;
    // The other copy's claim, when the staying copy has none or a weaker one:
    // whoever said their account was addressed stays so.
    const theirClaim = sql`(b.addressed IS NULL OR (a.addressed AND NOT b.addressed))`;
    const eitherWithheld = sql`(${withheld} OR coalesce(b.raw @> ${WITHHELD}, false))`;
    await sql`
      UPDATE channels.messages AS b
      SET deleted_at = coalesce(b.deleted_at, a.deleted_at),
        text = CASE WHEN ${withheld} THEN NULL ELSE b.text END,
        derived_text = CASE WHEN ${withheld} THEN NULL ELSE b.derived_text END,
        attachments = CASE WHEN ${withheld} THEN NULL ELSE b.attachments END,
        mentions = CASE WHEN ${eitherWithheld} THEN NULL
          WHEN ${theirClaim} THEN coalesce(a.mentions, b.mentions)
          ELSE coalesce(b.mentions, a.mentions) END,
        addressed = CASE WHEN ${theirClaim} THEN a.addressed ELSE b.addressed END,
        addressed_connection_id = CASE WHEN ${theirClaim}
          THEN a.addressed_connection_id ELSE b.addressed_connection_id END,
        raw = CASE WHEN ${withheld}
          THEN coalesce(b.raw, '{}'::jsonb) || ${WITHHELD} ELSE b.raw END,
        updated_at = ${now}::timestamptz
      FROM channels.messages a
      JOIN ${merged} ON a.connection_id = mv.from_id AND a.conversation_id = mv.id
      WHERE b.connection_id = ${to}
        AND b.conversation_id = a.conversation_id
        AND b.external_id = a.external_id
        AND ((a.deleted_at IS NOT NULL AND b.deleted_at IS NULL)
          OR (${withheld} AND NOT coalesce(b.raw @> ${WITHHELD}, false))
          OR (a.addressed IS NOT NULL AND ${theirClaim})
          OR (a.mentions IS NOT NULL AND b.mentions IS NULL AND NOT ${eitherWithheld}))
    `.execute(trx);
    await sql`
      DELETE FROM channels.messages a
      USING ${merged}, channels.messages b
      WHERE a.connection_id = mv.from_id
        AND a.conversation_id = mv.id
        AND b.connection_id = ${to}
        AND b.conversation_id = a.conversation_id
        AND b.external_id = a.external_id
    `.execute(trx);
  }

  await sql`
    UPDATE channels.conversation_labels AS l
    SET connection_id = ${to}
    FROM ${all}
    WHERE l.connection_id = mv.from_id AND l.conversation_id = mv.id
  `.execute(trx);
  await sql`
    UPDATE channels.conversation_participants AS p
    SET connection_id = ${to}
    FROM ${all}
    WHERE p.connection_id = mv.from_id AND p.conversation_id = mv.id
  `.execute(trx);
  // The costly one: a range of `messages_pk`, every row rewritten once.
  await sql`
    UPDATE channels.messages AS m
    SET connection_id = ${to}
    FROM ${all}
    WHERE m.connection_id = mv.from_id AND m.conversation_id = mv.id
  `.execute(trx);
  await sql`
    DELETE FROM channels.conversations a
    USING ${all}
    WHERE a.connection_id = mv.from_id AND a.external_id = mv.id
  `.execute(trx);
}

export interface SettledConversations {
  /** The connection a conversation's rows are written under. */
  homeOf(conversationId: string): string;
  /** Every connection holding a copy of it now (the sender's when none). */
  holdersOf(conversationId: string): string[];
}

/**
 * First step of an ingestion transaction: lock the copies of the
 * conversations the batch names, move the ones that changed connection, and
 * say where each one's rows go. `onMoving` is called before the first move
 * statement, so the caller can tell a move that ran out of time from any
 * other failure.
 */
export async function settleConversations(
  trx: Transaction<Database>,
  input: {
    organizationId: string;
    connectionId: string;
    /** Conversation ids the batch names, in any event. */
    referenced: string[];
    /** The ones it upserts, or upserts a message of. */
    claims: Set<string>;
    /** The kind the batch gives a conversation, when it gives one. */
    kinds: Map<string, string>;
    now: Date;
    moves: boolean;
    onMoving: () => void;
  },
): Promise<SettledConversations> {
  const { organizationId, connectionId, now } = input;
  const copies = await lockConversationCopies(
    trx,
    organizationId,
    connectionId,
    input.referenced,
  );
  const byId = new Map<string, ConversationCopy[]>();
  for (const copy of copies) {
    byId.set(copy.external_id, [...(byId.get(copy.external_id) ?? []), copy]);
  }
  const plans = new Map<string, ConversationPlan>();
  for (const [id, held] of byId) {
    plans.set(
      id,
      planConversation({
        connectionId,
        copies: held,
        claims: input.claims.has(id),
        kind: input.kinds.get(id),
        now,
        moves: input.moves,
      }),
    );
  }

  // One source copy per conversation per round: a statement can't fold two
  // rows into the same one.
  const rounds: Move[][] = [];
  for (const [id, plan] of plans) {
    const own = (byId.get(id) ?? []).some(
      (c) => c.connection_id === connectionId,
    );
    plan.absorb.forEach((from, i) => {
      const round = rounds[i] ?? [];
      rounds[i] = round;
      round.push({ id, from, merge: own || i > 0 });
    });
  }
  if (rounds.length > 0) {
    input.onMoving();
    await sql`SET LOCAL statement_timeout = ${sql.lit(MOVE_STATEMENT_TIMEOUT_MS)}`.execute(
      trx,
    );
    for (const round of rounds) {
      await moveConversations(trx, organizationId, connectionId, round, now);
    }
    const moved = rounds.flat();
    console.log("[channels] conversations moved", {
      organization_id: organizationId,
      to_connection_id: connectionId,
      count: moved.length,
      conversations: moved
        .slice(0, LOGGED)
        .map((m) => ({ id: m.id, from_connection_id: m.from })),
    });
  }

  const putOff = [...plans].flatMap(([id, plan]) =>
    plan.putOff ? [{ id, ...plan.putOff }] : [],
  );
  for (const reason of ["cooldown", "cost"] as const) {
    const held = putOff.filter((p) => p.reason === reason);
    if (held.length === 0) continue;
    console.warn("[channels] conversation move put off", {
      organization_id: organizationId,
      connection_id: connectionId,
      reason,
      count: held.length,
      conversations: held
        .slice(0, LOGGED)
        .map((p) => ({ id: p.id, held_by_connection_id: p.heldBy })),
    });
  }
  // A move that ran out of time isn't tried again on every batch.
  const costly = putOff.filter((p) => p.reason === "cost").map((p) => p.id);
  if (costly.length > 0) {
    await trx
      .updateTable("channels.conversations")
      .set({ moved_at: now })
      .where("organization_id", "=", organizationId)
      .where(
        sql<boolean>`(connection_id, external_id) IN (${sql.join(
          copies
            .filter((c) => costly.includes(c.external_id))
            .map((c) => sql`(${c.connection_id}, ${c.external_id})`),
        )})`,
      )
      .execute();
  }

  return {
    homeOf: (id) => plans.get(id)?.home ?? connectionId,
    holdersOf: (id) => plans.get(id)?.holders ?? [connectionId],
  };
}
