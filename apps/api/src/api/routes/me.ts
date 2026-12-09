/**
 * User-scoped API — the caller's data across every org they belong to, and
 * the connect links that make them a member of one.
 */

import { Hono } from "hono";
import { z } from "zod";
import { isDecopilot, isStudioPackAgent } from "@decocms/shared/sdk";
import { isOrgArchived } from "@decocms/shared/organization/org-archived";
import { getApiKeyOrganizationBinding } from "../middleware/resolve-org-from-path";
import { ForbiddenError } from "@/core/access-control";
import { getUserId, type StudioContext } from "@/core/studio-context";
import { ChannelClaimNotProvisionalError } from "@/storage/channel-accounts";
import type { CrossOrgProjectMatch } from "@/storage/virtual";
import { checkClaimant, USED } from "@/tools/channel-accounts";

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

const channelClaimAcceptBodySchema = z.object({
  org: z.string().trim().min(1).max(200),
});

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

    return c.json({
      organizations: visible.map(({ orgId, ...org }) => ({
        id: orgId,
        ...org,
      })),
    });
  });

  /**
   * `POST /api/_me/channel-claims/:id/accept` `{ org }` Spend a channel
   * connect link (the `?claim=` of a connect-app or connect-repo link) for an
   * org the caller isn't a member of yet. Only an org Studio made for the
   * link's channel account, still held by its provisional user, can be
   * entered this way: the caller becomes its owner. Anything else is refused
   * and leaves the link unspent; a member spends it with
   * CHANNEL_ACCOUNT_CONNECT.
   */
  app.post("/channel-claims/:id/accept", async (c) => {
    const ctx = c.get("studioContext");
    c.header("Cache-Control", "private, no-store");

    const userId = ctx.auth.user?.id;
    if (!userId) return c.json({ error: "Unauthorized" }, 401);
    // As CHANNEL_ACCOUNT_CONNECT: the person in their browser, never a key.
    if (ctx.auth.method !== "session") {
      return c.json({ error: "Open the link signed in to Studio." }, 403);
    }
    const claimId = c.req.param("id");
    const input = channelClaimAcceptBodySchema.safeParse(
      await c.req.json().catch(() => null),
    );
    if (!input.success || claimId.length > 100) {
      return c.json({ error: "Invalid request" }, 400);
    }

    const org = await ctx.db
      .selectFrom("organization")
      .select(["id", "slug"])
      .where("slug", "=", input.data.org)
      .executeTakeFirst();
    // The claim must be of the org the link names.
    const claim =
      org && (await ctx.storage.channelAccounts.getClaim(org.id, claimId));
    if (!org || !claim) return c.json({ error: USED }, 409);

    try {
      await checkClaimant(ctx.storage.channelAccounts, claim, userId);
      const connected = await ctx.storage.channelAccounts.connect(
        org.id,
        claimId,
        userId,
        { onlyTakeover: true },
      );
      if (!connected) return c.json({ error: USED }, 409);
    } catch (error) {
      if (
        error instanceof ForbiddenError ||
        error instanceof ChannelClaimNotProvisionalError
      ) {
        return c.json({ error: error.message }, 403);
      }
      throw error;
    }
    ctx.invalidateMemberRole?.(userId, org.id);
    return c.json({ organization: { id: org.id, slug: org.slug } });
  });

  return app;
};
