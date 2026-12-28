import { sql, type Kysely } from "kysely";

/**
 * Consent to ingest an org's store data: `{ granted, by, at }`, NULL until
 * someone decides. Orgs already being ingested start as granted with no member
 * (`by: null`). Their ingests are told by the id a save installs them with, or
 * by the read they declare, as one installed by hand has another id.
 */
export async function up(db: Kysely<unknown>): Promise<void> {
  await db.schema
    .alterTable("organization_settings")
    .addColumn("ingestion_consent", "jsonb")
    .execute();

  const now = new Date().toISOString();
  const consent = JSON.stringify({ granted: true, by: null, at: now });
  await sql`
    insert into organization_settings ("organizationId", ingestion_consent, "createdAt", "updatedAt")
    select distinct organization_id, ${consent}::jsonb, ${now}, ${now}
    from connections
    where status = 'active'
      and (
        id like '%\\_order\\_ingest'
        or configuration_scopes::text ~ '"(VTEX|SHOPIFY|WAKE|GA)::credential:configuration:read"'
      )
    on conflict ("organizationId") do update set ingestion_consent = excluded.ingestion_consent
  `.execute(db);
}

export async function down(db: Kysely<unknown>): Promise<void> {
  await db.schema
    .alterTable("organization_settings")
    .dropColumn("ingestion_consent")
    .execute();
}
