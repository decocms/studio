/**
 * CT stub for `@/hooks/use-vtex-media-upload`. The real hook reads the project's
 * `metadata.vtexMediaUpload`, which needs the app provider tree this harness doesn't mount. Specs turn the
 * flow on by writing {@link VTEX_MEDIA_UPLOAD_KEY} before mounting; absent
 * reads as off, like the setting off.
 */
export const VTEX_MEDIA_UPLOAD_KEY = "ct:vtex-media-upload";

export function useVtexMediaUpload(): boolean {
  return localStorage.getItem(VTEX_MEDIA_UPLOAD_KEY) === "true";
}
