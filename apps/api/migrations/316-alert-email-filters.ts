/**
 * Alert emails become selective: a subscriber may take only critical alerts
 * (`alertSeverity` in `@decocms/shared/alerts`).
 *
 * Defaulted, so the previous release's inserts still get every alert.
 */

import { type Kysely, sql } from "kysely";

export async function up(db: Kysely<unknown>): Promise<void> {
  await sql`
    ALTER TABLE alert_email_subscriptions
      ADD COLUMN IF NOT EXISTS only_critical boolean NOT NULL DEFAULT false
  `.execute(db);
}

export async function down(db: Kysely<unknown>): Promise<void> {
  await sql`
    ALTER TABLE alert_email_subscriptions
      DROP COLUMN IF EXISTS only_critical
  `.execute(db);
}
