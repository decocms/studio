/**
 * TEMPORARY: delete this file with `channels.connection_credentials`.
 *
 * A deco.chat connection kept its secrets and its reply settings there, in one
 * encrypted JSON that no SQL migration can read. This copies them to where
 * they are read now: `credentials` and the connection's policy. It runs on
 * every boot, before anything reads them, and skips a connection that has a
 * credential. The old rows stay: the previous release reads them in a rollback.
 */
import { type Kysely, sql } from "kysely";
import type { CredentialVault } from "@/encryption/credential-vault";
import { ChannelsStorage } from "@/storage/channels";
import { CredentialStorage } from "@/storage/credentials";
import type { Database } from "@/storage/types";
import { tidyPolicy } from "../policy";
import { CHAT_SOURCE } from "./chat";
import { tokenEndpoint } from "./chat-client";

export async function copyChatCredentials(
  db: Kysely<Database>,
  vault: CredentialVault,
): Promise<void> {
  const connections = await uncopied(db)
    .select("c.id")
    // Of two connections that saved the same bot, the one in use gets it.
    .orderBy(sql`c.last_event_at desc nulls last`)
    .execute()
    .catch((error) => {
      logFailure(null, error);
      return [];
    });
  for (const { id } of connections) {
    await db
      .transaction()
      .execute((trx) => copyConnection(trx, vault, id))
      .catch((error) => logFailure(id, error));
  }
}

function logFailure(connectionId: string | null, error: unknown) {
  console.error("[copy-chat-credentials] not copied", {
    connectionId,
    message: error instanceof Error ? error.message : String(error),
  });
}

/** The old rows of the connections that have no credential yet. */
const uncopied = (db: Kysely<Database>) =>
  db
    .selectFrom("channels.connection_credentials as old")
    .innerJoin("channels.connections as c", "c.id", "old.connection_id")
    .leftJoin("channels.credential_links as l", "l.connection_id", "c.id")
    .where("c.source", "=", CHAT_SOURCE)
    .where("l.connection_id", "is", null);

async function copyConnection(
  trx: Kysely<Database>,
  vault: CredentialVault,
  connectionId: string,
): Promise<void> {
  // Another pod may be copying it: wait for it, then look again.
  await trx
    .selectFrom("channels.connections")
    .select("id")
    .where("id", "=", connectionId)
    .forUpdate()
    .execute();
  const row = await uncopied(trx)
    .select(["old.organization_id", "old.encrypted_value", "old.created_at"])
    .where("c.id", "=", connectionId)
    .executeTakeFirst();
  if (!row) return;
  const old: Record<string, string | undefined> = JSON.parse(
    await vault.decrypt(row.encrypted_value),
  );
  const target = { organizationId: row.organization_id, connectionId };

  const channels = new ChannelsStorage(trx);
  const policy = tidyPolicy({
    allow: {
      email_domains: old.allowed_email_domains?.split(","),
      scope: old.allowlist_mode === "author" ? "author" : "room",
    },
    welcome_message: old.welcome_message,
  });
  if (
    Object.keys(policy).length > 0 &&
    !(await channels.connectionPolicy(connectionId))?.policy
  ) {
    await channels.setConnectionPolicy(
      target.organizationId,
      connectionId,
      policy,
    );
  }

  // A reader alone does nothing, and copied it would come back at each boot
  // after someone disconnects it.
  if (!old.bot_id || !old.bot_token || !old.signing_secret) return;
  const credentials = new CredentialStorage(trx, vault);
  await credentials.saveAccount(target, old.bot_id, {
    api: { type: "token", secret: old.bot_token, createdBy: null },
    webhook: { type: "webhook", secret: old.signing_secret, createdBy: null },
  });
  if (!old.reader_access_token) return;
  const reader = await credentials.save(
    { ...target, purpose: "reader" },
    {
      type: "oauth",
      secret: old.reader_access_token,
      refreshToken: old.reader_refresh_token ?? null,
      scope: null,
      expiresAt: new Date(Number(old.reader_expires_at)),
      clientId: old.reader_client_id ?? null,
      clientSecret: null,
      tokenEndpoint: tokenEndpoint(),
      createdBy: old.reader_connected_by ?? null,
    },
  );
  // When the reader was connected, not when it was copied.
  await trx
    .updateTable("credentials")
    .set({ created_at: new Date(old.reader_connected_at ?? row.created_at) })
    .where("id", "=", reader)
    .execute();
}
