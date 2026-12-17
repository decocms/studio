import type { FileConfigInfo } from "@/hooks/use-file-configs";

/**
 * Prefer the project’s explicit storage. Otherwise match managed tenancy
 * siteSlug and legacy bucket naming conventions. With `preferOwnBucket` (the
 * `cms_vtex_media_upload` flow, which falls back to the managed bucket), a
 * client's own bucket for the site goes before Studio's managed one; without
 * it the first match wins, as before. A missing explicit config must not
 * silently redirect uploads to a different bucket.
 */
export function matchSiteSlugConfig(
  configs: FileConfigInfo[],
  siteSlug: string | null | undefined,
  explicitConfigId?: string | null,
  preferOwnBucket = false,
): FileConfigInfo | null {
  if (explicitConfigId) {
    return configs.find((config) => config.id === explicitConfigId) ?? null;
  }
  if (!siteSlug) return null;

  const slug = siteSlug.toLowerCase();
  const site = configs.filter((config) => {
    const bucket = config.bucket.toLowerCase();
    return (
      config.siteSlug?.toLowerCase() === slug ||
      bucket === slug ||
      bucket === `deco-assets-${slug}`
    );
  });
  return (
    (preferOwnBucket
      ? site.find((config) => config.credentialType !== "managed")
      : undefined) ??
    site[0] ??
    null
  );
}

/**
 * Studio's managed bucket for this site, where an upload goes when the
 * client's own bucket fails. Never another site's.
 */
export function managedSiteConfig(
  configs: FileConfigInfo[],
  siteSlug: string | null | undefined,
): FileConfigInfo | null {
  const slug = siteSlug?.toLowerCase();
  if (!slug) return null;
  return (
    configs.find(
      (config) =>
        config.credentialType === "managed" &&
        config.siteSlug?.toLowerCase() === slug,
    ) ?? null
  );
}
