/** `prq_` + nanoid, as minted by the API; the API caps ids at 100 characters. */
const ID_PATTERN = /^prq_[A-Za-z0-9_-]{1,96}$/;
const ORG_PATTERN = /^[A-Za-z0-9_-]{1,100}$/;

function decode(segment: string): string | null {
  try {
    return decodeURIComponent(segment);
  } catch {
    return null;
  }
}

/**
 * The org and id of a permission request page link
 * (`/permission-request/<org>/<id>`), absolute on any host or relative, or
 * null for any other link.
 */
export function parsePermissionRequestHref(
  href: string,
): { org: string; id: string } | null {
  let pathname: string;
  if (href.startsWith("/")) {
    if (href.startsWith("//")) return null;
    pathname = href.split(/[?#]/, 1)[0] ?? "";
  } else {
    let url: URL;
    try {
      url = new URL(href);
    } catch {
      return null;
    }
    if (url.protocol !== "https:" && url.protocol !== "http:") return null;
    pathname = url.pathname;
  }
  const match = /^\/permission-request\/([^/]+)\/([^/]+)\/?$/.exec(pathname);
  if (!match?.[1] || !match[2]) return null;
  const org = decode(match[1]);
  const id = decode(match[2]);
  if (!org || !id || !ORG_PATTERN.test(org) || !ID_PATTERN.test(id)) {
    return null;
  }
  return { org, id };
}
