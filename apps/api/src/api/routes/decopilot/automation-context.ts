/**
 * Automation Context Factory
 *
 * Builds a StudioContext for background operations (automation recovery, cron,
 * event triggers) without an HTTP request. Verifies the user still has an
 * active membership in the organization before constructing the context.
 * A run an API key started is rebuilt as that key, which must still be live.
 */

import { AccessControl } from "@/core/access-control";
import {
  ContextFactory,
  createBoundAuthClient,
  fetchRolePermissions,
  rebindOrgScope,
} from "@/core/context-factory";
import { getApiKeyForOrganization } from "@/core/sessionless-api-keys";
import type { StudioContext } from "@/core/studio-context";
import type { Database, Permission } from "@/storage/types";
import type { Kysely } from "kysely";
import type { StudioContextFactory } from "@/automations/fire";

export interface BuildAutomationContextDeps {
  db: Kysely<Database>;
}

/**
 * Creates a StudioContextFactory that verifies org membership and builds a full
 * StudioContext scoped to the given user/org pair. Returns null when the user is
 * no longer a member of the organization.
 */
export function createAutomationContextFactory(
  deps: BuildAutomationContextDeps,
): StudioContextFactory {
  return async (
    orgId: string,
    userId: string,
    principal?: { apiKeyId?: string },
  ): Promise<StudioContext | null> => {
    // Verify org membership
    const membership = await deps.db
      .selectFrom("member")
      .innerJoin("organization", "organization.id", "member.organizationId")
      .select([
        "member.role",
        "organization.id as orgId",
        "organization.slug as orgSlug",
        "organization.name as orgName",
      ])
      .where("member.userId", "=", userId)
      .where("member.organizationId", "=", orgId)
      .executeTakeFirst();

    if (!membership) {
      console.warn(
        `[automationContextFactory] User ${userId} not found in org ${orgId} — returning null`,
      );
      return null;
    }

    // Create a base context (unauthenticated) and override auth/org/access fields
    const ctx = await ContextFactory.create();

    // Re-read on every rebuild (resume, retry): a key revoked, disabled or
    // expired since the run started leaves it no authority at all.
    const apiKeyId = principal?.apiKeyId;
    const key = apiKeyId
      ? await getApiKeyForOrganization(ctx.authInstance, orgId, apiKeyId)
      : null;
    const keyExpiresAt = key?.expiresAt ? new Date(key.expiresAt) : undefined;
    if (
      apiKeyId &&
      (!key ||
        key.enabled === false ||
        (keyExpiresAt && keyExpiresAt.getTime() <= Date.now()))
    ) {
      console.warn(
        `[automationContextFactory] API key ${apiKeyId} is gone, disabled or expired in org ${orgId} — returning null`,
      );
      return null;
    }

    ctx.auth.user = { id: userId, role: membership.role };
    ctx.organization = {
      id: membership.orgId,
      slug: membership.orgSlug,
      name: membership.orgName,
    };

    // Fetch custom-role permissions so that non-built-in roles can pass
    // authorization checks without HTTP headers (background context).
    const permissions = await fetchRolePermissions(
      deps.db,
      orgId,
      membership.role,
    );

    // As `authenticateRequest` builds a key principal: its allowlist is the
    // whole authorization, the owner's role never widens it.
    const keyPermissions = key
      ? ((key.permissions ?? {}) as Permission)
      : undefined;
    if (key) {
      ctx.auth.apiKey = {
        id: key.id,
        name: key.name ?? "",
        userId: key.userId,
        metadata: (key.metadata ?? undefined) as
          | Record<string, unknown>
          | undefined,
        ...(keyExpiresAt ? { expiresAt: keyExpiresAt } : {}),
      };
      ctx.auth.permissions = keyPermissions;
      ctx.auth.permissionsOrganizationId = orgId;
      ctx.auth.method = "apiKey";
      if (keyExpiresAt) ctx.auth.credentialExpiresAt = keyExpiresAt;
    }

    // Reconstruct boundAuth and access with the correct identity so that
    // permission checks use the automation user's role instead of stale
    // undefined values from the unauthenticated base context.
    ctx.boundAuth = createBoundAuthClient({
      auth: ctx.authInstance,
      // Without it a key can't be verified here (`apiKey.verify` checks the
      // key's organization), and a channel added with a key reads empty.
      db: deps.db,
      headers: new Headers(),
      role: membership.role,
      permissions: keyPermissions ?? permissions,
      userId,
      organizationId: orgId,
      ...(key ? { apiKeyId: key.id, authMethod: "apiKey" as const } : {}),
    });
    ctx.access = new AccessControl(
      userId,
      undefined, // toolName set later by defineTool
      ctx.boundAuth,
      membership.role,
      "self",
      undefined, // getToolMeta set later by defineTool
      // Flow 2 needs it to read a multi-role member's custom statements
      // (`bot,bot-extras` has no single stored permission to pass above).
      orgId,
    );

    // The base context was built without `req`, so every org-scoped facet
    // (thread storage, object storage, org-fs, asset hoisters) was created
    // org-less. Rebind it all to the verified membership org — the SAME
    // helper the path-scoped middleware uses, so the two paths can't drift.
    rebindOrgScope(ctx, { id: membership.orgId, slug: membership.orgSlug });

    return ctx;
  };
}
