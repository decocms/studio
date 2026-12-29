import { type Kysely, sql, type Transaction } from "kysely";
import {
  isDomain,
  isEmail,
  isPersonEmail,
  normalizeDomain,
  normalizeEmail,
} from "../tools/channels/policy";
import type { ChannelLabelRuleKind, Database } from "./types";

/**
 * Channels: rules that label a connection's conversations by who takes part
 * in them, and share each one through that label (migration 337).
 *
 * What a rule grants is its own label and nothing else. A conversation only a
 * rule made external (`visibility_source = 'rule'`) is read through the labels
 * a rule gives it (`rule_state`), not through the others it carries, and goes
 * back to internal once no rule matches it. A person's word stands: a label
 * they set is never removed, and a visibility they set is never changed.
 */

/** How often a rule change is tried before a deadlock is the caller's. */
const CHANGE_ATTEMPTS = 3;

/** `email` as stored; null for what isn't a person's address. */
function participantEmail(email: string): string | null {
  const address = normalizeEmail(email);
  const domain = address.slice(address.indexOf("@") + 1);
  return isEmail(address) && isDomain(domain) && isPersonEmail(address)
    ? address
    : null;
}

/** A rule's value as stored; null when it isn't a value of its kind. */
export function labelRuleValue(
  kind: ChannelLabelRuleKind,
  value: string,
): string | null {
  if (kind === "email") return participantEmail(value);
  const domain = normalizeDomain(value);
  return isDomain(domain) ? domain : null;
}

/** Replace who takes part in these conversations, all stored. */
export async function replaceParticipants(
  trx: Transaction<Database>,
  connectionId: string,
  participants: Map<string, string[]>,
): Promise<void> {
  if (participants.size === 0) return;
  await trx
    .deleteFrom("channels.conversation_participants")
    .where("connection_id", "=", connectionId)
    .where("conversation_id", "in", [...participants.keys()])
    .execute();
  const rows = [...participants].flatMap(([conversationId, emails]) =>
    [...new Set(emails.map(participantEmail))].flatMap((email) =>
      email
        ? [
            {
              connection_id: connectionId,
              conversation_id: conversationId,
              email,
            },
          ]
        : [],
    ),
  );
  // Three values a row, under Postgres's 65535 per statement.
  for (let at = 0; at < rows.length; at += 10_000) {
    await trx
      .insertInto("channels.conversation_participants")
      .values(rows.slice(at, at + 10_000))
      .execute();
  }
}

/**
 * How many stored conversations of a connection a new rule would open to the
 * readers of its label: it matches them, they aren't already shared through
 * that label, and no person keeps them internal. The `CASE` keeps
 * each `IN` hashed: as a join, stale statistics turn it into a nested loop.
 */
export async function countToShare(
  trx: Transaction<Database>,
  organizationId: string,
  connectionId: string,
  rule: { kind: ChannelLabelRuleKind; value: string; labelValueId: string },
): Promise<number> {
  const { rows } = await sql<{ n: number }>`
    SELECT count(*)::int AS n FROM channels.conversations c
    WHERE c.organization_id = ${organizationId}
      AND c.connection_id = ${connectionId}
      AND c.deleted_at IS NULL
      AND CASE WHEN c.external_id IN (
        SELECT p.conversation_id FROM channels.conversation_participants p
        WHERE p.connection_id = ${connectionId}
          AND ${rule.value} = CASE ${rule.kind}::text
            WHEN 'email' THEN p.email ELSE split_part(p.email, '@', 2) END)
      THEN CASE c.visibility
        WHEN 'internal' THEN c.visibility_source IS NULL
        ELSE (c.external_id, c.visibility_source IS NOT DISTINCT FROM 'rule')
          NOT IN (
            SELECT l.conversation_id, only_rules
            FROM channels.conversation_labels l, (VALUES (true), (false)) v(only_rules)
            WHERE l.connection_id = ${connectionId}
              AND l.label_value_id = ${rule.labelValueId}
              AND (l.rule_state IS NOT NULL OR NOT only_rules)) END
      ELSE false END
  `.execute(trx);
  return rows[0]?.n ?? 0;
}

const lockKey = (connectionId: string) =>
  sql`hashtextextended(${`channel-label-rules:${connectionId}`}, 0)`;

/**
 * Bring these conversations of a connection (all of them when none is named)
 * in step with its rules. Every writer of a conversation's participants,
 * labels, visibility or connection calls it before it commits. The shared
 * lock keeps a rule change (`changeLabelRules`) from missing a conversation
 * being written, and the writer from using a rule just deleted.
 */
export async function applyLabelRules(
  trx: Transaction<Database>,
  organizationId: string,
  connectionId: string,
  conversationIds?: string[],
): Promise<void> {
  if (conversationIds?.length === 0) return;
  // On its own: the next statement must see what was committed meanwhile.
  await sql`SELECT pg_advisory_xact_lock_shared(${lockKey(connectionId)})`.execute(
    trx,
  );
  const among = (column: string) =>
    conversationIds
      ? sql`AND ${sql.ref(column)} = ANY(${conversationIds}::text[])`
      : sql``;
  // `IN`, not a join: hashed whatever the planner guesses `matches` holds.
  const matched = sql`(l.conversation_id, l.label_value_id) IN (
    SELECT conversation_id, label_value_id FROM matches)`;
  await sql`
    WITH matches AS (
      SELECT DISTINCT p.conversation_id, r.label_value_id
      FROM channels.label_rules r
      JOIN channels.conversation_participants p
        ON p.connection_id = r.connection_id
        AND r.value = CASE r.kind
          WHEN 'email' THEN p.email ELSE split_part(p.email, '@', 2) END
      WHERE r.organization_id = ${organizationId}
        AND r.connection_id = ${connectionId}
        ${among("p.conversation_id")}
    ), unmade AS (
      DELETE FROM channels.conversation_labels l
      WHERE l.organization_id = ${organizationId}
        AND l.connection_id = ${connectionId}
        ${among("l.conversation_id")}
        AND l.rule_state = 'made' AND NOT ${matched}
    ), unmatched AS (
      UPDATE channels.conversation_labels l SET rule_state = NULL
      WHERE l.organization_id = ${organizationId}
        AND l.connection_id = ${connectionId}
        ${among("l.conversation_id")}
        AND l.rule_state = 'matched' AND NOT ${matched}
    ), given AS (
      INSERT INTO channels.conversation_labels
        (connection_id, conversation_id, label_value_id, organization_id, source, rule_state)
      SELECT ${connectionId}, m.conversation_id, m.label_value_id,
        ${organizationId}, 'ingest', 'made'
      FROM matches m
      ON CONFLICT (connection_id, conversation_id, label_value_id)
        DO UPDATE SET rule_state = 'matched'
        WHERE conversation_labels.rule_state IS NULL
    )
    UPDATE channels.conversations c
    SET visibility = CASE WHEN c.visibility_source = 'rule'
        THEN 'internal' ELSE 'external' END,
      visibility_source = CASE WHEN c.visibility_source IS NULL THEN 'rule' END
    WHERE c.organization_id = ${organizationId}
      AND c.connection_id = ${connectionId}
      ${among("c.external_id")}
      AND CASE WHEN c.external_id IN (SELECT conversation_id FROM matches)
        THEN c.visibility = 'internal' AND c.visibility_source IS NULL
        ELSE c.visibility_source = 'rule' END
  `.execute(trx);
}

/**
 * Change what the rules of these connections say and bring every stored
 * conversation in step, in one transaction: a deleted rule's access never
 * outlives it. Conversations are locked before the rules, the order every
 * other writer takes them in; one stored in between can still deadlock, and
 * the change starts over.
 */
export async function changeLabelRules<T>(
  db: Kysely<Database>,
  organizationId: string,
  connectionIds: string[],
  change: (trx: Transaction<Database>) => Promise<T>,
): Promise<T> {
  const ids = [...connectionIds].sort();
  for (let attempt = 1; ; attempt++) {
    try {
      return await db.transaction().execute(async (trx) => {
        for (const id of ids) {
          await sql`
            SELECT count(*) FROM (
              SELECT 1 FROM channels.conversations c
              WHERE c.organization_id = ${organizationId}
                AND c.connection_id = ${id}
                AND (c.visibility_source = 'rule' OR EXISTS (
                  SELECT 1 FROM channels.conversation_participants p
                  WHERE p.connection_id = c.connection_id
                    AND p.conversation_id = c.external_id))
              ORDER BY c.external_id
              FOR UPDATE OF c
            ) locked
          `.execute(trx);
        }
        for (const id of ids) {
          await sql`SELECT pg_advisory_xact_lock(${lockKey(id)})`.execute(trx);
        }
        const result = await change(trx);
        for (const id of ids) await applyLabelRules(trx, organizationId, id);
        return result;
      });
    } catch (err) {
      if (attempt >= CHANGE_ATTEMPTS || !isDeadlock(err)) throw err;
    }
  }
}

export const hasCode = (err: unknown, code: string) =>
  typeof err === "object" &&
  err !== null &&
  (err as { code?: unknown }).code === code;

export const isDeadlock = (err: unknown) => hasCode(err, "40P01");
