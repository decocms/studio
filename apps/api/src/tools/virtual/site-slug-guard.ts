import { isValidSiteSlug } from "@decocms/shared/site-slug";
import { SiteSlugImmutableError } from "../../storage/org-sites";

const normalize = (value: unknown) =>
  typeof value === "string" ? value.trim().toLowerCase() : "";

/**
 * Refuse a metadata write that would change a project's site slug.
 *
 * The slug is the site's public id (CDN paths, site tokens, asset URLs), so it
 * is set once — by the flow that creates or imports the site — and never
 * changes. `project` is the stored project, with `metadata.siteSlug` already
 * overlaid from its `org_sites` link.
 *
 * Allowed: no `siteSlug` key (it is kept), the same value (forms send the whole
 * metadata back), and an empty value on a project that has none. For a legacy
 * project whose slug is still its title, writing that same slug is no change.
 * A project with no slug (and no title that already acts as one) may get any
 * valid slug, once: the caller then claims it (`linkProjectSite`) and refuses
 * the write when another org or project has it.
 *
 * Answers the slug being set for the first time (`legacyTitle`: it is the
 * title the project already resolved as its slug, written as before even when
 * the claim is refused), or null.
 */
export function assertSiteSlugUnchanged(
  project: {
    title?: string | null;
    metadata?: { siteSlug?: string | null } | null;
  },
  metadata: Record<string, unknown> | null | undefined,
): { slug: string; legacyTitle: boolean } | null {
  if (!metadata || !("siteSlug" in metadata)) return null;
  const incoming = normalize(metadata.siteSlug);
  const current = normalize(project.metadata?.siteSlug);
  if (current) {
    if (incoming !== current) throw new SiteSlugImmutableError();
    return null;
  }
  if (!incoming) return null;
  // A legacy project's title is already its slug (asset tenancy): only that.
  const fromTitle = normalize(project.title);
  if (isValidSiteSlug(fromTitle)) {
    if (incoming === fromTitle) return { slug: incoming, legacyTitle: true };
    throw new SiteSlugImmutableError();
  }
  if (!isValidSiteSlug(incoming)) {
    throw new Error(
      "A site slug is 1-60 characters: a-z, 0-9 and dashes, starting with a letter or digit.",
    );
  }
  return { slug: incoming, legacyTitle: false };
}

/** A slug set on a project that another org or project already has. */
export class SiteSlugTakenError extends Error {
  readonly code = "SITE_SLUG_TAKEN";
  constructor(
    readonly slug: string,
    readonly reason: string,
  ) {
    super(`The site slug "${slug}" is taken (${reason}): pick another.`);
    this.name = "SiteSlugTakenError";
  }
}
