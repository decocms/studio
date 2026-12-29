/**
 * The analytics id (`site_id`) of a site, for credentials that let their
 * holder write to it or change its settings. A wrong id reaches another
 * customer's data, so this answers one only when something other than the
 * project's own editable fields says whose it is, and refuses otherwise. That
 * is stricter than `ownedAnalyticsSiteId` (./access.ts), which only reads.
 *
 *   d-…    a site registered by its domain: the id ANALYTICS_INSTALL stored
 *          on the project (server-managed metadata).
 *   s<n>   a deco.cx site: `n` is its row id in deco.cx, as the control-plane
 *          derives it. The organization must have claimed the slug through
 *          the deco.cx import (which checks the person's team) or a
 *          deployment admin, and the control-plane must not know the site
 *          under another id.
 *   p-…    a project with neither: derived from the project's own id, so two
 *          projects never share one and none looks like the other two kinds.
 */

import { createHash } from "node:crypto";
import { storedExternalRegistration } from "@decocms/shared/deco-analytics";
import type { StudioContext } from "@/core/studio-context";
import { getDecoSupabaseConfig, supabaseGet } from "@/deco-legacy/supabase";
import { readAnalyticsRegistration } from "./registration";

export type ProvenSiteId =
  | { id: string }
  | {
      status: 409 | 503;
      code: "analytics_site_unproven" | "analytics_site_unavailable";
      error: string;
    };

const unproven = (error: string): ProvenSiteId => ({
  status: 409,
  code: "analytics_site_unproven",
  error,
});

const UNAVAILABLE: ProvenSiteId = {
  status: 503,
  code: "analytics_site_unavailable",
  error: "The site's analytics id can't be checked right now; try again",
};

/** What the control-plane mints for a site registered by domain. */
const EXTERNAL_ID = /^d-[a-z0-9-]{1,61}$/;

/**
 * `org_sites.source` values written only after someone proved access to the
 * deco.cx site. A slug claimed when its project was created proves only that
 * deco.cx had no such site then: one created later may be somebody else's.
 */
const PROVEN_SOURCES = new Set(["deco-import", "manual"]);

/** 34 characters of the collector's id alphabet (`[a-z0-9][a-z0-9-]{0,62}`). */
export function projectAnalyticsSiteId(projectId: string): string {
  const hash = createHash("sha256").update(projectId).digest("hex");
  return `p-${hash.slice(0, 32)}`;
}

/** The caller has already checked what the person may do on `site`. */
export async function provenAnalyticsSiteId(
  ctx: StudioContext,
  organizationId: string,
  site: string,
): Promise<ProvenSiteId> {
  const row = await ctx.storage.orgSites.getBySlug(site);
  const project =
    row?.organizationId === organizationId && row.projectId
      ? await ctx.storage.virtualMcps.findById(row.projectId)
      : null;
  if (!row || !project || project.organization_id !== organizationId) {
    return unproven("This site isn't linked to a project of the organization");
  }

  const external = storedExternalRegistration(project.metadata);
  if (external) {
    return EXTERNAL_ID.test(external.id)
      ? { id: external.id }
      : unproven("The project's analytics registration has an unexpected id");
  }

  // Without deco.cx to ask, a hosted site would look like a new project and
  // its data would split in two.
  const deco = getDecoSupabaseConfig();
  if (!deco) return UNAVAILABLE;
  let rows: { id: unknown }[];
  try {
    // `ilike`, since a slug is the lowercased name; a slug has no wildcards.
    rows = await supabaseGet<{ id: unknown }>(
      deco.supabaseUrl,
      deco.serviceKey,
      `sites?name=ilike.${encodeURIComponent(site)}&select=id&limit=2`,
    );
  } catch {
    return UNAVAILABLE;
  }
  if (rows.length === 0) return { id: projectAnalyticsSiteId(project.id) };

  const siteId = rows[0]?.id;
  if (
    rows.length > 1 ||
    typeof siteId !== "number" ||
    !Number.isSafeInteger(siteId) ||
    siteId <= 0
  ) {
    return unproven("deco.cx doesn't name one site for this project");
  }
  if (!PROVEN_SOURCES.has(row.source)) {
    return unproven(
      "A deco.cx site has this name and the organization hasn't proven it owns it",
    );
  }
  const id = `s${siteId}`;
  const registration = await readAnalyticsRegistration(site);
  if (registration.status === "error") return UNAVAILABLE;
  if (
    registration.status === "unhosted" ||
    (registration.status === "registered" && registration.id !== id)
  ) {
    return unproven("The control-plane has this site under another id");
  }
  return { id };
}
