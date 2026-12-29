import { type Kysely, sql } from "kysely";

/**
 * Migration 333 — the database itself keeps a used site slug with its org.
 *
 * A site's slug is its id in Deco Analytics and in tokens that can't be
 * revoked, so a slug that moved to another org would carry the first org's
 * visits with it. Migration 237 and `OrgSiteStorage` already never move a used
 * slug, but the control-plane and operators write to `org_sites` as well. For
 * a row whose `linked_at` is set, this refuses:
 *
 * - deleting it, renaming it or clearing `linked_at`;
 * - giving it to another org. Deleting the org still clears
 *   `organization_id` (the foreign key does), and that is final.
 *
 * It also sets `linked_at` on any row that gets a project, so no write can
 * link a slug and leave it movable. A row that was never linked can still be
 * released or reassigned.
 *
 * A project stuck with a slug that can't have analytics (`s42`, `d-shop`,
 * `p-shop`: src/analytics/site-id.ts) can get another one without lifting
 * this guard. The old slug stays with the org, unused. In one transaction:
 *
 *   UPDATE org_sites SET project_id = NULL WHERE slug = '<old>';
 *   INSERT INTO org_sites
 *     (slug, organization_id, project_id, source, created_by, updated_by)
 *   VALUES ('<new>', '<org>', '<project>', 'manual', '<user>', '<user>');
 *
 * and the same new slug in the project's `metadata.siteSlug`. The slug is also
 * in the site's tokens and asset URLs, so its code needs the new one and a new
 * token.
 */
export async function up(db: Kysely<unknown>): Promise<void> {
  // As in 237: a blocked CREATE TRIGGER fails fast and the deploy retries.
  await sql`SET LOCAL lock_timeout = '5s'`.execute(db);
  await sql`
    CREATE OR REPLACE FUNCTION org_sites_keep_used_slug()
    RETURNS trigger AS $fn$
    BEGIN
      IF TG_OP <> 'INSERT' AND OLD.linked_at IS NOT NULL AND (
        TG_OP = 'DELETE'
        OR NEW.slug <> OLD.slug
        OR NEW.linked_at IS NULL
        OR (
          NEW.organization_id IS NOT NULL
          AND NEW.organization_id IS DISTINCT FROM OLD.organization_id
        )
      ) THEN
        RAISE EXCEPTION
          'site slug "%" was used by a project: it can''t be released or moved',
          OLD.slug
          USING ERRCODE = 'restrict_violation';
      END IF;
      IF TG_OP = 'DELETE' THEN
        RETURN OLD;
      END IF;
      IF NEW.project_id IS NOT NULL AND NEW.linked_at IS NULL THEN
        NEW.linked_at := now();
      END IF;
      RETURN NEW;
    END;
    $fn$ LANGUAGE plpgsql
  `.execute(db);
  await sql`
    CREATE TRIGGER trg_org_sites_keep_used_slug
      BEFORE INSERT OR UPDATE OR DELETE ON org_sites
      FOR EACH ROW
      EXECUTE FUNCTION org_sites_keep_used_slug()
  `.execute(db);
  await sql`SET LOCAL lock_timeout = DEFAULT`.execute(db);
}

export async function down(db: Kysely<unknown>): Promise<void> {
  await sql`DROP TRIGGER IF EXISTS trg_org_sites_keep_used_slug ON org_sites`.execute(
    db,
  );
  await sql`DROP FUNCTION IF EXISTS org_sites_keep_used_slug()`.execute(db);
}
