import { createHash } from "node:crypto";
import { domainToASCII } from "node:url";
import { type Kysely, type RawBuilder, sql, type Transaction } from "kysely";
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
 *
 * Who takes part is what the source says, and nothing here verifies it. So a
 * rule acts only where a person decided to believe it, per connection
 * (`participants_trusted_at`), and only on conversations that began there: a
 * batch can pull a conversation over from another connection of the
 * organization, and must not open its history that way (`moved_from`).
 */

/** How often a rule change is tried before a deadlock is the caller's. */
const CHANGE_ATTEMPTS = 3;

/** The longest one statement of a rule change may hold up a connection's ingestion. */
const CHANGE_STATEMENT_TIMEOUT_MS = 30_000;

/** Mail providers anyone can have an address at: their domain says nothing of who it is. */
const SHARED_MAIL = new Set(
  `gmail.com googlemail.com outlook.com outlook.com.br hotmail.com hotmail.com.br
  live.com msn.com yahoo.com yahoo.com.br ymail.com rocketmail.com icloud.com
  me.com mac.com aol.com proton.me protonmail.com pm.me gmx.com gmx.net gmx.de
  web.de mail.com zohomail.com fastmail.com tutanota.com yandex.com yandex.ru
  mail.ru qq.com 163.com 126.com uol.com.br bol.com.br terra.com.br ig.com.br
  globomail.com r7.com`.split(/\s+/),
);

export const isSharedMailDomain = (domain: string) => SHARED_MAIL.has(domain);

/** An accented domain in the form mail is sent to (`xn--…`); any other as it is. */
const asciiDomain = (domain: string) =>
  /[^!-~]/.test(domain) ? domainToASCII(domain) : domain;

/** `email` as stored; null for what isn't a person's address. */
function participantEmail(email: string): string | null {
  const typed = normalizeEmail(email);
  if (!isEmail(typed)) return null;
  const [local, host = ""] = typed.split("@");
  const domain = asciiDomain(host);
  const address = `${local}@${domain}`;
  return isDomain(domain) && isPersonEmail(address) ? address : null;
}

/** A rule's value as stored; null when it isn't a value of its kind. */
export function labelRuleValue(
  kind: ChannelLabelRuleKind,
  value: string,
): string | null {
  if (kind === "email") return participantEmail(value);
  const domain = asciiDomain(normalizeDomain(value));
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

/** A conversation a rule opened to the readers of one label. */
interface Opened {
  conversation_id: string;
  label_value_id: string;
}

/** What a change would open: thrown to undo it until a person agrees. */
export class UnconfirmedSharing extends Error {
  constructor(readonly opened: Opened[]) {
    super("Sharing not confirmed");
  }
}

/** Names exactly this set of conversations and labels, in any order. */
export const sharingDigest = (opened: Opened[]) =>
  createHash("sha256")
    .update(
      JSON.stringify(
        [
          ...new Set(
            opened.map((o) =>
              JSON.stringify([o.conversation_id, o.label_value_id]),
            ),
          ),
        ].sort(),
      ),
    )
    .digest("hex");

const lockKey = (connectionId: string) =>
  sql`hashtextextended(${`channel-label-rules:${connectionId}`}, 0)`;

/**
 * Bring these conversations of a connection (all of them when none is named)
 * in step with its rules. Every writer of a conversation's participants,
 * labels, visibility or connection calls it before it commits. The shared
 * lock keeps a rule change (`changeLabelRules`) from missing a conversation
 * being written, and the writer from using a rule just deleted.
 *
 * Returns what it opened that a label's readers couldn't read before, after
 * recording it in `label_rule_shares` under each rule that asked for it.
 */
export async function applyLabelRules(
  trx: Transaction<Database>,
  organizationId: string,
  connectionId: string,
  conversationIds?: string[],
): Promise<Opened[]> {
  if (conversationIds?.length === 0) return [];
  // On its own: the next statement must see what was committed meanwhile.
  await sql`SELECT pg_advisory_xact_lock_shared(${lockKey(connectionId)})`.execute(
    trx,
  );
  const among = (column: string) =>
    conversationIds
      ? sql`AND ${sql.ref(column)} = ANY(${conversationIds}::text[])`
      : sql``;
  // `IN`, not joins, here and below: hashed whatever the planner guesses.
  const matched = sql`(l.conversation_id, l.label_value_id) IN (
    SELECT conversation_id, label_value_id FROM matches)`;
  const ruled = sql`
    SELECT DISTINCT p.conversation_id, r.label_value_id, r.id, r.value
    FROM channels.label_rules r
    JOIN channels.connections k
      ON k.id = r.connection_id AND k.participants_trusted_at IS NOT NULL
    JOIN channels.conversation_participants p
      ON p.connection_id = r.connection_id
      AND r.value = CASE r.kind
        WHEN 'email' THEN p.email ELSE split_part(p.email, '@', 2) END
    WHERE r.organization_id = ${organizationId}
      AND r.connection_id = ${connectionId}
      ${among("p.conversation_id")}
      AND p.conversation_id NOT IN (
        SELECT external_id FROM channels.conversations
        WHERE connection_id = ${connectionId} AND moved_from IS NOT NULL
          ${among("external_id")})`;
  const conversations = (where: RawBuilder<unknown>) => sql`(
    SELECT external_id FROM channels.conversations
    WHERE connection_id = ${connectionId} ${among("external_id")} AND ${where})`;
  const labels = (where: RawBuilder<unknown>) => sql`(
    SELECT conversation_id, label_value_id FROM channels.conversation_labels
    WHERE connection_id = ${connectionId} ${among("conversation_id")} AND ${where})`;
  const { rows: opened } = await sql<Opened>`
    INSERT INTO channels.label_rule_shares
      (organization_id, connection_id, conversation_id, rule_id, rule_value, label_value_id, label)
    SELECT ${organizationId}, ${connectionId}, m.conversation_id, m.id, m.value,
      m.label_value_id, k.key || ': ' || v.value
    FROM (${ruled}) m
    JOIN channels.label_values v ON v.id = m.label_value_id
    JOIN channels.label_keys k ON k.id = v.key_id
    WHERE CASE
      WHEN m.conversation_id IN ${conversations(sql`visibility = 'external'`)}
      THEN NOT CASE
        WHEN m.conversation_id IN ${conversations(sql`visibility_source = 'rule'`)}
        THEN (m.conversation_id, m.label_value_id) IN ${labels(sql`rule_state IS NOT NULL`)}
        ELSE (m.conversation_id, m.label_value_id) IN ${labels(sql`true`)} END
      ELSE m.conversation_id IN ${conversations(sql`visibility_source IS NULL`)} END
    RETURNING conversation_id, label_value_id
  `.execute(trx);
  await sql`
    WITH matches AS (
      SELECT DISTINCT conversation_id, label_value_id FROM (${ruled}) m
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
  return opened;
}

/**
 * Change what the rules of these connections say and bring every stored
 * conversation in step, in one transaction: a deleted rule's access never
 * outlives it. Conversations are locked before the rules, the order every
 * other writer takes them in; one stored in between can still deadlock, and
 * the change starts over.
 *
 * A change that opens stored conversations is undone with
 * `UnconfirmedSharing` unless `confirmed` is the digest of exactly those.
 */
export async function changeLabelRules<T>(
  db: Kysely<Database>,
  organizationId: string,
  connectionIds: string[],
  change: (trx: Transaction<Database>) => Promise<T>,
  confirmed?: string,
): Promise<T> {
  const ids = [...connectionIds].sort();
  for (let attempt = 1; ; attempt++) {
    try {
      return await db.transaction().execute(async (trx) => {
        await sql`SET LOCAL statement_timeout = ${sql.lit(CHANGE_STATEMENT_TIMEOUT_MS)}`.execute(
          trx,
        );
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
        const opened: Opened[] = [];
        for (const id of ids) {
          opened.push(...(await applyLabelRules(trx, organizationId, id)));
        }
        if (opened.length > 0 && sharingDigest(opened) !== confirmed) {
          throw new UnconfirmedSharing(opened);
        }
        return result;
      });
    } catch (err) {
      if (isQueryCanceled(err)) {
        throw new Error(
          "This channel is too busy or too large to change its rules right now. Nothing changed; try again in a moment.",
        );
      }
      if (attempt >= CHANGE_ATTEMPTS || !isDeadlock(err)) throw err;
    }
  }
}

export const hasCode = (err: unknown, code: string) =>
  typeof err === "object" &&
  err !== null &&
  (err as { code?: unknown }).code === code;

/** A statement past its timeout. */
export const isQueryCanceled = (err: unknown) => hasCode(err, "57014");

export const isDeadlock = (err: unknown) => hasCode(err, "40P01");
