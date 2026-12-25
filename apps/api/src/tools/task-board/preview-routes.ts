import type { StudioContext } from "@/core/studio-context";
import { isOnPreviewHost } from "@/git-providers/preview-url";
import type { RepositoryRecord } from "@/storage/repositories";

/** No real preview list is longer — caps what one update can store. */
const MAX_ROUTES = 20;

/**
 * The paths a task's work created or edited, as the card can safely use them.
 *
 * Validated here rather than trusted from the caller: each one is joined onto
 * a deploy-preview origin (`new URL(route, previewUrl)`, in the card's
 * `PreviewButton`) and rendered as a link a reviewer clicks, so a value that
 * isn't a plain absolute path (`//host`, `https://…`, a relative file path)
 * has to be dropped — it would point the button somewhere other than the
 * preview.
 *
 * `startsWith("//")` alone isn't enough: the WHATWG URL parser first strips
 * ASCII tab/CR/LF and rewrites `\` to `/` before resolving, so `"/\evil.com"`
 * and `"/\t/evil.com"` both become the protocol-relative `"//evil.com"` once
 * `new URL()` sees them — landing the "Open preview" button on an attacker's
 * origin instead of the deploy preview. Applying that same normalization here
 * first is what makes the leading-`//` check catch them too.
 */
export function normalizePreviewRoutes(
  routes: string[] | undefined,
): string[] | undefined {
  if (routes === undefined) return undefined;
  const cleaned: string[] = [];
  for (const raw of routes) {
    const route = raw
      .trim()
      .replace(/[\t\r\n]/g, "")
      .replace(/\\/g, "/");
    if (!route.startsWith("/") || route.startsWith("//")) continue;
    if (!cleaned.includes(route)) cleaned.push(route);
    if (cleaned.length === MAX_ROUTES) break;
  }
  return cleaned;
}

/**
 * The card's repository, as far as a preview URL needs it: the linked
 * repository when the card names its id, else the one linked repository whose
 * path is the card's `owner/name` (none when two hosts share the path).
 */
async function cardRepository(
  ctx: StudioContext,
  organizationId: string,
  card: { repositoryId: string | null; repo: string | null | undefined },
): Promise<RepositoryRecord | null> {
  if (card.repositoryId) {
    return ctx.storage.repositories.get(card.repositoryId, organizationId);
  }
  const path = card.repo?.trim().toLowerCase();
  if (!path) return null;
  const matches = (
    await ctx.storage.repositories.listByOrg(organizationId)
  ).filter((r) => r.path.toLowerCase() === path);
  return matches.length === 1 ? matches[0]! : null;
}

/**
 * A preview URL a run records on its card, accepted only as https on exactly
 * the card repository's `previewHost`. The server probes this URL and the card
 * renders it as a link, so a value anywhere else is refused, not stored.
 */
export async function acceptPreviewUrl(
  ctx: StudioContext,
  organizationId: string,
  url: string,
  card: { repositoryId: string | null; repo: string | null | undefined },
): Promise<string> {
  const repository = await cardRepository(ctx, organizationId, card);
  if (!repository?.previewHost) {
    throw new Error(
      "previewUrl needs the card's repository to have a preview host (REPOSITORY_UPDATE previewHost)",
    );
  }
  if (!isOnPreviewHost(url, repository.previewHost)) {
    throw new Error(
      `previewUrl must be an https URL on ${repository.previewHost}`,
    );
  }
  return url;
}
