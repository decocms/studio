const HERE = "https://this-site.invalid";

/**
 * Whether the browser stays in this site when it goes to `path`. Resolved
 * with the browser's own parser, because text that looks like a path does not
 * always end up as one.
 */
export function isSameOriginPath(path: string): boolean {
  if (!path.startsWith("/")) return false;
  try {
    return new URL(path, HERE).origin === HERE;
  } catch {
    return false;
  }
}

/** Where to send someone back to: `path` while it stays in this site, else home. */
export function sameOriginPath(path: string | null | undefined): string {
  return path && isSameOriginPath(path) ? path : "/";
}
