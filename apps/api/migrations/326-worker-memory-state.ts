import type { Kysely } from "kysely";

/**
 * The worker memory sweep's last verdict per site, as `order_monitor_state`
 * is the order monitor's: what lets it alert on the first hour it judges even
 * when the overflows were already on, alert once per incident however long it
 * lasts, and escalate the incident's alert from warning to critical in place.
 */
export async function up(db: Kysely<unknown>): Promise<void> {
  await db.schema
    .createTable("worker_memory_state")
    .addColumn("organization_id", "text", (col) =>
      col.notNull().references("organization.id").onDelete("cascade"),
    )
    // The Deco Analytics site id, the alert's `subject_id`.
    .addColumn("site_id", "text", (col) => col.notNull())
    // ok | warning | critical
    .addColumn("status", "text", (col) => col.notNull())
    // The judged hour this status started on.
    .addColumn("since", "timestamptz", (col) => col.notNull())
    // The judged hour this row was last written for.
    .addColumn("hour", "timestamptz", (col) => col.notNull())
    // The status that write replaced, so a tick re-run after its write
    // committed still sees its transition.
    .addColumn("prev_status", "text")
    // The incident's alert. Cleared when the incident ends.
    .addColumn("alert_id", "text", (col) =>
      col.references("alerts.id").onDelete("set null"),
    )
    .addPrimaryKeyConstraint("worker_memory_state_pkey", [
      "organization_id",
      "site_id",
    ])
    .execute();
}

export async function down(db: Kysely<unknown>): Promise<void> {
  await db.schema.dropTable("worker_memory_state").ifExists().execute();
}
