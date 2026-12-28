/**
 * The automation that answers an account's direct chat with the deployment's
 * number now acts as Dex, is on, starts at `DM_CUTOVER_AT` and carries the
 * chat's context (`ensureDmAutomation`). Those made before, as the account's
 * user and off (provisioning, migration 308), are made again that way; an
 * org with the chat as a channel and no automation on it gets one.
 *
 * A chat is recognized as 308 does, but in an org Dex is a member of rather
 * than the account's user: Dex runs it. Still only in the org the account is
 * mapped to, so the chat is answered in one org.
 *
 * Only those still as made (off, by name, on the chat) are made again: they
 * never ran, so nothing refers to them. One a person turned on or changed
 * stands, as provisioning leaves a person's later choice.
 */

import { type Kysely, sql } from "kysely";
import type { Database } from "../src/storage/types";
import {
  dropEarlierDmAutomation,
  ensureDmAutomation,
} from "../src/tools/channel-accounts/dm-channel";

const DEX_EMAIL = "dex@deco.bot";

export const up = (db: Kysely<unknown>) => makeDmAutomationsDex(db, true);

/**
 * Each provisioned account's DM channel: an automation an earlier release
 * made (the account's user, off) becomes Dex's. `all`: one is also made
 * where none is (309); else only where one was replaced (310), so one a
 * person deleted stays deleted.
 */
export async function makeDmAutomationsDex(
  db: Kysely<unknown>,
  all: boolean,
): Promise<void> {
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
      AND m."userId" = d.id
    WHERE ca.channel = 'whatsapp'
  `.execute(db);
  for (const row of rows) {
    const dropped = await dropEarlierDmAutomation(db as Kysely<Database>, {
      organizationId: row.organization_id,
      dexId: row.dex_id,
      connectionId: row.connection_id,
      chat: `${row.account_id}@s.whatsapp.net`,
    });
    if (!all && dropped === 0) continue;
    await ensureDmAutomation(db as Kysely<Database>, {
      organizationId: row.organization_id,
      dexId: row.dex_id,
      connectionId: row.connection_id,
      account: { channel: "whatsapp", accountId: row.account_id },
    });
  }
}

export async function down(): Promise<void> {}
