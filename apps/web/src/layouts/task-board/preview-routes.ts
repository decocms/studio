/** The preview's origin + the route's path. Any path on `previewUrl` is
 *  dropped — deploy previews are bare origins — but its query is kept as
 *  written: a storefront theme preview (`?preview-theme=…`) needs it on every
 *  page, and its token must reach the host byte for byte. */
export function previewRouteUrl(previewUrl: string, route: string): string {
  const url = new URL(route, previewUrl);
  const query = new URL(previewUrl).search.slice(1);
  if (query) url.search = url.search ? `${url.search}&${query}` : query;
  return url.toString();
}
