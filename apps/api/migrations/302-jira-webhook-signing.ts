/**
 * A Jira webhook can carry a secret, and then signs each delivery
 * (`X-Hub-Signature`). The integration keeps that secret, vault-encrypted
 * and generated when first asked for, and when it first received a validly
 * signed delivery: from then on unsigned ones are refused
 * (`api/routes/jira-webhook.ts`).
 *
 * Two nullable columns: the previous release never reads them.
 */

import { type Kysely, sql } from "kysely";

export async function up(db: Kysely<unknown>): Promise<void> {
  await sql`
    ALTER TABLE org_jira_integrations
      ADD COLUMN IF NOT EXISTS webhook_signing_secret text,
      ADD COLUMN IF NOT EXISTS webhook_signed_at timestamptz
  `.execute(db);
}

export async function down(db: Kysely<unknown>): Promise<void> {
  await sql`
    ALTER TABLE org_jira_integrations
      DROP COLUMN IF EXISTS webhook_signed_at,
      DROP COLUMN IF EXISTS webhook_signing_secret
  `.execute(db);
}
