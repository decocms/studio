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
 *          deployment admin, when this very row already existed, and the
 *          control-plane must not know the site under another id.
 *   p-…    a project with neither: derived from the project's own id, so two
 *          projects never share one and none looks like the other two kinds.
 *
 * deco.cx deletes a site's row for good and its name can be taken again, by
 * anyone. So an id already in a key pair of the site is final: a `p-…` stays
 * the answer, and any other id that no longer matches is refused.
 */

import { createHash } from "node:crypto";
import { storedExternalRegistration } from "@decocms/shared/deco-analytics";
import type { StudioContext } from "@/core/studio-context";
import { listSiteTokens } from "@/hosted/site-token";
import { getDecoSupabaseConfig, supabaseGet } from "@/deco-legacy/supabase";
import type { OrgSite } from "@/storage/types";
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

interface DecoSiteRow {
  id: unknown;
  created_at: unknown;
}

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

/**
 * Whether the deco.cx row was there when the organization claimed the slug. A
 * later one is another site under a reused name. False for a time that is
 * missing (the column is nullable) or has no offset.
 */
function existedWhenClaimed(createdAt: unknown, claimedAt: string): boolean {
  if (typeof createdAt !== "string") return false;
  if (!/T.*(Z|[+-]\d{2}(:?\d{2})?)$/.test(createdAt)) return false;
  return Date.parse(createdAt) <= Date.parse(claimedAt);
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

  const own = projectAnalyticsSiteId(project.id);
  const issued = (await listSiteTokens(ctx.storage.kv, organizationId, site))
    .map((token) => token.analyticsSiteId)
    .filter((id) => id !== undefined);
  if (issued.includes(own)) return { id: own };
  const current = await currentSiteId(row, project, own);
  // Another project's `p-…`: the slug's earlier project, of this organization.
  if (
    "id" in current &&
    issued.some((id) => !id.startsWith("p-") && id !== current.id)
  ) {
    return unproven("The site's keys were issued for another analytics id");
  }
  return current;
}

async function currentSiteId(
  row: OrgSite,
  project: { metadata: unknown },
  own: string,
): Promise<ProvenSiteId> {
  const site = row.slug;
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
  let rows: DecoSiteRow[];
  try {
    // `ilike`, since a slug is the lowercased name; a slug has no wildcards.
    rows = await supabaseGet<DecoSiteRow>(
      deco.supabaseUrl,
      deco.serviceKey,
      `sites?name=ilike.${encodeURIComponent(site)}&select=id,created_at&limit=2`,
    );
  } catch {
    return UNAVAILABLE;
  }
  if (rows.length === 0) return { id: own };

  const siteId = rows[0]?.id;
  if (
    rows.length > 1 ||
    typeof siteId !== "number" ||
    !Number.isSafeInteger(siteId) ||
    siteId <= 0
  ) {
    return unproven("deco.cx doesn't name one site for this project");
  }
  if (
    !PROVEN_SOURCES.has(row.source) ||
    !existedWhenClaimed(rows[0]?.created_at, row.createdAt)
  ) {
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
