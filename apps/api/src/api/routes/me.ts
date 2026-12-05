/**
 * User-scoped API — the caller's data across every org they belong to.
 */

import { Hono } from "hono";
import { isDecopilot, isStudioPackAgent } from "@decocms/shared/sdk";
import {
  activeOrganizations,
  isOrgArchived,
} from "@decocms/shared/organization/org-archived";
import { resolveCmsAccess } from "@/hosted/cms-access";
import { isValidSiteSlug } from "@decocms/shared/site-slug";
import { getApiKeyOrganizationBinding } from "../middleware/resolve-org-from-path";
import { getUserId, type StudioContext } from "@/core/studio-context";
import type { CrossOrgProjectMatch } from "@/storage/virtual";

export const ME_API_PREFIX = "/api/_me";

type MeEnv = { Variables: { studioContext: StudioContext } };

/** Exclude platform-owned agents from the project picker. */
function isPlumbing(match: CrossOrgProjectMatch): boolean {
  return isDecopilot(match.id) !== null || isStudioPackAgent(match.id);
}

/**
 * Drops rows from organizations whose SSO the caller has not completed.
 */
export function createSsoGate(ctx: StudioContext, userId: string) {
  const verdicts = new Map<string, Promise<boolean>>();

  const isAllowed = (orgId: string): Promise<boolean> => {
    const cached = verdicts.get(orgId);
    if (cached) return cached;
    const verdict = (async () => {
      const config = await ctx.storage.orgSsoConfig.getByOrgId(orgId);
      if (!config?.enforced) return true;
      return await ctx.storage.orgSsoSessions.isValid(userId, orgId);
    })();
    verdicts.set(orgId, verdict);
    return verdict;
  };

  return async <T extends { orgId: string }>(rows: T[]): Promise<T[]> => {
    const allowed = await Promise.all(rows.map((row) => isAllowed(row.orgId)));
    return rows.filter((_, index) => allowed[index] === true);
  };
}

/**
 * The one organization a credential-authenticated caller may read, or `null`
 * for a session user, who may read every organization they belong to.
 */
export const DENY = Symbol("deny");
export function credentialOrganizationFence(
  ctx: StudioContext,
): string | null | typeof DENY {
  const binding = ctx.auth?.apiKey?.id
    ? getApiKeyOrganizationBinding(ctx)
    : { present: false as const, id: undefined };
  if (binding.present && !binding.id) return DENY;

  const token = ctx.auth?.tokenOrganizationId;
  if (binding.id && token && binding.id !== token) return DENY;
  const fence = binding.id ?? token ?? null;

  /** An API key with no organization on it is NOT a licence to roam. This
   *  route answers across every org the caller belongs to, which is right for
   *  a session — that is the person's own data — but a key is a scoped
   *  credential, and a legacy one minted before the binding existed would
   *  otherwise enumerate every org its owner ever joined. Fail closed. */
  if (fence === null && ctx.auth?.apiKey?.id) return DENY;
  return fence;
}

/** Matches `GLOBAL_SEARCH`'s query cap. */
const MAX_TERM_LENGTH = 256;

/** Enough to draw a row and navigate to it. */
interface ProjectSearchHit {
  id: string;
  title: string;
  icon: string | null;
  orgId: string;
  orgName: string;
  orgSlug: string;
}

interface OrganizationSearchHit {
  id: string;
  name: string;
  slug: string;
  logo: string | null;
}

/** The picker shows a short list; a bigger page would only widen the scan. */
const DEFAULT_LIMIT = 20;
const MAX_LIMIT = 50;
/** Over-fetch so rows dropped below don't shorten the visible page. */
const FILTER_HEADROOM = 10;
/** Headroom alone truncated the answer whenever more rows than that were
 *  hidden (plumbing, archived, SSO), so the handler pages on until the page is
 *  full — bounded, so a term matching mostly hidden rows costs a fixed number
 *  of queries rather than a scan. */
const MAX_PAGES = 5;

/** The most organizations `?include=access` answers for in one call. */
const MAX_ACCESS_ORGANIZATIONS = 100;

/** How long a client may keep an access answer (Gimenes, 2026-12-04: 5 minutes). */
const CMS_ACCESS_TTL_MS = 5 * 60_000;

interface CmsAccessSubject {
  userId: string;
  authMethod: "mcpOAuth" | "apiKey";
  /** The API key's id; null for an OAuth access token. */
  credentialId: string | null;
  /** The one organization the credential is bound to, or null. */
  orgFence: string | null;
}

/**
 * Who an access answer is about, or the refusal for a credential that may not
 * hold one: only a person's MCP OAuth token or an organization-bound API key
 * acting as itself. A Studio JWT (`x-studio-token`, a channel token, a
 * gateway token) is minted for one connection or service, a browser session
 * may be an admin's impersonation, and an on-behalf-of key acts for someone
 * else; all of them keep asking the CMS routes on each request.
 */
export function cmsAccessSubject(
  ctx: StudioContext,
  fence: string | null,
):
  | { subject: CmsAccessSubject }
  | { refused: { error: string; code: string } } {
  const userId = ctx.auth.user?.id;
  const method = ctx.auth.method;
  const refused = {
    refused: {
      error: "forbidden: this credential cannot read CMS access",
      code: "credential_not_supported",
    },
  };
  if (!userId) return refused;
  if (method === "mcpOAuth" && !ctx.auth.apiKey) {
    return {
      subject: {
        userId,
        authMethod: method,
        credentialId: null,
        orgFence: fence,
      },
    };
  }
  if (
    method === "apiKey" &&
    ctx.auth.apiKey &&
    fence !== null &&
    !ctx.auth.onBehalfOf
  ) {
    return {
      subject: {
        userId,
        authMethod: method,
        credentialId: ctx.auth.apiKey.id,
        orgFence: fence,
      },
    };
  }
  return refused;
}

/** The answer's subject and validity: five minutes, or less when the key expires sooner. */
function cmsAccessEnvelope(ctx: StudioContext, subject: CmsAccessSubject) {
  const issuedAt = Date.now();
  const keyExpiry = ctx.auth.apiKey?.expiresAt
    ? new Date(ctx.auth.apiKey.expiresAt).getTime()
    : Number.POSITIVE_INFINITY;
  const expiresAt = Math.min(issuedAt + CMS_ACCESS_TTL_MS, keyExpiry);
  return {
    subject,
    issuedAt: new Date(issuedAt).toISOString(),
    expiresAt: new Date(expiresAt).toISOString(),
  };
}

export const createMeRoutes = () => {
  const app = new Hono<MeEnv>();

  /**
   * `GET /api/_me/projects/search?q=<term>&limit=<n>` Projects matching `q`
   * across every organization the caller belongs to.
   */
  app.get("/projects/search", async (c) => {
    const ctx = c.get("studioContext");
    // Per-caller results: no intermediary may reuse them for another session.
    c.header("Cache-Control", "private, no-store");

    // An API-key caller has no `auth.user`, but the key names its owner.
    const userId = getUserId(ctx);
    if (!userId) {
      return c.json({ error: "Unauthorized" }, 401);
    }

    const fence = credentialOrganizationFence(ctx);
    if (fence === DENY) {
      return c.json(
        { error: "forbidden: credential is scoped to another organization" },
        403,
      );
    }

    const term = (c.req.query("q") ?? "").trim();
    if (!term) {
      return c.json({ items: [] as ProjectSearchHit[] });
    }
    /** Same cap as `GLOBAL_SEARCH`'s `InputSchema.query`, for the same reason:
     *  `%term%` is un-indexable, this runs it across every member org, and the
     *  refill loop re-runs it per page. Reject rather than truncate — a
     *  silently shortened search answers a question nobody asked. */
    if (term.length > MAX_TERM_LENGTH) {
      return c.json({ error: "query too long" }, 400);
    }

    const requested = Number.parseInt(c.req.query("limit") ?? "", 10);
    const limit =
      Number.isFinite(requested) && requested > 0
        ? Math.min(requested, MAX_LIMIT)
        : DEFAULT_LIMIT;

    const dropSsoBlockedOrgs = createSsoGate(ctx, userId);
    const pageSize = limit + FILTER_HEADROOM;
    const hits: ProjectSearchHit[] = [];

    for (let page = 0; page < MAX_PAGES && hits.length < limit; page++) {
      const matches = await ctx.storage.virtualMcps.searchAcrossMemberships({
        userId,
        term,
        limit: pageSize,
        offset: page * pageSize,
        organizationId: fence,
      });

      const visible: ProjectSearchHit[] = matches
        .filter((match) => !isPlumbing(match))
        .filter(
          (match) => !isOrgArchived({ metadata: match.organization_metadata }),
        )
        .map((match) => ({
          id: match.id,
          title: match.title,
          icon: match.icon,
          orgId: match.organization_id,
          orgName: match.organization_name,
          orgSlug: match.organization_slug,
        }));

      hits.push(...(await dropSsoBlockedOrgs(visible)));

      // Short page: the query is exhausted, so paging on reads nothing.
      if (matches.length < pageSize) break;
    }

    return c.json({ items: hits.slice(0, limit) });
  });

  /**
   * `GET /api/_me/organizations/search?q=<term>&limit=<n>` Organizations the
   * caller belongs to whose name or slug matches `q`, across the whole
   * membership rather than the first page Better Auth's list returns.
   */
  app.get("/organizations/search", async (c) => {
    const ctx = c.get("studioContext");
    c.header("Cache-Control", "private, no-store");

    const userId = getUserId(ctx);
    if (!userId) {
      return c.json({ error: "Unauthorized" }, 401);
    }

    const fence = credentialOrganizationFence(ctx);
    if (fence === DENY) {
      return c.json(
        { error: "forbidden: credential is scoped to another organization" },
        403,
      );
    }

    const term = (c.req.query("q") ?? "").trim();
    if (!term) {
      return c.json({ items: [] as OrganizationSearchHit[] });
    }
    if (term.length > MAX_TERM_LENGTH) {
      return c.json({ error: "query too long" }, 400);
    }

    const requested = Number.parseInt(c.req.query("limit") ?? "", 10);
    const limit =
      Number.isFinite(requested) && requested > 0
        ? Math.min(requested, MAX_LIMIT)
        : DEFAULT_LIMIT;

    const dropSsoBlockedOrgs = createSsoGate(ctx, userId);
    const pageSize = limit + FILTER_HEADROOM;
    const hits: OrganizationSearchHit[] = [];

    for (let page = 0; page < MAX_PAGES && hits.length < limit; page++) {
      const matches = await ctx.storage.users.searchOrganizations({
        userId,
        term,
        limit: pageSize,
        offset: page * pageSize,
        organizationId: fence,
      });

      const visible = matches
        .filter((org) => !isOrgArchived(org))
        .map((org) => ({
          orgId: org.id,
          name: org.name,
          slug: org.slug,
          logo: org.logo,
        }));

      for (const { orgId, ...org } of await dropSsoBlockedOrgs(visible)) {
        hits.push({ id: orgId, ...org });
      }

      if (matches.length < pageSize) break;
    }

    return c.json({ items: hits.slice(0, limit) });
  });

  /**
   * `GET /api/_me/organizations` The organizations the caller belongs to, so
   * a client can find a slug before its first org-scoped call.
   *
   * `?include=access` adds, to each organization the caller is admitted to,
   * what the CMS gates read (`resolveCmsAccess`): `role`, `permissions`,
   * `projectScope`, `features`, `blocked` and `sites`, plus the caller's
   * `userId`. Archived organizations are left out of that answer, as the
   * gates refuse them.
   */
  app.get("/organizations", async (c) => {
    const ctx = c.get("studioContext");
    c.header("Cache-Control", "private, no-store");

    const userId = getUserId(ctx);
    if (!userId) {
      return c.json({ error: "Unauthorized" }, 401);
    }

    const fence = credentialOrganizationFence(ctx);
    if (fence === DENY) {
      return c.json(
        { error: "forbidden: credential is scoped to another organization" },
        403,
      );
    }

    const memberships = await ctx.boundAuth.organization.list();
    type Membership = (typeof memberships)[number];
    const organizations = memberships
      .filter((org: Membership) => fence === null || org.id === fence)
      .map((org: Membership) => ({
        orgId: org.id,
        slug: org.slug,
        name: org.name,
        logo: org.logo ?? null,
      }));
    const visible = await createSsoGate(ctx, userId)(organizations);

    if (c.req.query("include") === "access") {
      const subject = cmsAccessSubject(ctx, fence);
      if ("refused" in subject) return c.json(subject.refused, 403);
      const shown = new Set(visible.map((row) => row.orgId));
      const active = activeOrganizations(
        memberships.filter((org: Membership) => shown.has(org.id)),
      );
      if (active.length > MAX_ACCESS_ORGANIZATIONS) {
        return c.json(
          {
            error: `access is listed for up to ${MAX_ACCESS_ORGANIZATIONS} organizations; use /api/_me/cms-access?site=`,
            code: "too_many_organizations",
          },
          422,
        );
      }
      const access = await resolveCmsAccess(
        ctx,
        active.map((org: Membership) => org.id),
      );
      return c.json({
        ...cmsAccessEnvelope(ctx, subject.subject),
        organizations: active.flatMap((org: Membership) => {
          const found = access.get(org.id);
          return found
            ? [
                {
                  id: org.id,
                  slug: org.slug,
                  name: org.name,
                  logo: org.logo ?? null,
                  ...found,
                },
              ]
            : [];
        }),
      });
    }

    return c.json({
      organizations: visible.map(({ orgId, ...org }) => ({
        id: orgId,
        ...org,
      })),
    });
  });

  /**
   * `GET /api/_me/cms-access?site=<slug>` The caller's CMS access to one
   * site (`resolveCmsAccess`): the organization that owns it and the gates'
   * verdicts, or `access: null` where the gates answer `site_not_found`.
   */
  app.get("/cms-access", async (c) => {
    const ctx = c.get("studioContext");
    c.header("Cache-Control", "private, no-store");
    if (!getUserId(ctx)) return c.json({ error: "Unauthorized" }, 401);
    const fence = credentialOrganizationFence(ctx);
    if (fence === DENY) {
      return c.json(
        { error: "forbidden: credential is scoped to another organization" },
        403,
      );
    }
    const subject = cmsAccessSubject(ctx, fence);
    if ("refused" in subject) return c.json(subject.refused, 403);
    const site = c.req.query("site") ?? "";
    const notFound = () =>
      c.json({
        ...cmsAccessEnvelope(ctx, subject.subject),
        site,
        organization: null,
        access: null,
      });
    if (!isValidSiteSlug(site) || !ctx.db) return notFound();
    const row = await ctx.storage.orgSites.getBySlug(site);
    const organizationId = row?.organizationId ?? null;
    if (!organizationId || (fence !== null && fence !== organizationId)) {
      return notFound();
    }
    const org = await ctx.db
      .selectFrom("organization")
      .select(["id", "slug", "name", "metadata"])
      .where("id", "=", organizationId)
      .executeTakeFirst();
    if (!org || isOrgArchived(org)) return notFound();
    const [ssoAllowed] = await createSsoGate(
      ctx,
      subject.subject.userId,
    )([{ orgId: org.id }]);
    if (!ssoAllowed) return notFound();
    const found = (await resolveCmsAccess(ctx, [org.id], { site })).get(org.id);
    const access = found?.sites[site];
    if (!found || !access) return notFound();
    return c.json({
      ...cmsAccessEnvelope(ctx, subject.subject),
      site,
      organization: {
        id: org.id,
        slug: org.slug,
        name: org.name,
        role: found.role,
        cmsPlan: found.cmsPlan,
        blocked: found.blocked,
      },
      access,
    });
  });

  return app;
};
