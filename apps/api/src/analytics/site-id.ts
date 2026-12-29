/**
 * The analytics id of a site, for credentials that let their holder write to
 * it or change its settings: the site's slug.
 *
 * Studio's own database decides, and nothing else is asked: `org_sites` gives
 * a slug to one organization and links it to one of its projects. Once linked,
 * a slug never moves to another organization, not even after the project or
 * the organization is deleted (migration 333), so it never carries one
 * organization's visits to another.
 *
 * Sites that Deco Analytics counted before under another id (`s42`,
 * `d-shop-1a2b3c4d`) get their slug too: the collector knows which old id a
 * slug stands for. A slug that looks like such an id, or like `p-…`, is
 * refused, since the collector could take it for another site's.
 *
 * Studio doesn't know which slugs stand for an older id, nor whether the
 * organization owns that older site. So a person checks the owners before the
 * collector's map is loaded (scripts/check-analytics-slug-owners.ts), and
 * nothing is signed until then (`analyticsKeyPairsEnabled`).
 */

import { isValidSiteSlug } from "@decocms/shared/site-slug";
import type { StudioContext } from "@/core/studio-context";

export type ProvenSiteId =
  | { id: string }
  | { status: 409; code: "analytics_site_unproven"; error: string };

const unproven = (error: string): ProvenSiteId => ({
  status: 409,
  code: "analytics_site_unproven",
  error,
});

/** Whether a slug has the shape of an id that isn't one. */
export const looksLikeOldId = (slug: string) => /^(s\d+$|d-|p-)/.test(slug);

/**
 * `org_sites.source` values written only after someone proved access to the
 * deco.cx site. Any other claim proves only that nobody had the slug.
 */
export const PROVEN_SOURCES: ReadonlySet<string> = new Set([
  "deco-import",
  "manual",
]);

/** The caller has already checked what the person may do on `site`. */
export async function provenAnalyticsSiteId(
  ctx: StudioContext,
  organizationId: string,
  site: string,
): Promise<ProvenSiteId> {
  const row = await ctx.storage.orgSites.getBySlug(site);
  // `linkedAt` is what keeps the slug from ever moving.
  const project =
    row?.organizationId === organizationId && row.projectId && row.linkedAt
      ? await ctx.storage.virtualMcps.findById(row.projectId)
      : null;
  if (!row || !project || project.organization_id !== organizationId) {
    return unproven("This site isn't linked to a project of the organization");
  }
  // Every valid slug is in the collector's shape of an id.
  if (!isValidSiteSlug(row.slug) || looksLikeOldId(row.slug)) {
    return unproven(
      "This site's name can't be used for analytics: names like s42, d-shop and p-shop are reserved",
    );
  }
  return { id: row.slug };
}
