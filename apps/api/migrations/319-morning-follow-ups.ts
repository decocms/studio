/**
 * Provisioning now gives a founder's org its 9:00 morning message as a
 * recurring channel follow-up (`ensureMorningFollowUp`), which the WhatsApp
 * worker's own daily cron did until now; the founders already there get it
 * here: each org whose direct chat Dex still answers (its `channel_message`
 * automation on Dex's virtual connection, active), once.
 */

import { type Kysely, sql } from "kysely";
import type { Database } from "../src/storage/types";
import { ensureMorningFollowUp } from "../src/tools/channel-accounts/dm-channel";

const DEX_EMAIL = "dex@deco.bot";

export async function up(db: Kysely<unknown>): Promise<void> {
  const { rows: present } = await sql<{ present: boolean }>`
    SELECT to_regclass('public."user"') IS NOT NULL
      AND to_regclass('public.channel_follow_ups') IS NOT NULL AS present
  `.execute(db);
  if (!present[0]?.present) return;

  const { rows } = await sql<{
    organization_id: string;
    dex_id: string;
    account_id: string;
    connection_id: string;
  }>`
    SELECT DISTINCT ca.organization_id, d.id AS dex_id, ca.account_id,
      v.id AS connection_id
    FROM channel_accounts ca
    JOIN channels.connections v ON v.organization_id = ca.organization_id
      AND v.virtual_origin_id IS NOT NULL
    JOIN "user" d ON d.id = v.created_by
      AND lower(d.email) = ${DEX_EMAIL} AND d."emailVerified" IS TRUE
    JOIN automations a ON a.organization_id = ca.organization_id
      AND a.active IS TRUE AND a.created_by = d.id
    JOIN automation_triggers t ON t.automation_id = a.id
      AND t.type = 'channel_message'
      AND t.params::jsonb @> jsonb_build_object(
        'connection_ids', jsonb_build_array(v.id),
        'conversation_ids', jsonb_build_array(ca.account_id || '@s.whatsapp.net'))
    WHERE ca.channel = 'whatsapp'
  `.execute(db);
  for (const row of rows) {
    await ensureMorningFollowUp(db as Kysely<Database>, {
      organizationId: row.organization_id,
      dexId: row.dex_id,
      connectionId: row.connection_id,
      account: { channel: "whatsapp", accountId: row.account_id },
    });
  }
}

export async function down(): Promise<void> {}
