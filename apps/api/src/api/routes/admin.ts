/**
 * Deployment Admin Routes
 *
 * Instance-level admin surface for operators (debugging a user's issue, fixing
 * org membership) — gated by `DEPLOYMENT_ADMIN_EMAILS` (a human's session) or
 * `DEPLOYMENT_ADMIN_TOKEN` (server-to-server, see `hasValidAdminToken`), not
 * by any per-org role. Every endpoint lives behind `requireDeploymentAdmin`,
 * and the raw Better Auth admin plugin (`/api/auth/admin/*`) is fenced off in `app.ts` so
 * a pushed `adminUserIds` id can't reach set-role / set-user-password / etc.
 * directly. The one exception the client hits directly is
 * `authClient.admin.stopImpersonating()`, which needs no admin permission.
 *
 * Impersonation and member-add are audited two ways: a durable stdout line
 * (captured in every deployment's logs — the self-hosts this surface targets
 * often run without PostHog) plus a PostHog event, the same way the org tools
 * capture privileged actions.
 *
 * Route: `ADMIN_API_PREFIX`/* (underscore keeps it out of the org-slug
 * namespace). The prefix is exported so the mount and the SSO-enforcement
 * exemption in app.ts share one source — see the constant below.
 */
import { timingSafeEqual } from "node:crypto";
import { Hono } from "hono";
import type { Context } from "hono";
import {
  ADMIN_PLUGIN_ROLES,
  auth,
  authOrganizationApi,
  getTrustedOrigins,
  grantDeploymentAdmin,
  isGrantedDeploymentAdmin,
} from "@/auth";
import { isAlreadyMemberError } from "@/auth/is-already-member-error";
import { BOT_MEMBER_ROLE, BOT_ROLE } from "@decocms/shared/auth/roles";
import { assignableAdminRole, ensureBotExtrasRole } from "@/auth/bot-role";
import { getDb } from "@/database";
import { installOrderIngestsForFlagsTurnedOn } from "@/monitoring/dbos-order-ingest-backfill";
import { getObjectStorageS3Service } from "@/object-storage/factory";
import { createBoundObjectStorage } from "@/object-storage/bound-object-storage";
import { ChannelsStorage } from "@/storage/channels";
import { OrganizationSettingsStorage } from "@/storage/organization-settings";
import { OrganizationNoticeStorage } from "@/storage/organization-notices";
import {
  OrgSiteConflictError,
  OrgSiteLinkError,
  OrgSiteStorage,
} from "@/storage/org-sites";
import { VirtualMCPStorage } from "@/storage/virtual";
import {
  backfillSiteClaims,
  decoSiteExists,
  type SiteClaimCandidate,
} from "@/hosted/claim-site";
import { projectSite } from "@/hosted/scope";
import { isBlocksV8Project } from "@decocms/shared/blocks-major";
import { OrgNoticeInputSchema } from "@decocms/shared/organization/notice";
import { isOrgArchived } from "@decocms/shared/organization/org-archived";
import { invalidateOrgNoticeCache } from "@/core/org-notice-gate";
import { isValidSiteSlug } from "@decocms/shared/site-slug";
import {
  flagsResponse,
  type OrgFlagsPatch,
  OrgFlagsPatchSchema,
} from "./admin-flags";
import { posthog } from "@/posthog";
import { getSettings } from "@/settings";
import type { Env } from "@/api/hono-env";
import { createAdminPromptRoutes } from "./admin-prompts";
import {
  authorizeProjectMetadataPatch,
  parseProjectMetadataPatch,
  listSiteProjects,
} from "./admin-project-metadata";

/**
 * Mount path for the deployment-admin surface. Single source of truth: app.ts
 * mounts the router here AND exempts this prefix from SSO enforcement. Matching
 * by prefix means any endpoint added under this router is automatically fenced
 * (the sub-app's `app.use("*", requireDeploymentAdmin)`) and SSO-exempt — no
 * second edit anywhere. Change the path here and both move together.
 */
export const ADMIN_API_PREFIX = "/api/_admin";

/**
 * Fence for the raw Better Auth admin plugin (`/api/auth/admin/*`), mounted in
 * app.ts BEFORE the catch-all auth handler. Every deployment-admin action goes
 * through `/api/_admin/*` (which calls `auth.api.*` in-process), so the only
 * admin-plugin endpoint the browser legitimately hits directly is
 * stop-impersonating (needs no admin permission). Leaving the rest reachable
 * would let any id pushed into deploymentAdminUserIds (see @/auth) call
 * set-role / set-user-password / ban-user etc. directly — a permanent,
 * restart-surviving escalation past the DEPLOYMENT_ADMIN_EMAILS allowlist.
 * 404 (not 403) so the surface isn't advertised.
 *
 * Lives here (not inline in app.ts) so the fence and the routes it protects
 * are one module: deleting or refactoring this file breaks the app.ts import
 * instead of silently leaving the raw surface open.
 */
export function fenceRawAdminSurface(
  c: Context<Env>,
  next: () => Promise<void>,
) {
  if (c.req.path === "/api/auth/admin/stop-impersonating") {
    return next();
  }
  return c.json({ error: "Not Found", path: c.req.path }, 404);
}

/**
 * CSRF defense-in-depth for the mutating admin routes. What actually blocks a
 * cross-site POST today is the session cookie's `SameSite=Lax` — better-auth's
 * default, configured nowhere near this file. If that ever changes (e.g.
 * `crossSubDomainCookies` forces `SameSite=None`), a page on any origin could
 * fire /impersonate with a logged-in admin's cookie. Browsers always send
 * `Origin` on cross-site POSTs, so rejecting untrusted origins closes that
 * hole; requests without an Origin header (curl, server-to-server) are not
 * CSRF and pass through to the session check.
 */
async function rejectUntrustedOrigin(
  c: Context<Env>,
  next: () => Promise<void>,
) {
  const method = c.req.method;
  if (method !== "GET" && method !== "HEAD") {
    const origin = c.req.header("origin");
    if (origin && !getTrustedOrigins().includes(origin)) {
      return c.json({ error: "Forbidden" }, 403);
    }
  }
  return next();
}

/**
 * Durable audit line for a privileged deployment-admin action. Impersonating a
 * user or granting org membership are the highest-blast-radius actions in the
 * product; stdout is the one sink present in every deployment (PostHog can be
 * unconfigured or sampled), so it's the non-negotiable trail.
 */
function auditAdminAction(action: string, props: Record<string, unknown>) {
  console.log("deployment_admin_action", { action, ...props });
}

/**
 * The REAL actor for audit purposes. Under impersonation the session user (and
 * studioContext.auth.user) is the impersonation TARGET — an admin impersonating
 * a fellow admin can reach every /api/_admin route, and attributing their
 * actions to the impersonated identity would defeat the audit trail. The
 * original admin's id lives in `session.impersonatedBy`.
 */
async function getAuditActor(
  c: Context<Env>,
): Promise<{ actorId?: string; impersonatedBy?: string }> {
  const session = await auth.api.getSession({ headers: c.req.raw.headers });
  return {
    actorId: c.get("studioContext").auth.user?.id,
    impersonatedBy: (
      session?.session as { impersonatedBy?: string } | undefined
    )?.impersonatedBy,
  };
}

/**
 * Overwrite an org's entire flags bag (raw-JSON editor "replace" mode). Unlike
 * the merge upsert, a key absent from `flags` is deleted, restoring "unset"
 * semantics. Insert-or-replace so it works before a settings row exists.
 */
async function replaceOrgFlags(
  db: ReturnType<typeof getDb>["db"],
  orgId: string,
  flags: OrgFlagsPatch,
): Promise<void> {
  const now = new Date().toISOString();
  const serialized = JSON.stringify(flags);
  await db
    .insertInto("organization_settings")
    .values({
      organizationId: orgId,
      flags: serialized,
      createdAt: now,
      updatedAt: now,
    })
    .onConflict((oc) =>
      oc.column("organizationId").doUpdateSet({
        flags: serialized,
        updatedAt: now,
      }),
    )
    .execute();
}

/**
 * Server-to-server credential for /api/_admin: the shared secret in
 * `DEPLOYMENT_ADMIN_TOKEN`, sent as `x-deployment-admin-token`. Exists because
 * every other credential this API issues (Studio JWT, API key) resolves to a
 * user with no email, and the email allowlist below is what gates this surface
 * — so an operator tool like ai-service had no way in but replaying a human's
 * browser cookie.
 *
 * Own header, not `Authorization: Bearer`, so the token never reaches
 * better-auth's API-key probe in context-factory (which would log a warn line
 * carrying its prefix on every call).
 *
 * Deliberately NOT accepted for /impersonate: that route mints a session on
 * behalf of a real admin and its audit trail is `session.impersonatedBy`,
 * which a header-only caller has no identity to fill. Everything else is
 * attributable through the route's own audit line.
 */
export function matchesAdminToken(
  provided: string | undefined,
  expected: string | undefined,
): boolean {
  if (!expected || !provided) return false;
  const a = Buffer.from(provided);
  const b = Buffer.from(expected);
  return a.length === b.length && timingSafeEqual(a, b);
}

const MEMBER_ADD_PATH = /^\/orgs\/[^/]+\/members$/;

/** Routes the shared admin token may reach: any GET, plus member-add. */
export function tokenAllowsRoute(method: string, path: string): boolean {
  if (method === "GET") return true;
  const rel = path.slice(ADMIN_API_PREFIX.length);
  return method === "POST" && MEMBER_ADD_PATH.test(rel);
}

function hasValidAdminToken(c: Context<Env>): boolean {
  return matchesAdminToken(
    c.req.header("x-deployment-admin-token"),
    getSettings().deploymentAdminToken,
  );
}

async function requireDeploymentAdmin(
  c: Context<Env>,
  next: () => Promise<void>,
) {
  if (tokenAllowsRoute(c.req.method, c.req.path) && hasValidAdminToken(c)) {
    return next();
  }

  const user = c.get("studioContext").auth.user;
  if (!user) {
    return c.json({ error: "Unauthorized" }, 401);
  }
  const email = user.email?.toLowerCase();
  if (!email || !getSettings().deploymentAdminEmails.includes(email)) {
    return c.json({ error: "Forbidden" }, 403);
  }
  if (!user.emailVerified) {
    // Allowlisted but unverified: distinct code so the operator knows to
    // verify their email, not that they're missing from the allowlist.
    // Checked AFTER the allowlist so a random (typically unverified) signup
    // gets the plain 403, not a misleading "verify your email" hint.
    return c.json({ error: "email_not_verified" }, 401);
  }
  grantDeploymentAdmin(user.id);
  return next();
}

export function createAdminRoutes(): Hono<Env> {
  const app = new Hono<Env>();

  app.use("*", rejectUntrustedOrigin);
  app.use("*", requireDeploymentAdmin);

  // The middleware IS the check — the UI gate just probes this.
  app.get("/me", (c) => {
    const email = c.get("studioContext").auth.user?.email;
    if (!email) return c.json({ error: "Unauthorized" }, 401);
    return c.json({ email });
  });

  app.get("/users", async (c) => {
    // Whitelist + clamp rather than forwarding c.req.query() raw: an omitted
    // `limit` otherwise makes better-auth return the entire user table, and the
    // raw passthrough couples this endpoint's contract to the plugin's schema.
    const searchValue = c.req.query("searchValue")?.trim();
    const requested = Number(c.req.query("limit"));
    const limit = Math.min(requested > 0 ? requested : 100, 100);
    const headers = c.req.raw.headers;

    // Project to the fields the dashboard renders instead of forwarding
    // better-auth's raw rows: the plugin payload carries admin-plugin columns
    // (role, banned, banReason, ...) this surface doesn't expose, and an
    // explicit projection keeps the wire contract stable across plugin bumps.
    const project = (u: {
      id: string;
      email: string;
      name?: string | null;
      image?: string | null;
      emailVerified: boolean;
      createdAt: Date;
    }) => ({
      id: u.id,
      email: u.email,
      name: u.name ?? null,
      image: u.image ?? null,
      emailVerified: u.emailVerified,
      createdAt: u.createdAt,
    });

    if (!searchValue) {
      const { users } = await auth.api.listUsers({
        query: { limit: String(limit) },
        headers,
      });
      return c.json({ users: users.map(project) });
    }

    // better-auth's listUsers searches ONE field per call (searchField), so a
    // single probe can't honor the UI's "email or name" search. Probe both and
    // merge (deduped by id, later wins) so the search does what it says.
    const [byEmail, byName] = await Promise.all([
      auth.api.listUsers({
        query: { limit: String(limit), searchValue, searchField: "email" },
        headers,
      }),
      auth.api.listUsers({
        query: { limit: String(limit), searchValue, searchField: "name" },
        headers,
      }),
    ]);
    const merged = new Map(
      [...byEmail.users, ...byName.users].map((u) => [u.id, u] as const),
    );
    const users = [...merged.values()].slice(0, limit).map(project);
    return c.json({ users });
  });

  app.post("/impersonate", async (c) => {
    const body = (await c.req.json().catch(() => ({}))) as {
      userId?: unknown;
    };
    const userId = typeof body.userId === "string" ? body.userId : "";
    if (!userId) {
      return c.json({ error: "userId is required" }, 400);
    }
    // The UI disables the button for the current user, but the server is the
    // trust boundary — self-impersonation would set impersonatedBy = self.
    if (userId === c.get("studioContext").auth.user?.id) {
      return c.json({ error: "Cannot impersonate yourself" }, 400);
    }

    // Impersonating while already impersonating would overwrite the signed
    // admin_session restore cookie with the CURRENT (impersonated) session,
    // stranding the original admin's path back. Stop first.
    const { impersonatedBy } = await getAuditActor(c);
    if (impersonatedBy) {
      return c.json(
        { error: "Already impersonating — stop impersonating first" },
        409,
      );
    }

    // Better Auth 1.4 refused to impersonate an admin (an admin role or an
    // id in adminUserIds) unless `allowImpersonatingAdmins`. 1.7 lets anyone
    // with the `impersonate-admins` permission do it, and every id in
    // adminUserIds holds every permission, so the rule is kept here.
    const target = await getDb()
      .db.selectFrom("user")
      .select("role")
      .where("id", "=", userId)
      .executeTakeFirst();
    const targetRoles = (target?.role ?? "").split(",").map((r) => r.trim());
    if (
      isGrantedDeploymentAdmin(userId) ||
      targetRoles.some((role) => ADMIN_PLUGIN_ROLES.includes(role))
    ) {
      return c.json({ error: "Admins can't be impersonated" }, 403);
    }

    // asResponse forwards the Set-Cookie headers (new session + admin_session
    // restore cookie) verbatim, and converts a thrown APIError into an error
    // Response instead of throwing — safe to return directly either way.
    const res = await auth.api.impersonateUser({
      body: { userId },
      headers: c.req.raw.headers,
      asResponse: true,
    });

    if (res.ok) {
      const actorId = c.get("studioContext").auth.user?.id;
      auditAdminAction("impersonate", {
        actor_user_id: actorId,
        target_user_id: userId,
      });
      posthog.capture({
        distinctId: actorId ?? userId,
        event: "deployment_admin_impersonated",
        properties: { actor_user_id: actorId, target_user_id: userId },
      });
    }

    return res;
  });

  app.get("/orgs", async (c) => {
    // Clamp + search, same shape as /users: every signup mints a personal org,
    // so the table is ~user-count. An unbounded load (plus a per-row dialog in
    // the UI) would degrade at a few thousand orgs.
    //
    // The count aggregates the whole member table before LIMIT — fine to
    // ~10^5 member rows; past that, switch to limit-first + LATERAL count and
    // add an index on member(organizationId).
    const search = c.req.query("search")?.trim();
    const requested = Number(c.req.query("limit"));
    const limit = Math.min(requested > 0 ? requested : 100, 100);
    const db = getDb().db;

    let query = db
      .selectFrom("organization")
      .leftJoin("member", "member.organizationId", "organization.id")
      .select([
        "organization.id as id",
        "organization.name as name",
        "organization.slug as slug",
        "organization.createdAt as createdAt",
        "organization.logo as logo",
        // Soft-delete lives in metadata.archived — surface it to badge the row.
        "organization.metadata as metadata",
      ])
      .select((eb) => eb.fn.count<string>("member.id").as("memberCount"));

    if (search) {
      // Parameterized by Kysely; `%`/`_` in the term just widen the match.
      query = query.where((eb) =>
        eb.or([
          eb("organization.name", "ilike", `%${search}%`),
          eb("organization.slug", "ilike", `%${search}%`),
        ]),
      );
    }

    const rows = await query
      .groupBy([
        "organization.id",
        "organization.name",
        "organization.slug",
        "organization.createdAt",
        "organization.logo",
        "organization.metadata",
      ])
      .orderBy("organization.createdAt", "desc")
      .limit(limit)
      .execute();

    // One extra query for the whole page: the notice badge is the reason an
    // operator opens this list during a billing sweep.
    const notices = await new OrganizationNoticeStorage(db).getActiveForOrgs(
      rows.map((row) => row.id),
    );

    return c.json({
      organizations: rows.map(({ metadata, ...row }) => ({
        ...row,
        memberCount: Number(row.memberCount || 0),
        notice: notices.get(row.id) ?? null,
        archived: isOrgArchived({ metadata }),
      })),
    });
  });

  // An org's logo as image bytes, for server-to-server callers holding the
  // admin token (deco Atlas shows a client's org logo as its account's). The
  // `logo` column usually points at the members-only /api/:org/files route
  // (see auth/hoist-org-logo.ts), which such a caller can't open.
  app.get("/orgs/:orgId/logo", async (c) => {
    const orgId = c.req.param("orgId");
    const org = await getDb()
      .db.selectFrom("organization")
      .select("logo")
      .where("id", "=", orgId)
      .executeTakeFirst();
    const logo = org?.logo;
    if (!logo) return c.json({ error: "No logo" }, 404);

    const image = (body: BodyInit | null, type: string) => {
      if (!type.startsWith("image/"))
        return c.json({ error: "The logo is not an image" }, 404);
      const headers = new Headers({
        "Content-Type": type,
        "Cache-Control": "private, max-age=3600",
        "X-Content-Type-Options": "nosniff",
      });
      // An SVG logo must not run script wherever it is served from.
      if (type.startsWith("image/svg"))
        headers.set(
          "Content-Security-Policy",
          "default-src 'none'; style-src 'unsafe-inline'",
        );
      return new Response(body, { headers });
    };

    // Inline (an SVG the hoister keeps as data:).
    const inline = /^data:([^;,]+);base64,(.+)$/s.exec(logo);
    if (inline) return image(Buffer.from(inline[2]!, "base64"), inline[1]!);

    // Hoisted to object storage: /api/<org>/files/<key> → that org's object.
    const key = /\/api\/[^/]+\/files\/(.+)$/.exec(
      logo.startsWith("http") ? new URL(logo).pathname : logo,
    )?.[1];
    const url = key
      ? await (async () => {
          const s3 = getObjectStorageS3Service();
          return s3
            ? createBoundObjectStorage(s3, orgId).presignedGetUrl(
                decodeURIComponent(key),
                300,
              )
            : null;
        })()
      : logo.startsWith("https://")
        ? logo
        : null;
    if (!url) return c.json({ error: "Logo not reachable" }, 404);
    const upstream = await fetch(url);
    if (!upstream.ok) return c.json({ error: "Logo not found" }, 404);
    return image(upstream.body, upstream.headers.get("content-type") ?? "");
  });

  app.post("/orgs/:orgId/members", async (c) => {
    const orgId = c.req.param("orgId");
    const body = (await c.req.json().catch(() => ({}))) as {
      email?: unknown;
      role?: unknown;
    };
    const email =
      typeof body.email === "string" ? body.email.trim().toLowerCase() : "";
    const role = assignableAdminRole(body.role, hasValidAdminToken(c));
    if (!email || !role) {
      return c.json({ error: "Valid email and role are required" }, 400);
    }

    const { db } = getDb();
    const user = await db
      .selectFrom("user")
      .select(["id"])
      .where("email", "=", email)
      .executeTakeFirst();
    if (!user) {
      return c.json(
        { error: "No user with that email — they must sign up first" },
        404,
      );
    }

    // The bot always joins with its org's `bot-extras` role beside `bot`.
    const memberRole = role === BOT_ROLE ? BOT_MEMBER_ROLE : role;
    if (role === BOT_ROLE) {
      const org = await db
        .selectFrom("organization")
        .select(["id"])
        .where("id", "=", orgId)
        .executeTakeFirst();
      if (!org) return c.json({ error: "Organization not found" }, 404);
      await ensureBotExtrasRole(db, orgId);
    }

    try {
      // Headerless: a trusted server-side call, same proven bypass used by
      // ensure-user-organization.ts. A bad orgId
      // throws an APIError that handleApiError maps to its real status.
      await authOrganizationApi.addMember({
        body: {
          userId: user.id,
          organizationId: orgId,
          role: memberRole,
        },
      });
    } catch (error) {
      if (isAlreadyMemberError(error)) {
        return c.json({ error: "User is already a member of this org" }, 409);
      }
      throw error;
    }

    // Unlike /impersonate (which 409s while impersonating), this route IS
    // reachable by an admin impersonating a fellow admin — attribute to the
    // real actor, not the impersonated identity.
    const { actorId: effectiveActorId, impersonatedBy } =
      await getAuditActor(c);
    const actorId = impersonatedBy ?? effectiveActorId;
    auditAdminAction("member_add", {
      actor_user_id: actorId,
      ...(impersonatedBy ? { impersonated_user_id: effectiveActorId } : {}),
      organization_id: orgId,
      added_user_id: user.id,
      role: memberRole,
    });
    posthog.capture({
      distinctId: actorId ?? user.id,
      event: "deployment_admin_member_added",
      groups: { organization: orgId },
      properties: {
        actor_user_id: actorId,
        organization_id: orgId,
        added_user_id: user.id,
        role: memberRole,
      },
    });

    return c.json({ ok: true });
  });

  // Feature-flag editor over `organization_settings.flags`; OrgFlagsSchema is the source of truth.
  app.get("/orgs/:orgId/flags", async (c) => {
    const orgId = c.req.param("orgId");
    const db = getDb().db;
    const org = await db
      .selectFrom("organization")
      .select("id")
      .where("id", "=", orgId)
      .executeTakeFirst();
    if (!org) {
      return c.json({ error: "Organization not found" }, 404);
    }
    const settings = await new OrganizationSettingsStorage(db).get(orgId);
    return c.json(flagsResponse(settings?.flags ?? null));
  });

  app.put("/orgs/:orgId/flags", async (c) => {
    const orgId = c.req.param("orgId");
    const raw = await c.req.json().catch(() => null);
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
      return c.json({ error: "Invalid body" }, 400);
    }
    const body = raw as { flags?: unknown; mode?: unknown };
    // "replace" overwrites the whole bag (raw-JSON editor); "merge" (default) keeps omitted keys.
    if (
      body.mode !== undefined &&
      body.mode !== "merge" &&
      body.mode !== "replace"
    ) {
      return c.json({ error: "Invalid mode" }, 400);
    }
    const mode = body.mode === "replace" ? "replace" : "merge";
    const parsed = OrgFlagsPatchSchema.safeParse(body.flags ?? {});
    if (!parsed.success) {
      return c.json(
        { error: "Invalid flags", issues: parsed.error.issues },
        400,
      );
    }

    const db = getDb().db;
    const org = await db
      .selectFrom("organization")
      .select("id")
      .where("id", "=", orgId)
      .executeTakeFirst();
    if (!org) {
      return c.json({ error: "Organization not found" }, 404);
    }

    const before = await new OrganizationSettingsStorage(db).get(orgId);
    if (mode === "replace") {
      await replaceOrgFlags(db, orgId, parsed.data);
    } else {
      // Shallow jsonb merge (`coalesce(flags,'{}') || $new`).
      await new OrganizationSettingsStorage(db).upsert(orgId, {
        flags: parsed.data,
      });
    }
    const settings = await new OrganizationSettingsStorage(db).get(orgId);
    // As ORGANIZATION_SETTINGS_UPDATE does: this editor is the other way the flag turns on.
    await installOrderIngestsForFlagsTurnedOn(
      orgId,
      before?.flags,
      settings?.flags,
    );

    // Same real-actor attribution as member_add (reachable while impersonating).
    const { actorId: effectiveActorId, impersonatedBy } =
      await getAuditActor(c);
    const actorId = impersonatedBy ?? effectiveActorId;
    auditAdminAction("org_flags_update", {
      actor_user_id: actorId,
      ...(impersonatedBy ? { impersonated_user_id: effectiveActorId } : {}),
      organization_id: orgId,
      mode,
      flags: parsed.data,
    });
    posthog.capture({
      distinctId: actorId ?? orgId,
      event: "deployment_admin_org_flags_updated",
      groups: { organization: orgId },
      properties: {
        actor_user_id: actorId,
        organization_id: orgId,
        mode,
        flags: parsed.data,
      },
    });

    return c.json(flagsResponse(settings?.flags ?? null));
  });

  // Channels: which of an org's connections the hub forwarder copies into.
  // Linking is the operator's call, never the org's: an org naming a hub
  // account id in a connection gets nothing until an admin links it here.
  app.get("/orgs/:orgId/channels/connections", async (c) => {
    const orgId = c.req.param("orgId");
    return c.json({
      connections: await new ChannelsStorage(getDb().db).listAdminConnections(
        orgId,
      ),
    });
  });

  app.put(
    "/orgs/:orgId/channels/connections/:connectionId/hub-link",
    async (c) => {
      const orgId = c.req.param("orgId");
      const connectionId = c.req.param("connectionId");
      const raw = await c.req.json().catch(() => null);
      const linked =
        raw && typeof raw === "object" && !Array.isArray(raw)
          ? (raw as { linked?: unknown }).linked
          : undefined;
      if (typeof linked !== "boolean") {
        return c.json({ error: "Body must be { linked: boolean }" }, 400);
      }
      const { actorId: effectiveActorId, impersonatedBy } =
        await getAuditActor(c);
      const actorId = impersonatedBy ?? effectiveActorId;
      const updated = await new ChannelsStorage(getDb().db).setSourceLink(
        orgId,
        connectionId,
        linked ? (actorId ?? "deployment-admin") : null,
      );
      if (updated === "not_found") {
        return c.json({ error: "Channel connection not found" }, 404);
      }
      if (updated === "native") {
        return c.json(
          {
            error:
              "Studio links this connection itself: it reads the source with the organization's own credential, not through the hub.",
          },
          409,
        );
      }
      if (updated === "taken") {
        return c.json(
          {
            error:
              "Another organization's connection to this account is linked: unlink it there first.",
          },
          409,
        );
      }
      auditAdminAction("channels_hub_link", {
        actor_user_id: actorId,
        ...(impersonatedBy ? { impersonated_user_id: effectiveActorId } : {}),
        organization_id: orgId,
        connection_id: connectionId,
        linked,
      });
      posthog.capture({
        distinctId: actorId ?? orgId,
        event: "deployment_admin_channels_hub_link",
        groups: { organization: orgId },
        properties: {
          actor_user_id: actorId,
          organization_id: orgId,
          connection_id: connectionId,
          linked,
        },
      });
      return c.json({ linked });
    },
  );

  // Site ownership (org_sites): which org owns a globally-unique slug, the gate behind Hosting/E2E/Analytics/Monitor.
  app.get("/orgs/:orgId/sites", async (c) => {
    const orgId = c.req.param("orgId");
    const db = getDb().db;
    const org = await db
      .selectFrom("organization")
      .select("id")
      .where("id", "=", orgId)
      .executeTakeFirst();
    if (!org) {
      return c.json({ error: "Organization not found" }, 404);
    }
    const sites = await new OrgSiteStorage(db).listByOrg(orgId);
    return c.json({ sites });
  });

  app.post("/orgs/:orgId/sites", async (c) => {
    const orgId = c.req.param("orgId");
    const raw = await c.req.json().catch(() => null);
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
      return c.json({ error: "Invalid body" }, 400);
    }
    const body = raw as { slug?: unknown; reassign?: unknown };
    const slug = typeof body.slug === "string" ? body.slug.trim() : "";
    if (!isValidSiteSlug(slug)) {
      return c.json({ error: "Invalid site slug" }, 400);
    }
    const reassign = body.reassign === true;

    const db = getDb().db;
    const org = await db
      .selectFrom("organization")
      .select("id")
      .where("id", "=", orgId)
      .executeTakeFirst();
    if (!org) {
      return c.json({ error: "Organization not found" }, 404);
    }

    const { actorId: effectiveActorId, impersonatedBy } =
      await getAuditActor(c);
    const actorId = impersonatedBy ?? effectiveActorId;
    if (!actorId) {
      return c.json({ error: "Unauthorized" }, 401);
    }
    const storage = new OrgSiteStorage(db);

    const audit = (action: string, extra: Record<string, unknown>) => {
      auditAdminAction(action, {
        actor_user_id: actorId,
        ...(impersonatedBy ? { impersonated_user_id: effectiveActorId } : {}),
        organization_id: orgId,
        slug,
        ...extra,
      });
      posthog.capture({
        distinctId: actorId,
        event: `deployment_admin_${action}`,
        groups: { organization: orgId },
        properties: { actor_user_id: actorId, organization_id: orgId, slug },
      });
    };

    try {
      const site = await storage.claimSite({
        slug,
        organizationId: orgId,
        source: "manual",
        by: actorId,
      });
      audit("org_site_claim", {});
      return c.json({ site });
    } catch (error) {
      if (error instanceof OrgSiteLinkError) {
        return c.json({ error: error.code, message: error.message }, 409);
      }
      if (!(error instanceof OrgSiteConflictError)) throw error;
      // Owned by another org: refuse unless the caller explicitly confirms the move.
      if (!reassign) {
        const [owner, row] = await Promise.all([
          db
            .selectFrom("organization")
            .select(["name", "slug"])
            .where("id", "=", error.ownerOrganizationId)
            .executeTakeFirst(),
          storage.getBySlug(slug),
        ]);
        return c.json(
          {
            error: "owned_by_other_org",
            ownerOrganizationId: error.ownerOrganizationId,
            ownerOrganizationName: owner?.name ?? null,
            ownerOrganizationSlug: owner?.slug ?? null,
            // A slug a project has used is never moved (its tokens live on).
            reassignable: !row?.linkedAt,
          },
          409,
        );
      }
      let site: Awaited<ReturnType<typeof storage.reassignSite>>;
      try {
        site = await storage.reassignSite({
          slug,
          organizationId: orgId,
          source: "manual",
          by: actorId,
        });
      } catch (reassignError) {
        if (!(reassignError instanceof OrgSiteLinkError)) throw reassignError;
        return c.json(
          { error: reassignError.code, message: reassignError.message },
          409,
        );
      }
      audit("org_site_reassign", {
        from_organization_id: error.ownerOrganizationId,
      });
      return c.json({ site, reassignedFrom: error.ownerOrganizationId });
    }
  });

  app.delete("/orgs/:orgId/sites/:slug", async (c) => {
    const orgId = c.req.param("orgId");
    const slug = c.req.param("slug");
    const db = getDb().db;
    const org = await db
      .selectFrom("organization")
      .select("id")
      .where("id", "=", orgId)
      .executeTakeFirst();
    if (!org) {
      return c.json({ error: "Organization not found" }, 404);
    }

    const { actorId: effectiveActorId, impersonatedBy } =
      await getAuditActor(c);
    const actorId = impersonatedBy ?? effectiveActorId;
    if (!actorId) {
      return c.json({ error: "Unauthorized" }, 401);
    }

    let released: boolean;
    try {
      released = await new OrgSiteStorage(db).releaseSite(slug, orgId);
    } catch (error) {
      if (!(error instanceof OrgSiteLinkError)) throw error;
      return c.json({ error: error.code, message: error.message }, 409);
    }
    if (!released) {
      return c.json({ error: "Site not found for this organization" }, 404);
    }
    const clearedAnalyticsOverrides = await new VirtualMCPStorage(
      db,
    ).clearAnalyticsSiteSlugReferences(orgId, slug);

    auditAdminAction("org_site_release", {
      actor_user_id: actorId,
      ...(impersonatedBy ? { impersonated_user_id: effectiveActorId } : {}),
      organization_id: orgId,
      slug,
      cleared_analytics_overrides: clearedAnalyticsOverrides,
    });
    posthog.capture({
      distinctId: actorId ?? orgId,
      event: "deployment_admin_org_site_release",
      groups: { organization: orgId },
      properties: { actor_user_id: actorId, organization_id: orgId, slug },
    });

    return c.json({ ok: true });
  });

  // Site projects and the metadata keys `ADMIN_PROJECT_METADATA_FIELDS` allows editing.
  app.get("/orgs/:orgId/projects", async (c) => {
    const orgId = c.req.param("orgId");
    const db = getDb().db;
    const org = await db
      .selectFrom("organization")
      .select("id")
      .where("id", "=", orgId)
      .executeTakeFirst();
    if (!org) {
      return c.json({ error: "Organization not found" }, 404);
    }
    const [virtualMcps, sites] = await Promise.all([
      new VirtualMCPStorage(db).list(orgId),
      new OrgSiteStorage(db).listByOrg(orgId),
    ]);
    const projects = listSiteProjects(
      virtualMcps,
      new Map(sites.map((site) => [site.slug, site.projectId])),
    );
    return c.json({ projects });
  });

  app.patch("/orgs/:orgId/projects/:projectId/metadata", async (c) => {
    const orgId = c.req.param("orgId");
    const projectId = c.req.param("projectId");
    const patch = parseProjectMetadataPatch(
      await c.req.json().catch(() => null),
    );
    if (!patch) {
      return c.json({ error: "Invalid metadata patch" }, 400);
    }

    const db = getDb().db;
    const org = await db
      .selectFrom("organization")
      .select("id")
      .where("id", "=", orgId)
      .executeTakeFirst();
    if (!org) {
      return c.json({ error: "Organization not found" }, 404);
    }

    const { actorId: effectiveActorId, impersonatedBy } =
      await getAuditActor(c);
    const actorId = impersonatedBy ?? effectiveActorId;
    if (!actorId) {
      return c.json({ error: "Unauthorized" }, 401);
    }

    const orgSites = new OrgSiteStorage(db);
    const denied = await authorizeProjectMetadataPatch(patch, {
      isSiteOwned: (slug) => orgSites.isOwnedBy(slug, orgId),
    });
    if (denied) {
      return c.json({ error: denied }, 400);
    }

    const updated = await new VirtualMCPStorage(db).patchMetadata({
      id: projectId,
      organizationId: orgId,
      set: patch.set,
      unset: patch.unset,
      by: actorId,
    });
    if (!updated) {
      return c.json({ error: "Project not found for this organization" }, 404);
    }

    auditAdminAction("project_metadata_update", {
      actor_user_id: actorId,
      ...(impersonatedBy ? { impersonated_user_id: effectiveActorId } : {}),
      organization_id: orgId,
      project_id: projectId,
      set: patch.set,
      unset: patch.unset,
    });
    posthog.capture({
      distinctId: actorId,
      event: "deployment_admin_project_metadata_updated",
      groups: { organization: orgId },
      properties: {
        actor_user_id: actorId,
        organization_id: orgId,
        project_id: projectId,
        set: patch.set,
        unset: patch.unset,
      },
    });

    return c.json({ set: patch.set, unset: patch.unset });
  });

  // Billing notice pinned on an org: a `warn` banner, or a `block` that takes
  // the org's UI and control-plane writes away until it is resolved.
  app.get("/orgs/:orgId/notice", async (c) => {
    const orgId = c.req.param("orgId");
    const db = getDb().db;
    const org = await db
      .selectFrom("organization")
      .select("id")
      .where("id", "=", orgId)
      .executeTakeFirst();
    if (!org) {
      return c.json({ error: "Organization not found" }, 404);
    }
    const notice = await new OrganizationNoticeStorage(db).getActive(orgId);
    return c.json({ notice });
  });

  app.put("/orgs/:orgId/notice", async (c) => {
    const orgId = c.req.param("orgId");
    const raw = await c.req.json().catch(() => null);
    const parsed = OrgNoticeInputSchema.safeParse(raw);
    if (!parsed.success) {
      return c.json(
        { error: "Invalid notice", issues: parsed.error.issues },
        400,
      );
    }

    const db = getDb().db;
    const org = await db
      .selectFrom("organization")
      .select("id")
      .where("id", "=", orgId)
      .executeTakeFirst();
    if (!org) {
      return c.json({ error: "Organization not found" }, 404);
    }

    const { actorId: effectiveActorId, impersonatedBy } =
      await getAuditActor(c);
    const actorId = impersonatedBy ?? effectiveActorId;
    if (!actorId) {
      return c.json({ error: "Unauthorized" }, 401);
    }

    const notice = await new OrganizationNoticeStorage(db).setActive({
      organizationId: orgId,
      notice: parsed.data,
      by: actorId,
    });
    invalidateOrgNoticeCache(orgId);

    auditAdminAction("org_notice_set", {
      actor_user_id: actorId,
      ...(impersonatedBy ? { impersonated_user_id: effectiveActorId } : {}),
      organization_id: orgId,
      severity: notice.severity,
    });
    posthog.capture({
      distinctId: actorId,
      event: "deployment_admin_org_notice_set",
      groups: { organization: orgId },
      properties: {
        actor_user_id: actorId,
        organization_id: orgId,
        severity: notice.severity,
      },
    });

    return c.json({ notice });
  });

  app.delete("/orgs/:orgId/notice", async (c) => {
    const orgId = c.req.param("orgId");
    const db = getDb().db;
    const { actorId: effectiveActorId, impersonatedBy } =
      await getAuditActor(c);
    const actorId = impersonatedBy ?? effectiveActorId;
    if (!actorId) {
      return c.json({ error: "Unauthorized" }, 401);
    }

    const resolved = await new OrganizationNoticeStorage(db).resolveActive({
      organizationId: orgId,
      by: actorId,
    });
    if (!resolved) {
      return c.json({ error: "No active notice for this organization" }, 404);
    }
    invalidateOrgNoticeCache(orgId);

    auditAdminAction("org_notice_resolve", {
      actor_user_id: actorId,
      ...(impersonatedBy ? { impersonated_user_id: effectiveActorId } : {}),
      organization_id: orgId,
    });
    posthog.capture({
      distinctId: actorId,
      event: "deployment_admin_org_notice_resolved",
      groups: { organization: orgId },
      properties: { actor_user_id: actorId, organization_id: orgId },
    });

    return c.json({ ok: true });
  });

  /**
   * Links every existing Blocks v8 project (its "Blocks v8 site" switch
   * on, `isBlocksV8Project`) to the site it names
   * (`metadata.siteSlug`) in `org_sites`, as project creation now does,
   * claiming a free slug for its org first. Safe to re-run; never takes a
   * slug another org, project or deco.cx has, nor a deleted org's (reported
   * as `refused`), and links nobody to a slug several orgs' or projects name
   * (`ambiguous`). A dry run unless the body says `{"dryRun": false}`. A real
   * run also gives each linked project its site's managed asset config
   * (Studio's S3). Reads no repository.
   */
  app.post("/hosted/site-claims/backfill", async (c) => {
    const raw = (await c.req.json().catch(() => ({}))) as {
      dryRun?: unknown;
    } | null;
    const dryRun = raw?.dryRun !== false;
    const { actorId: effectiveActorId, impersonatedBy } =
      await getAuditActor(c);
    const actorId = impersonatedBy ?? effectiveActorId;
    if (!actorId) {
      return c.json({ error: "Unauthorized" }, 401);
    }
    const db = getDb().db;
    const ctx = c.var.studioContext;
    const rows = await db
      .selectFrom("connections")
      .innerJoin(
        "organization",
        "organization.id",
        "connections.organization_id",
      )
      .select([
        "connections.id as id",
        "connections.organization_id as organizationId",
        "connections.metadata as metadata",
      ])
      .where("connections.connection_type", "=", "VIRTUAL")
      .orderBy("connections.created_at", "asc")
      .execute();
    const candidates: SiteClaimCandidate[] = [];
    for (const row of rows) {
      let metadata: Record<string, unknown> | null = null;
      try {
        metadata =
          typeof row.metadata === "string"
            ? (JSON.parse(row.metadata) as Record<string, unknown>)
            : (row.metadata as Record<string, unknown> | null);
      } catch {
        continue;
      }
      const slug = projectSite(metadata);
      if (!slug) continue;
      candidates.push({
        organizationId: row.organizationId,
        projectId: row.id,
        slug,
      });
    }
    const projects = new VirtualMCPStorage(db);
    const report = await backfillSiteClaims({
      orgSites: new OrgSiteStorage(db),
      isDecoSite: decoSiteExists,
      candidates,
      // A linked project's managed asset config (Studio's S3), as at create.
      fileConfigs: ctx.storage.orgFileConfigs,
      by: actorId,
      dryRun,
      isV8: async ({ organizationId, projectId }) => {
        const [project] = await projects.listByIds(organizationId, [projectId]);
        return isBlocksV8Project(
          (project?.metadata ?? null) as Record<string, unknown> | null,
        );
      },
    });
    auditAdminAction("hosted_site_claims_backfill", {
      actor_user_id: actorId,
      ...(impersonatedBy ? { impersonated_user_id: effectiveActorId } : {}),
      dry_run: dryRun,
      linked: report.linked.length,
      refused: report.refused.length,
      ambiguous: report.ambiguous.length,
      errors: report.errors.length,
      asset_config_errors: report.assetConfigErrors.length,
    });
    return c.json(report);
  });

  // The agent-prompt editor (reads/writes decocms/studio over GitHub) — its own
  // module, mounted here so it inherits this router's admin fence.
  app.route("/", createAdminPromptRoutes());

  return app;
}
