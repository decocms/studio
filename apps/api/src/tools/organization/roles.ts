/**
 * ORGANIZATION_ROLE_GET / ORGANIZATION_ROLE_UPDATE
 *
 * Read and edit a custom role's permissions, the change Settings → Roles
 * makes, for callers Better Auth's role endpoints reject because they hold no
 * browser session (the Studio CLI, an API key). Editing follows the same
 * rules: only an owner or admin, never a built-in role, and never more than
 * the caller holds.
 */

import { CONNECTION_SCOPE_KEY } from "@decocms/shared/auth/connection-scope";
import { listsAllow } from "@decocms/shared/auth/permission-list";
import { PROJECT_SCOPE_KEY } from "@decocms/shared/auth/project-scope";
import { BUILTIN_ROLES, hasAdminRole } from "@decocms/shared/auth/roles";
import {
  getCapabilitySections,
  getToolsByCategory,
} from "@decocms/shared/tools/registry-metadata";
import { z } from "zod";
import { checkRolePermission } from "@/auth/api-key-permissions";
import { ForbiddenError } from "@/core/access-control";
import { defineTool } from "@/core/define-tool";
import {
  getUserId,
  requireAuth,
  requireOrganization,
  type StudioContext,
} from "@/core/studio-context";
import { posthog } from "@/posthog";
import type { OrganizationRoleView } from "@/storage/organization-roles";
import type { Permission } from "@/storage/types";

const RoleNameSchema = z
  .string()
  .trim()
  .min(1)
  .max(100)
  .describe('The custom role\'s name, e.g. "bot".');

/**
 * Named tools on Studio (`self`) or on one connection (`conn_…`). No `*` or
 * `!` entries: wildcards and denials stay in Settings → Roles, where the
 * whole role is visible.
 */
const ToolsByResourceSchema = z.record(
  z
    .string()
    .regex(
      /^(self|conn_[\w-]{1,100})$/,
      'Use "self" for Studio tools, or a connection id like "conn_abc123".',
    ),
  z
    .array(
      z
        .string()
        .min(1)
        .max(200)
        .regex(/^[^*!]+$/, '"*" and "!" are not accepted: name each tool.'),
    )
    .min(1)
    .max(200),
);

const CapabilityIdsSchema = z.array(z.string().min(1).max(100)).min(1).max(50);

const RoleSchema = z.object({
  id: z.string(),
  role: z.string(),
  permission: z.record(z.string(), z.array(z.string())),
  capabilities: z
    .array(z.string())
    .describe("Capability ids every tool of which the role grants."),
});

function capabilityById() {
  return new Map(
    getCapabilitySections()
      .flatMap((section) => section.capabilities)
      .map((capability) => [capability.id, capability]),
  );
}

let studioTools: ReadonlySet<string> | undefined;
function studioToolNames(): ReadonlySet<string> {
  studioTools ??= new Set(
    Object.values(getToolsByCategory()).flatMap((tools) =>
      tools.map((tool) => tool.name),
    ),
  );
  return studioTools;
}

function viewOf(role: OrganizationRoleView): z.infer<typeof RoleSchema> {
  const capabilities = [...capabilityById().values()]
    .filter((capability) =>
      checkRolePermission(role.permission, { self: capability.tools }),
    )
    .map((capability) => capability.id);
  return {
    id: role.id,
    role: role.role,
    permission: role.permission,
    capabilities,
  };
}

/** Capabilities and tools as one `{ resource: [tools] }` map. */
function toolsOf(
  capabilityIds: string[] | undefined,
  tools: Permission | undefined,
): Permission {
  const capabilities = capabilityById();
  const out: Permission = {};
  const add = (resource: string, names: string[]) => {
    out[resource] = [...new Set([...(out[resource] ?? []), ...names])];
  };
  for (const id of capabilityIds ?? []) {
    const capability = capabilities.get(id);
    if (!capability) {
      throw new Error(
        `Unknown capability "${id}". Known: ${[...capabilities.keys()].join(", ")}.`,
      );
    }
    add("self", capability.tools);
  }
  for (const [resource, names] of Object.entries(tools ?? {})) {
    add(resource, names);
  }
  return out;
}

/** Only Studio's own tools can be granted under `self`, as in Better Auth's statement. */
function refuseUnknownStudioTools(add: Permission): void {
  const unknown = (add.self ?? []).filter(
    (name) => !studioToolNames().has(name),
  );
  if (unknown.length > 0) {
    throw new Error(`Unknown Studio tool: ${unknown.join(", ")}.`);
  }
}

/**
 * Keys of a role's permission map that are scopes, not tool lists. An empty
 * list there means "none" while a missing key means "all" (see
 * `getProjectScope`, `extractModelPermissions`), so they are never pruned.
 */
const RESERVED_KEYS: ReadonlySet<string> = new Set([
  PROJECT_SCOPE_KEY,
  "models",
  CONNECTION_SCOPE_KEY,
]);

/**
 * The role's permission with `add` granted and `remove` taken away. Adding a
 * tool lifts its `!tool` denial. A tool can't be removed while the role
 * still grants it some other way: from a list that grants everything (`*`),
 * or from a connection the reserved `connections` list grants whole. Only
 * lists this call emptied are dropped; the rest of the role is kept as is.
 */
export function applyRoleChange(
  current: Permission,
  add: Permission,
  remove: Permission,
): Permission {
  const next: Permission = {};
  for (const [resource, tools] of Object.entries(current)) {
    next[resource] = [...tools];
  }
  const touched = new Set<string>();
  const emptied = new Set<string>();
  for (const [resource, tools] of Object.entries(remove)) {
    if (
      resource !== "self" &&
      listsAllow([current[CONNECTION_SCOPE_KEY]], resource)
    ) {
      throw new Error(
        `The role grants every tool of "${resource}" through its "${CONNECTION_SCOPE_KEY}" list; edit it in Settings → Roles to take tools away.`,
      );
    }
    const list = next[resource];
    if (!list) continue;
    if (list.includes("*")) {
      throw new Error(
        `The role grants every tool of "${resource}"; edit it in Settings → Roles to take tools away.`,
      );
    }
    const kept = list.filter((tool) => !tools.includes(tool));
    next[resource] = kept;
    touched.add(resource);
    if (kept.length === 0 && list.length > 0) emptied.add(resource);
  }
  for (const [resource, tools] of Object.entries(add)) {
    const list = (next[resource] ?? []).filter(
      (entry) => !tools.some((tool) => entry === `!${tool}`),
    );
    next[resource] = [...new Set([...list, ...tools])];
    touched.add(resource);
    emptied.delete(resource);
  }
  for (const resource of touched) {
    if (emptied.has(resource) && !RESERVED_KEYS.has(resource)) {
      delete next[resource];
    } else {
      next[resource]?.sort();
    }
  }
  return next;
}

async function caller(ctx: StudioContext) {
  requireAuth(ctx);
  const org = requireOrganization(ctx);
  await ctx.access.check();
  return org;
}

function refuseBuiltin(role: string): void {
  if ((BUILTIN_ROLES as readonly string[]).includes(role)) {
    throw new ForbiddenError(
      `"${role}" is a built-in role; its permissions can't be edited.`,
    );
  }
}

export const ORGANIZATION_ROLE_GET = defineTool({
  name: "ORGANIZATION_ROLE_GET",
  description:
    'Read a custom role of this organization: its stored permissions ({ resource: [tools] }, "self" for Studio tools, "conn_…" for a connection) and the capability ids (e.g. "channels:read") it fully grants. Built-in roles (owner, admin, user) have no stored permissions.',
  annotations: {
    title: "Get Role",
    readOnlyHint: true,
    destructiveHint: false,
    idempotentHint: true,
    openWorldHint: false,
  },
  inputSchema: z.object({ role: RoleNameSchema }),
  outputSchema: z.object({ role: RoleSchema }),
  handler: async (input, ctx) => {
    const org = await caller(ctx);
    refuseBuiltin(input.role);
    const role = await ctx.storage.organizationRoles.get(org.id, input.role);
    if (!role) throw new Error(`Role "${input.role}" not found.`);
    return { role: viewOf(role) };
  },
});

export const ORGANIZATION_ROLE_UPDATE = defineTool({
  name: "ORGANIZATION_ROLE_UPDATE",
  description:
    'Add or remove permissions on a custom role of this organization, as Settings → Roles does. Give capability ids (e.g. ["channels:read", "channels:send"]) and/or tools by resource (e.g. {"self": ["CHANNELS_ACTION_SEND"]}, {"conn_abc123": ["SOME_TOOL"]}). Everything else on the role stays as it is. Only an owner or admin can, only for custom roles, and only with permissions they hold themselves. Every member with the role gets the change at once.',
  annotations: {
    title: "Update Role",
    readOnlyHint: false,
    destructiveHint: true,
    idempotentHint: true,
    openWorldHint: false,
  },
  inputSchema: z
    .object({
      role: RoleNameSchema,
      add_capabilities: CapabilityIdsSchema.optional(),
      remove_capabilities: CapabilityIdsSchema.optional(),
      add_tools: ToolsByResourceSchema.optional(),
      remove_tools: ToolsByResourceSchema.optional(),
    })
    .refine(
      (input) =>
        input.add_capabilities ||
        input.remove_capabilities ||
        input.add_tools ||
        input.remove_tools,
      {
        message:
          "Say what to change: add_capabilities, remove_capabilities, add_tools or remove_tools.",
      },
    ),
  outputSchema: z.object({ role: RoleSchema }),
  handler: async (input, ctx) => {
    const org = await caller(ctx);
    // A Studio JWT is a token Studio hands a downstream MCP server to call
    // back on a user's behalf; that server must not rewrite the org's roles.
    if (ctx.auth.method === "studioJwt") {
      throw new ForbiddenError(
        "Roles can't be edited with a Studio-issued connection token. Use the Studio CLI, an API key, or Settings → Roles.",
      );
    }
    // Better Auth lets only roles with `ac: update` edit roles: owner and admin.
    if (!hasAdminRole(ctx.access.getRole())) {
      throw new ForbiddenError("Only an owner or admin can edit roles.");
    }
    refuseBuiltin(input.role);

    const add = toolsOf(input.add_capabilities, input.add_tools);
    refuseUnknownStudioTools(add);
    // A name no longer in Studio can still be taken off a role.
    const remove = toolsOf(input.remove_capabilities, input.remove_tools);
    for (const [resource, tools] of Object.entries(add)) {
      const both = tools.filter((tool) => remove[resource]?.includes(tool));
      if (both.length > 0) {
        throw new Error(
          `Both added and removed on "${resource}": ${both.join(", ")}.`,
        );
      }
    }
    if (Object.keys(add).length > 0 && !(await ctx.access.canGrant(add))) {
      throw new ForbiddenError(
        "Insufficient privileges: a role cannot grant permissions beyond your own.",
      );
    }

    const result = await ctx.storage.organizationRoles.updatePermission(
      org.id,
      input.role,
      (current) => applyRoleChange(current, add, remove),
    );
    if (!result) throw new Error(`Role "${input.role}" not found.`);

    const actorUserId = getUserId(ctx);
    const audit = {
      organization_id: org.id,
      actor_user_id: actorUserId,
      auth_method: ctx.auth.method ?? null,
      api_key_id: ctx.auth.apiKey?.id ?? null,
      role: input.role,
      added: add,
      removed: remove,
      permission_before: result.before.permission,
      permission_after: result.after,
    };
    console.info(
      JSON.stringify({ audit: "organization_role_updated", ...audit }),
    );
    posthog.capture({
      distinctId: actorUserId ?? org.id,
      event: "organization_role_updated",
      groups: { organization: org.id },
      properties: audit,
    });

    return {
      role: viewOf({ ...result.before, permission: result.after }),
    };
  },
});
