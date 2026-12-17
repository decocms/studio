import { useOrgFlag } from "@/hooks/use-organization-settings";

/**
 * Whether the org turned on the new CMS media flow (`cms_vtex_media_upload`):
 * media optimized in the browser, uploads to the store's VTEX, the bucket
 * fallback, video posters and embeds. Off, uploads behave as before it.
 */
export function useVtexMediaUpload(): boolean {
  return useOrgFlag("cms_vtex_media_upload");
}
