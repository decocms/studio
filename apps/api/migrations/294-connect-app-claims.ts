import { type Kysely, sql } from "kysely";

/**
 * Connect-app claims: a one-time link a bot (Dex, in WhatsApp) sends so a
 * person without a Studio login can authorize one app connection of one org.
 * The link is the only authorization, so it names both and nothing else. The
 * OAuth columns hold the attempt the link started (PKCE verifier, the client
 * it registered), so the callback can finish it on the server.
 */
export async function up(db: Kysely<unknown>): Promise<void> {
  await db.schema
    .createTable("connect_app_claims")
    .addColumn("id", "text", (col) => col.primaryKey())
    .addColumn("organization_id", "text", (col) =>
      col.notNull().references("organization.id").onDelete("cascade"),
    )
    .addColumn("connection_id", "text", (col) =>
      col.notNull().references("connections.id").onDelete("cascade"),
    )
    // Who sent the link: its name, and the number "back to WhatsApp" opens.
    .addColumn("bot_name", "text")
    .addColumn("bot_phone", "text")
    .addColumn("created_at", "timestamptz", (col) =>
      col.notNull().defaultTo(sql`now()`),
    )
    .addColumn("expires_at", "timestamptz", (col) => col.notNull())
    .addColumn("used_at", "timestamptz")
    // The OAuth attempt in flight; a new attempt replaces it.
    .addColumn("oauth_nonce", "text")
    .addColumn("oauth_code_verifier", "text")
    .addColumn("oauth_client_id", "text")
    .addColumn("oauth_client_secret", "text")
    .addColumn("oauth_token_endpoint", "text")
    .addColumn("oauth_redirect_uri", "text")
    .addColumn("oauth_resource", "text")
    .addColumn("oauth_started_at", "timestamptz")
    .execute();

  await db.schema
    .createIndex("connect_app_claims_connection")
    .on("connect_app_claims")
    .column("connection_id")
    .execute();
}

export async function down(db: Kysely<unknown>): Promise<void> {
  await db.schema.dropTable("connect_app_claims").ifExists().execute();
}
