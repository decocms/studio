/**
 * Jira's channel events get ids of their own, and `jira_transition` becomes
 * one of them.
 *
 * 1. A `channel_trigger` on `message` of a Jira connection moves to
 *    `comment_created`, the event Jira declares for a comment now (with
 *    `issue_created` and `issue_transitioned`). Its params stay as they are.
 *    Migration 323's copies of `channel_message` rows are among them, so
 *    this one runs after it, whether or not 323 copied anything.
 *
 * 2. Each `jira_transition` row becomes, in place (same id, automation,
 *    `last_run_at` and `created_at`), a `channel_trigger` on
 *    `issue_transitioned` of its org's Jira channel connection, with params
 *    `{to_status, from}`: `to_status` its `column_key` (a status name, as
 *    it held), `from` its `from_kind`/`from_statuses`, left out when any.
 *    The settle wait and the one run per issue stay those of the transition
 *    path (`jira/trigger.ts`). The connection is the one the org's Jira
 *    integration points at, else the org's one Jira channel connection. A
 *    row of an org with none (or several and no integration naming one), or
 *    with no status, is left as it is and logged: it starts nothing from
 *    this release on, and shows as before until someone removes it.
 *
 * In place rather than copied: what was recorded under a trigger's id (its
 * runs, its fire claims) stays its own, and no old row is left to list or
 * delete. The previous release, during the rolling deploy, sees a
 * `channel_trigger` on an event it doesn't know and starts nothing from
 * it; the 5-minute Jira sweep of this release (20 minutes back) fires the
 * moves it missed, and the per-move claim keeps both releases from firing
 * one twice. The CHECK on `type` keeps `jira_transition`, which the
 * previous release still writes and AUTOMATION_TRIGGER_ADD still takes as
 * input. Running it again changes nothing.
 */
import { type Kysely, sql } from "kysely";

const TYPE = "channel_trigger";
const ISSUE_TRANSITIONED = "issue_transitioned";

/** The params of a converted row; null when it names no status. */
export function transitionParamsOf(row: {
  column_key: string | null;
  from_kind: string | null;
  from_statuses: string[] | null;
}): string | null {
  const toStatus = row.column_key?.trim();
  if (!toStatus) return null;
  // As `normalizeFrom` has them: one of each regardless of case (its first
  // spelling), in a stable order.
  const seen = new Map<string, string>();
  for (const raw of row.from_statuses ?? []) {
    const name = raw.trim();
    if (name && !seen.has(name.toLowerCase())) {
      seen.set(name.toLowerCase(), name);
    }
  }
  const statuses = [...seen.entries()]
    .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
    .map(([, name]) => name);
  const from =
    row.from_kind === "earlier" || row.from_kind === "later"
      ? { kind: row.from_kind }
      : row.from_kind === "statuses" && statuses.length > 0
        ? { kind: "statuses", statuses }
        : null;
  return JSON.stringify({ to_status: toStatus, ...(from ? { from } : {}) });
}

export async function up(db: Kysely<unknown>): Promise<void> {
  await sql`
    UPDATE automation_triggers t SET event_type = 'comment_created'
      FROM channels.connections c
     WHERE t.type = ${TYPE} AND t.event_type = 'message'
       AND c.id = t.connection_id AND c.source = 'jira'
  `.execute(db);

  const { rows } = await sql<{
    id: string;
    organization_id: string;
    column_key: string | null;
    from_kind: string | null;
    from_statuses: string[] | null;
    integration_connection: string | null;
    connections: string[] | null;
  }>`
    SELECT t.id, a.organization_id, t.column_key, t.from_kind,
           t.from_statuses,
           (SELECT j.connection_id FROM org_jira_integrations j
             WHERE j.organization_id = a.organization_id
               AND j.connection_id IS NOT NULL
             ORDER BY j.created_at LIMIT 1) AS integration_connection,
           (SELECT array_agg(c.id ORDER BY c.id) FROM channels.connections c
             WHERE c.organization_id = a.organization_id
               AND c.source = 'jira') AS connections
      FROM automation_triggers t
      JOIN automations a ON a.id = t.automation_id
     WHERE t.type = 'jira_transition'
  `.execute(db);
  for (const row of rows) {
    const connectionId =
      row.integration_connection ??
      (row.connections?.length === 1 ? row.connections[0] : null);
    const params = transitionParamsOf(row);
    if (!connectionId || !params) {
      console.warn(
        `[migration 324] jira_transition trigger ${row.id} (org ${row.organization_id}) left as it is: ${
          params
            ? "the org has no single Jira channel connection"
            : "it names no status"
        }`,
      );
      continue;
    }
    await sql`
      UPDATE automation_triggers
         SET type = ${TYPE}, connection_id = ${connectionId},
             event_type = ${ISSUE_TRANSITIONED}, params = ${params},
             column_key = NULL, from_kind = NULL, from_statuses = '{}'
       WHERE id = ${row.id} AND type = 'jira_transition'
    `.execute(db);
  }
}

export async function down(_db: Kysely<unknown>): Promise<void> {
  // No-op: the previous release runs on what this leaves (it starts nothing
  // from the converted rows), and a converted row can't be told from one
  // added on `issue_transitioned` since.
}
