/**
 * Retires the rows the two trigger compat layers kept, once nothing reads
 * them, and gives the old Jira integration's board to its connection.
 *
 * 1. Board selection. The `issue_transitioned` path now reads the boards of
 *    the integration's channel connection (its `board:<id>` conversations
 *    not deleted) instead of `org_jira_integrations.board_id` and
 *    `enabled`. An enabled integration with a board gets that board's
 *    conversation on its connection, restored when it was deleted, so its
 *    triggers keep firing. A disabled one fired nothing and is left as it
 *    is.
 *
 * 2. `channel_message` rows (migration 323 copied each to `channel_trigger`
 *    rows and kept it for the rolling deploy). A row the copy missed (one
 *    the previous release added during the deploy) is copied the same way,
 *    unless the org already has a conversation trigger on that connection
 *    (a DM automation a new pod made beside it). Then what still names an
 *    old row by id is pointed at its copy on the same connection: a
 *    segment (`channel_segments.trigger_id`), a run's thread
 *    (`threads.trigger_id`; the old row's first connection) and its fire
 *    claims (`automation_trigger_fires`). Both references are ON DELETE SET
 *    NULL, so this comes before the delete. Then the old rows go.
 *
 * 3. `jira_transition` rows migration 324 left (an org whose integration
 *    has no channel connection, or a row with no status) started nothing
 *    since; they go, with `chk_jira_transition_trigger`.
 *
 * `chk_trigger_type` keeps both types, and `org_jira_integrations` its
 * `board_id`, `board_name`, `enabled`, `webhook_secret` and
 * `webhook_signed_at`: the previous release still writes them, and a
 * rollback runs it on this schema. A later migration drops them.
 *
 * Running it again changes nothing.
 */
import { type Kysely, sql } from "kysely";
import { copiedTriggerId, legacyCopies } from "./323-channel-trigger";

const TYPE = "channel_trigger";
const LEGACY_TYPE = "channel_message";

/** The event a copy is made on: Jira's comment event (324 moved 323's
 *  Jira copies to it), the message event on any other source. */
async function conversationalEventOf(
  db: Kysely<unknown>,
  connectionId: string,
): Promise<string | null> {
  const { rows } = await sql<{ source: string }>`
    SELECT source FROM channels.connections WHERE id = ${connectionId}
  `.execute(db);
  const source = rows[0]?.source;
  if (!source) return null;
  return source === "jira" ? "comment_created" : "message";
}

/** Whether the org has a conversation trigger on the connection. */
async function hasConversationTrigger(
  db: Kysely<unknown>,
  organizationId: string,
  connectionId: string,
): Promise<boolean> {
  const { rows } = await sql<{ params: string | null }>`
    SELECT t.params FROM automation_triggers t
      JOIN automations a ON a.id = t.automation_id
     WHERE a.organization_id = ${organizationId}
       AND t.type = ${TYPE} AND t.connection_id = ${connectionId}
  `.execute(db);
  return rows.some((row) => {
    try {
      return JSON.parse(row.params ?? "{}")?.conversation === true;
    } catch {
      return false;
    }
  });
}

interface MissedCopy {
  legacyId: string;
  copyId: string;
  connectionId: string;
  eventType: string;
  params: string;
}

/** The copies 323 would have made of a row it missed. Decided before any is
 *  made, so one made here doesn't count as the org's conversation trigger. */
async function missedCopies(
  db: Kysely<unknown>,
  row: { id: string; organization_id: string; params: string | null },
): Promise<MissedCopy[]> {
  const copies = legacyCopies(row.params);
  if (!copies) return [];
  const missed: MissedCopy[] = [];
  for (const connectionId of copies.connectionIds) {
    const copyId = copiedTriggerId(row.id, connectionId);
    const { rows: existing } = await sql<{ id: string }>`
      SELECT id FROM automation_triggers WHERE id = ${copyId}
    `.execute(db);
    if (existing.length > 0) continue;
    if (await hasConversationTrigger(db, row.organization_id, connectionId)) {
      continue;
    }
    const eventType = await conversationalEventOf(db, connectionId);
    if (!eventType) continue;
    missed.push({
      legacyId: row.id,
      copyId,
      connectionId,
      eventType,
      params: copies.params,
    });
  }
  return missed;
}

async function repoint(
  db: Kysely<unknown>,
  row: { id: string; params: string | null },
): Promise<void> {
  const copies = legacyCopies(row.params);
  if (!copies) return;
  for (const connectionId of copies.connectionIds) {
    const copyId = copiedTriggerId(row.id, connectionId);
    await sql`
      UPDATE channel_segments SET trigger_id = ${copyId}
       WHERE trigger_id = ${row.id} AND connection_id = ${connectionId}
         AND EXISTS (SELECT 1 FROM automation_triggers WHERE id = ${copyId})
    `.execute(db);
    await sql`
      INSERT INTO automation_trigger_fires (trigger_id, event_key, created_at)
      SELECT ${copyId}, f.event_key, f.created_at
        FROM automation_trigger_fires f
       WHERE f.trigger_id = ${row.id}
         AND EXISTS (SELECT 1 FROM automation_triggers WHERE id = ${copyId})
      ON CONFLICT (trigger_id, event_key) DO NOTHING
    `.execute(db);
  }
  const [first] = copies.connectionIds;
  if (first) {
    const copyId = copiedTriggerId(row.id, first);
    await sql`
      UPDATE threads SET trigger_id = ${copyId}
       WHERE trigger_id = ${row.id}
         AND EXISTS (SELECT 1 FROM automation_triggers WHERE id = ${copyId})
    `.execute(db);
  }
}

export async function up(db: Kysely<unknown>): Promise<void> {
  // 1. The enabled integration's board, as its connection's selection.
  await sql`
    INSERT INTO channels.conversations
      (connection_id, organization_id, external_id, title)
    SELECT j.connection_id, j.organization_id, 'board:' || j.board_id,
           j.board_name
      FROM org_jira_integrations j
     WHERE j.enabled AND j.connection_id IS NOT NULL
       AND j.board_id ~ '^[0-9]+$'
    ON CONFLICT (connection_id, external_id)
      DO UPDATE SET deleted_at = NULL, updated_at = now()
      WHERE channels.conversations.deleted_at IS NOT NULL
  `.execute(db);

  // 2. The `channel_message` rows.
  const { rows } = await sql<{
    id: string;
    organization_id: string;
    params: string | null;
  }>`
    SELECT t.id, a.organization_id, t.params
      FROM automation_triggers t
      JOIN automations a ON a.id = t.automation_id
     WHERE t.type = ${LEGACY_TYPE}
  `.execute(db);
  const missed: MissedCopy[] = [];
  for (const row of rows) missed.push(...(await missedCopies(db, row)));
  for (const copy of missed) {
    await sql`
      INSERT INTO automation_triggers (id, automation_id, type,
        connection_id, event_type, params, last_run_at, created_at)
      SELECT ${copy.copyId}, automation_id, ${TYPE}, ${copy.connectionId},
        ${copy.eventType}, ${copy.params}, last_run_at, created_at
      FROM automation_triggers WHERE id = ${copy.legacyId}
      ON CONFLICT (id) DO NOTHING
    `.execute(db);
  }
  for (const row of rows) await repoint(db, row);
  await sql`
    DELETE FROM automation_triggers WHERE type = ${LEGACY_TYPE}
  `.execute(db);

  // 3. The `jira_transition` rows 324 left.
  await sql`
    DELETE FROM automation_triggers WHERE type = 'jira_transition'
  `.execute(db);
  await sql`
    ALTER TABLE automation_triggers
      DROP CONSTRAINT IF EXISTS chk_jira_transition_trigger
  `.execute(db);
}

export async function down(_db: Kysely<unknown>): Promise<void> {
  // No-op: the previous release runs on what this leaves. It reads the 323
  // copies, not the `channel_message` rows, and the `jira_transition` rows
  // deleted are the ones 324 could not convert.
}
