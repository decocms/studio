import type { Context, MiddlewareHandler } from "hono";
import { isOrgArchived } from "@decocms/shared/organization/org-archived";
import type { StudioContext } from "../../core/studio-context";
import { rebindOrgScope } from "../../core/context-factory";
import { findOrgByPreviousSlug } from "../../core/org-previous-slug";

import {
  auditTaskBoardAdminAction,
  isTaskBoardAdminUser,
} from "../../core/task-board-admin";
import { isBrowserNavigation } from "../utils/browser-navigation";

/**
 * Endpoints a non-member must still reach: the read proxy
 * (`GET .../fs/:volume/read`, serves public/password files), the password
 * unlock (`POST .../fs/:volume/unlock`), and one file through a signed grant
 * (`PUT .../fs/:volume/upload/:token`, `GET .../fs/:volume/image/:token`, the
 * token is the authentication). The membership gate below defers to these; the
 * routes themselves serve only shared content or the granted file and gate
 * everything else (a non-member fails → 403). Every other org-scoped route
 * stays member-gated. Like SERVICE_TOKEN_ROUTES, each sits directly under
 * `/api/:org`.
 */
function isPublicSharePath(c: Context): boolean {
  const p = c.req.path;
  return (
    (c.req.method === "GET" && /^\/api\/[^/]+\/fs\/[^/]+\/read$/.test(p)) ||
    (c.req.method === "GET" &&
      /^\/api\/[^/]+\/fs\/[^/]+\/image\/[^/]+$/.test(p)) ||
    (c.req.method === "POST" && /^\/api\/[^/]+\/fs\/[^/]+\/unlock$/.test(p)) ||
    (c.req.method === "PUT" &&
      /^\/api\/[^/]+\/fs\/[^/]+\/upload\/[^/]+$/.test(p))
  );
}

/**
 * Return the organization bound into an API key's metadata, if present.
 * Keys created for org-scoped access carry `metadata.organization.id`.
 * Legacy/internal keys without that field are left to their existing route
 * authorization rules; a malformed explicit organization binding fails closed.
 */
export function getApiKeyOrganizationBinding(ctx: StudioContext): {
  present: boolean;
  id?: string;
} {
  const metadata = ctx.auth?.apiKey?.metadata;
  if (
    !metadata ||
    typeof metadata !== "object" ||
    Array.isArray(metadata) ||
    !("organization" in metadata)
  ) {
    return { present: false };
  }

  const organization = metadata.organization;
  if (
    !organization ||
    typeof organization !== "object" ||
    Array.isArray(organization)
  ) {
    return { present: true };
  }

  const id = (organization as Record<string, unknown>).id;
  return { present: true, id: typeof id === "string" ? id : undefined };
}

/**
 * The exhaustive list of service-token routes that resolve the org by ID —
 * their machine caller (reports) holds the org id, not the slug.
 * One entry per route, as the path segments AFTER `/api/:org` (`"*"` matches
 * exactly one dynamic segment). Every other route stays slug-only so a slug
 * that happens to equal another org's id can never cause cross-org resolution
 * on an unauthenticated route.
 */
const SERVICE_TOKEN_ROUTES: readonly (readonly string[])[] = [
  ["vault", "connections", "*", "access-token"],
  ["vault", "connections", "*", "configuration"],
  ["internal", "task-board", "import"],
  ["internal", "task-board", "resolve"],
  ["internal", "commerce-diagnostic", "share-invite"],
  ["internal", "organization-notices"],
  ["internal", "channel-accounts"],
  ["internal", "channel-accounts", "token"],
  ["internal", "channel-accounts", "claims"],
  ["internal", "channel-accounts", "ingestion-token"],
  ["channels", "connections", "*", "events"],
  ["channels", "connections", "*", "uploads"],
  ["internal", "repositories", "resolve"],
  ["internal", "repositories", "*", "tree"],
  ["internal", "repositories", "*", "file"],
  ["internal", "repositories", "*", "search"],
  ["internal", "repositories", "*", "change-requests"],
  ["internal", "repositories", "*", "commits"],
];

/**
 * Routes that authenticate a caller without a Studio session, so an anonymous
 * request must reach them: the MCP endpoints behind `mcpAuth` (its 401 carries
 * the WWW-Authenticate header OAuth clients discover from) and their
 * protected-resource metadata, the connection OAuth proxy, token-in-URL
 * callbacks and webhooks, signed dev-asset URLs, and draft-token decofile
 * reads. Same segment syntax as SERVICE_TOKEN_ROUTES, plus a trailing `"**"`
 * for any remaining segments. Each route still verifies its own credential;
 * every route not listed here rejects anonymous callers in the middleware.
 */
const ANONYMOUS_ROUTES: readonly (readonly string[])[] = [
  ["mcp"],
  ["mcp", "*"],
  ["mcp", "board", "*"],
  ["mcp", "gateway", "*"],
  ["mcp", "virtual-mcp", "*"],
  ["mcp", "thread", "*"],
  ["mcp", "task-run", "*"],
  ["mcp", ".well-known", "oauth-protected-resource"],
  ["mcp", "*", ".well-known", "oauth-protected-resource", "**"],
  ["mcp", "*", "*", ".well-known", "oauth-protected-resource", "**"],
  ["oauth-proxy", "*", "**"],
  // Vault batch lease: service-token only (reports), slug-resolved, so it is
  // not in SERVICE_TOKEN_ROUTES.
  ["vault", "connections", "batch"],
  ["trigger-callback"],
  ["webhooks", "*"],
  ["webhooks", "*", "*"],
  ["dev-assets", "**"],
  ["decofile", "*", "*", "**"],
];

function matchesRoute(route: readonly string[], rest: string[]): boolean {
  if (route.at(-1) === "**") {
    const fixed = route.slice(0, -1);
    return (
      rest.length >= fixed.length &&
      fixed.every((seg, i) => seg === "*" || seg === rest[i])
    );
  }
  return (
    route.length === rest.length &&
    route.every((seg, i) => seg === "*" || seg === rest[i])
  );
}

/** The path segments after `/api/:org`, or `null` for any other path. */
function orgRouteSegments(path: string): string[] | null {
  const segs = path.split("/").filter(Boolean);
  if (segs[0] !== "api" || segs.length < 2) return null;
  return segs.slice(2);
}

/**
 * Segment-exact matcher for SERVICE_TOKEN_ROUTES over a full request path
 * (`/api/:org/...`). Stricter than the suffix regex it replaced: the route
 * shape must sit DIRECTLY under `/api/:org`, so a longer path that merely
 * ends in a service suffix (e.g. an MCP proxy echo of it) can never resolve
 * by id. Pure — exported for unit tests.
 */
export function isServiceTokenPath(path: string): boolean {
  const rest = orgRouteSegments(path);
  return (
    rest !== null && SERVICE_TOKEN_ROUTES.some((r) => matchesRoute(r, rest))
  );
}

/**
 * Whether an unauthenticated caller may reach this org-scoped route: a
 * public-share read, a service-token route, or an ANONYMOUS_ROUTES entry.
 * Exported for unit tests.
 */
export function isAnonymousOrgRoute(c: Context): boolean {
  if (isPublicSharePath(c) || isServiceTokenPath(c.req.path)) return true;
  const rest = orgRouteSegments(c.req.path);
  return rest !== null && ANONYMOUS_ROUTES.some((r) => matchesRoute(r, rest));
}

export const resolveOrgFromPath: MiddlewareHandler<{
  Variables: { studioContext: StudioContext };
}> = async (c, next) => {
  const slug = c.req.param("org");
  if (!slug) {
    return c.json({ error: "org slug missing in path" }, 400);
  }

  const ctx = c.get("studioContext");
  if (!ctx?.db) {
    return c.json({ error: "studioContext not initialized" }, 500);
  }
  const db = ctx.db;

  // Fail closed: an anonymous caller reaches only the routes that carry their
  // own credential. Checked before the lookup so it can't probe which slugs
  // exist.
  const userId = ctx.auth?.user?.id;
  if (!userId && !ctx.auth?.apiKey?.id && !isAnonymousOrgRoute(c)) {
    if (isBrowserNavigation(c)) {
      return c.redirect(`/login?next=${encodeURIComponent(c.req.path)}`, 302);
    }
    return c.json({ error: "Unauthorized" }, 401);
  }

  // Service-token routes (see SERVICE_TOKEN_ROUTES) may resolve the org by id;
  // everything else is slug-only.
  const allowIdResolution = isServiceTokenPath(c.req.path);
  const org = await db
    .selectFrom("organization")
    .select(["id", "slug", "name", "metadata"])
    .where((eb) =>
      allowIdResolution
        ? eb.or([eb("slug", "=", slug), eb("id", "=", slug)])
        : eb("slug", "=", slug),
    )
    .executeTakeFirst()
    .then((found) => found ?? findOrgByPreviousSlug(db, slug));

  if (!org) {
    // Bounce browser navigations into the SPA so OrgAccessGate shows the
    // "Organization not found" screen instead of raw JSON.
    if (isBrowserNavigation(c)) {
      return c.redirect(`/${encodeURIComponent(slug)}`, 302);
    }
    return c.json({ error: `organization "${slug}" not found` }, 404);
  }

  // API keys are capabilities bound to the organization that minted them.
  // Do this check before membership/rebinding so a valid key from org B cannot
  // be reused against org A merely because its owner is also an A member.
  const scopedElsewhere = scopedToAnotherOrganization(ctx, org.id);
  if (scopedElsewhere === "apiKey") {
    return c.json(
      { error: "forbidden: API key is scoped to another organization" },
      403,
    );
  }

  if (scopedElsewhere === "token") {
    return c.json(
      { error: "forbidden: token is scoped to another organization" },
      403,
    );
  }

  // Archived (soft-deleted) orgs are invisible to the API. Treat them exactly
  // like a missing org: bounce browser navigations into the SPA (the shell
  // shows the branded "Organization unavailable" screen), and return JSON 404
  // to machine clients such as the self-MCP proxy POST.
  if (isOrgArchived(org)) {
    if (isBrowserNavigation(c)) {
      return c.redirect(`/${encodeURIComponent(slug)}`, 302);
    }
    return c.json({ error: `organization "${slug}" not found` }, 404);
  }

  // Anonymous callers that got this far are on an ANONYMOUS_ROUTES entry, which
  // authenticates them itself (mcpAuth's 401 + WWW-Authenticate starts OAuth
  // discovery for Cursor/Claude); bind the org for it without a membership.
  let pathRole: string | undefined;
  if (userId) {
    pathRole = await memberRole(c, db, userId, org.id);
    if (pathRole === undefined) {
      // Public-share reads + password unlock are reachable by anyone, incl.
      // signed-in non-members — let them fall through to the route (which serves
      // only shared content and 403s the rest). All other routes stay gated.
      if (!isPublicSharePath(c)) {
        // Bounce browser navigations into the SPA so OrgAccessGate shows the
        // styled "No access" screen (with invite/join-request handling) instead of
        // raw JSON in the address bar.
        if (isBrowserNavigation(c)) {
          return c.redirect(`/${encodeURIComponent(org.slug)}`, 302);
        }
        return c.json(
          { error: "forbidden: not a member of organization" },
          403,
        );
      }
      // pathRole stays undefined; the org is still resolved + rebound below so
      // the read route can stat the file and serve it if it's public.
    }
  }

  bindOrganization(ctx, org, pathRole);

  return await next();
};

/**
 * Whether the caller's API key or token is bound to an organization other
 * than `orgId` (`null` when neither is).
 */
export function scopedToAnotherOrganization(
  ctx: StudioContext,
  orgId: string,
): "apiKey" | "token" | null {
  const apiKeyBinding = getApiKeyOrganizationBinding(ctx);
  if (
    ctx.auth?.apiKey?.id &&
    apiKeyBinding.present &&
    apiKeyBinding.id !== orgId
  ) {
    return "apiKey";
  }
  if (ctx.auth?.tokenOrganizationId && ctx.auth.tokenOrganizationId !== orgId) {
    return "token";
  }
  return null;
}

/**
 * The user's role in the organization: their membership's, or `owner` for a
 * task-board admin (audited); `undefined` when neither.
 */
export async function memberRole(
  c: Context,
  db: NonNullable<StudioContext["db"]>,
  userId: string,
  orgId: string,
): Promise<string | undefined> {
  const membership = await db
    .selectFrom("member")
    .select(["role"])
    .where("userId", "=", userId)
    .where("organizationId", "=", orgId)
    .executeTakeFirst();
  if (membership) return membership.role;
  if (await isTaskBoardAdminUser(db, userId)) {
    // Widens every org-scoped route, not just the board — see isTaskBoardAdminUser.
    auditTaskBoardAdminAction({
      action: "org_scope_admit",
      actorUserId: userId,
      targetOrgId: orgId,
      method: c.req.method,
      route: c.req.path,
    });
    return "owner";
  }
  return undefined;
}

/**
 * Bind the context to a resolved organization: `ctx.organization`, the
 * access control's org and role, and every org-scoped storage.
 */
export function bindOrganization(
  ctx: StudioContext,
  org: { id: string; slug: string; name: string },
  role: string | undefined,
): void {
  ctx.organization = {
    id: org.id,
    slug: org.slug,
    name: org.name,
    role,
  };
  // Tell AccessControl to use the path-resolved org for permission checks.
  // Without this, boundAuth.hasPermission falls back to the session's
  // activeOrganizationId — which races with signup in CI and can be stale or
  // pointing at a different org than the URL.
  ctx.access.setOrganizationId(org.id);
  // Also propagate the user's role in the path-resolved org. AccessControl's
  // built-in admin/owner bypass reads `this.role`, which was set at
  // construction time from the session's active org. When the path targets a
  // different org — or when there's no active org and the role was undefined
  // — the bypass silently fails and owners get spurious 403s on tool calls.
  ctx.access.setRole(role);
  // Everything org-scoped on the context (thread storage, object storage,
  // org-fs, asset hoisters) was constructed eagerly from the session's active
  // org — or from no org at all. Rebind it all to the path-resolved org so
  // cross-org navigation (session active=A, URL targets B) reads and writes
  // B's tenant scope, never A's.
  rebindOrgScope(ctx, org);
}
