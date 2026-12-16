/**
 * Provisioning now gives an account's org the automation that answers its
 * direct chat with the deployment's number (`ensureDmAutomation`);
 * the orgs that already have the chat as a channel get it here. One is
 * recognized by everything `shareDmChannel` wrote: a virtual connection
 * added by Dex over a WhatsApp connection whose chat with the account's
 * phone carries that phone's `channel-account` label, in the org the
 * account is mapped to, whose user is still a member there.
 *
 * The previous release doesn't read the new trigger's `thread_id`; with the
 * trigger starting at `DM_CUTOVER_AT`, it never offers it a message either.
 */

import { type Kysely, sql } from "kysely";
import type { Database } from "../src/storage/types";
import { ensureDmAutomation } from "../src/tools/channel-accounts/dm-channel";

const DEX_EMAIL = "dex@deco.bot";

export async function up(db: Kysely<unknown>): Promise<void> {
  const { rows: present } = await sql<{ present: boolean }>`
    SELECT to_regclass('public.member') IS NOT NULL
      AND to_regclass('public."user"') IS NOT NULL AS present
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
    JOIN channels.connections o ON o.id = v.virtual_origin_id
      AND o.source = 'whatsapp'
    JOIN channels.conversation_labels l ON l.connection_id = o.id
      AND l.conversation_id = ca.account_id || '@s.whatsapp.net'
    JOIN channels.label_values lv ON lv.id = l.label_value_id
      AND lv.value = 'whatsapp:' || ca.account_id
    JOIN channels.label_keys k ON k.id = lv.key_id AND k.key = 'channel-account'
    JOIN member m ON m."organizationId" = ca.organization_id
      AND m."userId" = ca.user_id
    WHERE ca.channel = 'whatsapp'
  `.execute(db);
  for (const row of rows) {
    await ensureDmAutomation(db as Kysely<Database>, {
      organizationId: row.organization_id,
      dexId: row.dex_id,
      connectionId: row.connection_id,
      account: { channel: "whatsapp", accountId: row.account_id },
    });
  }
}

export async function down(): Promise<void> {}
