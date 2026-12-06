/**
 * The caller's CMS access, as verdicts the CMS gates (`gates` in
 * api/routes/cms.ts, §4.1) would give, so an editor can answer those gates
 * between reads of this document. Each site carries, per operation (read,
 * write, site-token issue), whether it is allowed and else the gate's code,
 * in the gates' order:
 *
 *   project_not_allowed  the site's project is outside the role's scope
 *   forbidden            `ctx.access` refuses the operation's `CMS_*`
 *   feature_not_in_plan  the plan answered without `cms` (no answer allows)
 *   org_blocked          a `block` notice is live (writes and issue only)
 *
 * A site that is not listed answers `site_not_found`. Every value comes from
 * the gates' own helpers over batched reads (one membership, one site, one
 * notice and one role query for all organizations); the plan is read once per
 * organization that owns a site. Each organization is computed from its own
 * inputs: nothing here binds the request context to an organization.
 */

import { mapBounded } from "@decocms/shared/std";
import {
  getProjectScope,
  isProjectAllowed,
  unionProjectScopes,
} from "@decocms/shared/auth/project-scope";
import { hasAdminRole, rolesOf } from "@decocms/shared/auth/roles";
import { resolvePreviewServerUrl } from "@decocms/shared/deco-site-production-url";
import {
  CMS_PERMISSIONS,
  type CmsPermission,
} from "@decocms/shared/tools/registry-metadata";
import { AccessControl } from "@/core/access-control";
import {
  fetchRolePermissionsForOrgs,
  rolePermissionKey,
} from "@/core/context-factory";
import { orgFeatureAnswer } from "@/core/plan-feature-gate";
import type { StudioContext } from "@/core/studio-context";
import { OrganizationNoticeStorage } from "@/storage/organization-notices";
import type { OrgSiteWithProject, Permission } from "@/storage/types";

export type CmsOperation = "read" | "write" | "issueSiteToken";

export type CmsDenyCode =
  | "project_not_allowed"
  | "forbidden"
  | "feature_not_in_plan"
  | "org_blocked";

/** `unknown`: not read (no site) or the gateway had no answer (the gates allow). */
export type CmsPlan = "yes" | "no" | "unknown";

export interface CmsSiteAccess {
  allowed: Record<CmsOperation, boolean>;
  deny: Record<CmsOperation, CmsDenyCode | null>;
  /**
   * The site's project, only when the caller may read the site and the
   * project is the organization's.
   */
  project: {
    id: string;
    title: string;
    /** The origin drafts preview on (`resolvePreviewServerUrl`), or null. */
    previewOrigin: string | null;
    /** The origin of `metadata.previewServerUrl` alone, or null. */
    previewServerOrigin: string | null;
    /** The origin of `metadata.productionUrl` alone, or null. */
    productionOrigin: string | null;
    blocksV8: boolean;
    fastPreviewInPlace: boolean;
    assetStorageConfigId: string | null;
  } | null;
}

export interface CmsOrganizationAccess {
  /** The caller's membership role (Better Auth's comma-joined value). */
  role: string;
  cmsPlan: CmsPlan;
  /** A `block` notice is live: writes and site-token issue are refused. */
  blocked: boolean;
  /** The organization's sites, by slug. */
  sites: Record<string, CmsSiteAccess>;
  /**
   * Of `CmsAccessOptions.permissions`, the ones this credential holds in the
   * organization (`ctx.access.can`, the CMS keys' rule); only when asked.
   */
  permissions?: string[];
}

const PERMISSION_OF: Record<CmsOperation, CmsPermission> = {
  read: CMS_PERMISSIONS.read,
  write: CMS_PERMISSIONS.write,
  issueSiteToken: CMS_PERMISSIONS.issueSiteToken,
};

/** Bounds the gateway reads for a caller in many organizations with sites. */
const PLAN_READ_CONCURRENCY = 8;

export interface CmsAccessOptions {
  /** Only this site (the per-site answer). */
  site?: string;
  /** The plan's answer (tests pass one). */
  cmsPlan?: (ctx: StudioContext, organizationId: string) => Promise<CmsPlan>;
  /** More resource keys to decide per organization, as the CMS keys are. */
  permissions?: readonly string[];
  /** Read at most this many sites (slug order) over all the organizations. */
  siteLimit?: number;
}

async function readCmsPlan(
  ctx: StudioContext,
  organizationId: string,
): Promise<CmsPlan> {
  const answer = await orgFeatureAnswer(ctx, organizationId, "cms");
  return answer === null ? "unknown" : answer ? "yes" : "no";
}

/**
 * The project scope of a member with `role`, as `resolveCallerProjectScope`
 * decides it once the gates bind the organization: API keys and admins are
 * not scoped; the permission map resolved at auth time for this organization
 * wins; otherwise the union of the stored statements of each role.
 */
export function memberProjectScope(input: {
  apiKey: boolean;
  role: string;
  authPermissions: Permission | null;
  rolePermissions: (role: string) => Permission | undefined;
}): string[] | null {
  if (input.apiKey) return null;
  if (!input.role || hasAdminRole(input.role)) return null;
  if (input.authPermissions) return getProjectScope(input.authPermissions);
  return unionProjectScopes(
    rolesOf(input.role).map((one) =>
      getProjectScope(input.rolePermissions(one)),
    ),
  );
}

function text(value: unknown): string | null {
  return typeof value === "string" && value.trim() ? value.trim() : null;
}

function originOf(url: string | null): string | null {
  if (!url) return null;
  try {
    const parsed = new URL(url);
    return parsed.protocol === "https:" || parsed.protocol === "http:"
      ? parsed.origin
      : null;
  } catch {
    return null;
  }
}

/** One site's verdicts, in the gates' order, from the organization's inputs. */
export function siteVerdict(input: {
  row: OrgSiteWithProject;
  scope: string[] | null;
  granted: ReadonlySet<CmsPermission>;
  cmsPlan: CmsPlan;
  blocked: boolean;
}): CmsSiteAccess {
  const { row } = input;
  const outOfScope =
    row.projectId !== null && !isProjectAllowed(input.scope, row.projectId);
  const deny = (operation: CmsOperation): CmsDenyCode | null => {
    if (outOfScope) return "project_not_allowed";
    if (!input.granted.has(PERMISSION_OF[operation])) return "forbidden";
    if (input.cmsPlan === "no") return "feature_not_in_plan";
    if (operation !== "read" && input.blocked) return "org_blocked";
    return null;
  };
  const denied = {
    read: deny("read"),
    write: deny("write"),
    issueSiteToken: deny("issueSiteToken"),
  };
  const metadata = row.project?.metadata ?? {};
  return {
    allowed: {
      read: denied.read === null,
      write: denied.write === null,
      issueSiteToken: denied.issueSiteToken === null,
    },
    deny: denied,
    project:
      denied.read === null && row.project
        ? {
            id: row.project.id,
            title: row.project.title,
            previewOrigin: originOf(
              resolvePreviewServerUrl({
                previewServerUrl: text(metadata.previewServerUrl),
                productionUrl: text(metadata.productionUrl),
              }),
            ),
            previewServerOrigin: originOf(text(metadata.previewServerUrl)),
            productionOrigin: originOf(text(metadata.productionUrl)),
            blocksV8: metadata.blocksV8 === true,
            fastPreviewInPlace: metadata.fastPreviewInPlace === true,
            assetStorageConfigId: text(metadata.assetStorageConfigId),
          }
        : null,
  };
}

/**
 * The access of `ctx`'s user to each of `organizationIds` the user is a
 * member of. An organization without a membership row is left out (the
 * gates would not admit the caller). The caller has already applied the
 * credential's organization fence, SSO and the archived filter.
 */
export async function resolveCmsAccess(
  ctx: StudioContext,
  organizationIds: string[],
  options: CmsAccessOptions = {},
): Promise<Map<string, CmsOrganizationAccess>> {
  const userId = ctx.auth.user?.id;
  const db = ctx.db;
  const out = new Map<string, CmsOrganizationAccess>();
  if (!userId || !db || organizationIds.length === 0) return out;

  const [members, siteRows, notices] = await Promise.all([
    db
      .selectFrom("member")
      .select(["organizationId", "role"])
      .where("userId", "=", userId)
      .where("organizationId", "in", organizationIds)
      .execute(),
    ctx.storage.orgSites.listWithProjects(
      organizationIds,
      options.site,
      options.siteLimit,
    ),
    new OrganizationNoticeStorage(db).getActiveForOrgs(organizationIds),
  ]);
  const roles = new Map(members.map((m) => [m.organizationId, m.role]));
  const admitted = organizationIds.filter((id) => roles.has(id));

  const apiKey = !!ctx.auth.apiKey;
  const stored = apiKey
    ? new Map<string, Permission>()
    : await fetchRolePermissionsForOrgs(
        db,
        admitted.flatMap((organizationId) =>
          rolesOf(roles.get(organizationId)).map((role) => ({
            organizationId,
            role,
          })),
        ),
      );

  const sitesByOrg = new Map<string, OrgSiteWithProject[]>();
  for (const row of siteRows) {
    const list = sitesByOrg.get(row.organizationId) ?? [];
    list.push(row);
    sitesByOrg.set(row.organizationId, list);
  }

  const cmsPlan = options.cmsPlan ?? readCmsPlan;
  const withSites = admitted.filter((id) => sitesByOrg.has(id));
  const plans = new Map(
    await mapBounded(
      withSites,
      PLAN_READ_CONCURRENCY,
      async (id) => [id, await cmsPlan(ctx, id)] as const,
    ),
  );

  for (const organizationId of admitted) {
    const role = roles.get(organizationId) ?? "";
    // A fresh access control per organization makes the decision
    // `ctx.access.check` makes once the gates bind that organization and
    // role: basic usage, the admin bypass, an API key's allowlist, an OAuth
    // token's tool scopes.
    const access = new AccessControl(
      userId,
      undefined,
      ctx.boundAuth,
      role,
      "self",
      undefined,
      organizationId,
    );
    const granted = new Set<CmsPermission>();
    for (const permission of Object.values(CMS_PERMISSIONS)) {
      if (await access.can(permission)) granted.add(permission);
    }
    let held: string[] | undefined;
    if (options.permissions) {
      held = [];
      for (const permission of options.permissions) {
        if (await access.can(permission)) held.push(permission);
      }
    }
    const scope = memberProjectScope({
      apiKey,
      role,
      authPermissions:
        ctx.auth.permissions &&
        ctx.auth.permissionsOrganizationId === organizationId
          ? ctx.auth.permissions
          : null,
      rolePermissions: (one) =>
        stored.get(rolePermissionKey(organizationId, one)),
    });
    const plan = plans.get(organizationId) ?? "unknown";
    const blocked = notices.get(organizationId)?.severity === "block";
    out.set(organizationId, {
      role,
      cmsPlan: plan,
      blocked,
      sites: Object.fromEntries(
        (sitesByOrg.get(organizationId) ?? []).map((row) => [
          row.slug,
          siteVerdict({ row, scope, granted, cmsPlan: plan, blocked }),
        ]),
      ),
      ...(held ? { permissions: held } : {}),
    });
  }
  return out;
}
