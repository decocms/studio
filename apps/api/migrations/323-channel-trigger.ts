/**
 * `channel_trigger`: a starter on an event of one channel connection
 * (`connection_id`, `event_type`, `params`), which its provider declares.
 * A new message is the event `message` (a Jira comment too), which carries
 * a conversation: a trigger on it runs as one with `params.conversation` on.
 *
 * Each `channel_message` trigger is copied to `channel_trigger` rows on the
 * same automation, one per connection its `params.connection_ids` names,
 * with `event_type = 'message'`, the same params without `connection_ids`
 * and with `conversation: true` (so it runs as before: segments, debounce,
 * one chat per segment), and the same `created_at` (when it starts taking
 * messages) and `last_run_at`. A copy's id is derived from the old row's id and the
 * connection, so a second run adds nothing. A row that names no connection
 * (every connection of the org) or whose params don't parse is left as it
 * is and starts nothing from this release on.
 *
 * The old rows stay: the previous release still runs during the rolling
 * deploy and reads them. This release reads only `channel_trigger` rows, so
 * the two never both take a message here. A later migration deletes the
 * `channel_message` rows (and `referencedTriggerConfig`'s branch for them,
 * and `removeLegacyMessageTriggers`); it should first copy, the same way
 * (conversation on), a row the previous release added during the deploy,
 * unless the org already has a conversation trigger on that connection
 * (a DM automation a new pod made beside it). Removing a copy removes its
 * old row, so a copy missing now was never made.
 *
 * The allowed types are read back from the constraint, as in migration 290.
 * A wider CHECK: the previous release still runs.
 */
import { createHash } from "node:crypto";
import { type Kysely, sql } from "kysely";

const TYPE = "channel_trigger";
const LEGACY_TYPE = "channel_message";
const MESSAGE_EVENT = "message";

async function triggerTypes(db: Kysely<unknown>): Promise<Set<string>> {
  const { rows } = await sql<{ def: string }>`
    SELECT pg_get_constraintdef(oid) AS def FROM pg_constraint
     WHERE conname = 'chk_trigger_type'
       AND conrelid = 'automation_triggers'::regclass
  `.execute(db);
  return new Set(
    [...(rows[0]?.def ?? "").matchAll(/'([a-z_]+)'/g)].map((m) => m[1]!),
  );
}

async function setTriggerTypes(
  db: Kysely<unknown>,
  types: Set<string>,
): Promise<void> {
  const list = sql.join([...types].map((type) => sql.lit(type)));
  await sql`
    ALTER TABLE automation_triggers DROP CONSTRAINT chk_trigger_type,
      ADD CONSTRAINT chk_trigger_type CHECK (type IN (${list}))
  `.execute(db);
}

/** A copy's id: a UUID, as trigger ids are, from the old row and the
 *  connection. */
export function copiedTriggerId(
  legacyId: string,
  connectionId: string,
): string {
  const h = createHash("sha256")
    .update(`channel_trigger:${legacyId}:${connectionId}`)
    .digest("hex");
  // Version 4 and variant bits, so it reads as any other trigger id.
  const variant = ((parseInt(h[16]!, 16) & 0x3) | 0x8).toString(16);
  return `${h.slice(0, 8)}-${h.slice(8, 12)}-4${h.slice(13, 16)}-${variant}${h.slice(17, 20)}-${h.slice(20, 32)}`;
}

/** The connections an old row names and its copies' params: the rest of
 *  its params, conversation on. Null when its params don't parse or name no
 *  connection. */
export function legacyCopies(
  params: string | null,
): { connectionIds: string[]; params: string } | null {
  let parsed: unknown;
  try {
    parsed = JSON.parse(params ?? "{}");
  } catch {
    return null;
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    return null;
  }
  const { connection_ids: ids, ...rest } = parsed as Record<string, unknown>;
  if (!Array.isArray(ids)) return null;
  const connectionIds = [
    ...new Set(
      ids.filter((id): id is string => typeof id === "string" && id !== ""),
    ),
  ];
  if (connectionIds.length === 0) return null;
  return {
    connectionIds,
    params: JSON.stringify({ ...rest, conversation: true }),
  };
}

export async function up(db: Kysely<unknown>): Promise<void> {
  const types = await triggerTypes(db);
  if (!types.has(TYPE)) {
    types.add(TYPE);
    await setTriggerTypes(db, types);
  }

  const { rows } = await sql<{ id: string; params: string | null }>`
    SELECT id, params FROM automation_triggers WHERE type = ${LEGACY_TYPE}
  `.execute(db);
  for (const row of rows) {
    const copies = legacyCopies(row.params);
    if (!copies) {
      console.warn(
        `[migration 323] channel_message trigger ${row.id} names no connection, or its params don't parse: not copied`,
      );
      continue;
    }
    for (const connectionId of copies.connectionIds) {
      await sql`
        INSERT INTO automation_triggers (id, automation_id, type,
          connection_id, event_type, params, last_run_at, created_at)
        SELECT ${copiedTriggerId(row.id, connectionId)}, automation_id,
          ${TYPE}, ${connectionId}, ${MESSAGE_EVENT}, ${copies.params},
          last_run_at, created_at
        FROM automation_triggers WHERE id = ${row.id}
        ON CONFLICT (id) DO NOTHING
      `.execute(db);
    }
  }
}

export async function down(db: Kysely<unknown>): Promise<void> {
  await sql`DELETE FROM automation_triggers WHERE type = ${TYPE}`.execute(db);
  const types = await triggerTypes(db);
  types.delete(TYPE);
  await setTriggerTypes(db, types);
}
