/**
 * SITE_SLUG_CHECK — could this org give a new site (project) this slug now?
 *
 * Site slugs are global (across orgs and deco.cx), so a client deriving one
 * from a name checks it before creating the project or setting it on one that
 * has none. Read-only; answers the same rules the claim applies
 * (hosted/claim-site.ts), and only a coarse reason — never which org has it.
 */

import { z } from "zod";
import { defineTool } from "../../core/define-tool";
import { requireAuth, requireOrganization } from "../../core/studio-context";
import {
  decoSiteExists,
  otherOrgNamingSlugFromDb,
  siteSlugAvailability,
} from "../../hosted/claim-site";
import { SITE_SLUG_RE } from "@decocms/shared/site-slug";

export const SITE_SLUG_CHECK = defineTool({
  name: "SITE_SLUG_CHECK",
  description:
    "Whether a site slug is free for a new site of this organization (slugs are global). Read-only.",
  annotations: {
    title: "Check Site Slug",
    readOnlyHint: true,
    destructiveHint: false,
    idempotentHint: true,
    openWorldHint: false,
  },
  inputSchema: z.object({
    slug: z.string().regex(SITE_SLUG_RE, "Invalid site slug"),
  }),
  outputSchema: z.object({
    slug: z.string(),
    available: z.boolean(),
    reason: z.enum(["taken", "reserved"]).optional(),
  }),

  handler: async (input, ctx) => {
    requireAuth(ctx);
    await ctx.access.check();
    const org = requireOrganization(ctx);

    const result = await siteSlugAvailability(
      {
        orgSites: ctx.storage.orgSites,
        isDecoSite: (slug) => decoSiteExists(slug),
        otherOrgNamingSlug: otherOrgNamingSlugFromDb(ctx.db),
      },
      { slug: input.slug, organizationId: org.id },
    );
    if (result.available) return { slug: input.slug, available: true };
    return {
      slug: input.slug,
      available: false,
      reason:
        result.reason === "reserved"
          ? ("reserved" as const)
          : ("taken" as const),
    };
  },
});
