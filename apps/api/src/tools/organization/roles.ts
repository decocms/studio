/**
 * ORGANIZATION_ROLE_GET / ORGANIZATION_ROLE_CREATE / ORGANIZATION_ROLE_UPDATE
 *
 * Read, create and edit custom roles. Settings → Roles saves through these:
 * Better Auth's own role endpoints refuse any resource outside its static
 * statement (a connection id, `models`, `projects`), and they need a browser
 * session, which the Studio CLI and API keys don't hold. Writing follows one
 * set of rules: only an owner or admin, never a built-in role, and never more
 * than the caller holds.
 */

import { CONNECTION_SCOPE_KEY } from "@decocms/shared/auth/connection-scope";
import { listsAllow } from "@decocms/shared/auth/permission-list";
import { PROJECT_SCOPE_KEY } from "@decocms/shared/auth/project-scope";
import {
  BOT_EXTRAS_ROLE,
  hasAdminRole,
  isStaticRole,
  isValidRoleName,
  rolesOf,
} from "@decocms/shared/auth/roles";
import {
  getCapabilitySections,
  getToolsByCategory,
} from "@decocms/shared/tools/registry-metadata";
import { defaultStatements } from "better-auth/plugins/organization/access";
import { z } from "zod";
import { checkRolePermission } from "@/auth/api-key-permissions";
import { getBuiltinRoleStatements } from "@/auth/builtin-role-permission";
import { ForbiddenError } from "@/core/access-control";
import { ConflictError } from "@/core/conflict-error";
import { defineTool } from "@/core/define-tool";
import { InvalidInputError } from "@/core/invalid-input-error";
import {
  getUserId,
  requireAuth,
  requireOrganization,
  type StudioContext,
} from "@/core/studio-context";
import { posthog } from "@/posthog";
import type { OrganizationRoleView } from "@/storage/organization-roles";
import type { Permission } from "@/storage/types";

/**
 * An existing role's name. Older roles may predate the new-name pattern, so
 * only what can never name a single role is refused: a comma (`member.role`
 * joins roles with commas) and `Object.prototype` member names.
 */
const RoleNameSchema = z
  .string()
  .trim()
  .min(1)
  .max(100)
  .refine((name) => !name.includes(",") && !(name in Object.prototype), {
    message: "Not a role name.",
  })
  .describe('The custom role\'s name, e.g. "bot-extras".');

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

/**
 * A name for a new or renamed role, stored lower-case as Better Auth does:
 * lower-case letters, digits, `-` and `_` (see `isValidRoleName`).
 */
const NewRoleNameSchema = z
  .string()
  .trim()
  .toLowerCase()
  .min(1)
  .max(100)
  .refine(isValidRoleName, {
    message:
      "Role names use lower-case letters, digits, hyphens and underscores, starting with a letter or digit.",
  })
  .describe('Role name, e.g. "support-agents". Stored lower-case.');

const MAX_PERMISSION_RESOURCES = 1000;

/**
 * A role's whole permission map, as Settings → Roles saves it: Studio tools
 * under `self`, a connection's tools under its id, and the `models`,
 * `projects` and `connections` scopes. `*` grants a whole list and `!name`
 * takes an entry back out of it.
 */
const RolePermissionSchema = z
  .record(
    z
      .string()
      .regex(
        /^[\w-]{1,128}$/,
        "Resource names use letters, digits, hyphens and underscores.",
      ),
    z.array(z.string().min(1).max(300)).max(2000),
  )
  .refine(
    (permission) => Object.keys(permission).length <= MAX_PERMISSION_RESOURCES,
    {
      message: `A role can name at most ${MAX_PERMISSION_RESOURCES} resources.`,
    },
  )
  .describe(
    'The whole permission map, e.g. {"self": ["CHANNELS_MESSAGE_LIST"], "conn_abc123": ["*"], "models": ["*:*"]}.',
  );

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
      throw new InvalidInputError(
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

/** The tool an entry names: `!name` denies `name`. */
function toolOf(entry: string): string {
  return entry.startsWith("!") ? entry.slice(1) : entry;
}

/** `self` entries naming a tool Studio doesn't have. */
function unknownStudioTools(permission: Permission): string[] {
  return (permission.self ?? []).filter((entry) => {
    const name = toolOf(entry);
    return name !== "*" && !studioToolNames().has(name);
  });
}

/**
 * Only Studio's own tools can be named under `self`, as in Better Auth's
 * statement. A tool already on the role passes here; the save drops it.
 */
function refuseUnknownStudioTools(
  permission: Permission,
  current: Permission = {},
): void {
  const onRole = new Set((current.self ?? []).map(toolOf));
  const unknown = unknownStudioTools(permission).filter(
    (entry) => !onRole.has(toolOf(entry)),
  );
  if (unknown.length > 0) {
    throw new InvalidInputError(`Unknown Studio tool: ${unknown.join(", ")}.`);
  }
}

/**
 * `permission` without the `self` entries naming tools Studio no longer has,
 * and those entries. The caller has refused unknown tools that weren't on
 * the role already, so only stale ones are left to drop.
 */
export function dropUnknownStudioTools(permission: Permission): {
  permission: Permission;
  removed: string[];
} {
  const removed = unknownStudioTools(permission);
  if (removed.length === 0) return { permission, removed };
  const { self = [], ...rest } = permission;
  const kept = self.filter((entry) => !removed.includes(entry));
  return {
    permission: kept.length > 0 ? { ...rest, self: kept } : rest,
    removed,
  };
}

/**
 * What a permission map grants: `!` entries and empty lists grant nothing.
 * A list holding `*` keeps its denials, since without them it would ask for
 * more than the role holds: `canGrant` reads `["*", "!X"]` as a subset check.
 */
function grantsOf(permission: Permission): Permission {
  const grants: Permission = {};
  for (const [resource, entries] of Object.entries(permission)) {
    const granted = entries.filter((entry) => !entry.startsWith("!"));
    if (granted.length === 0) continue;
    grants[resource] = granted.includes("*") ? entries : granted;
  }
  return grants;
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
      throw new ConflictError(
        `The role grants every tool of "${resource}" through its "${CONNECTION_SCOPE_KEY}" list; edit it in Settings → Roles to take tools away.`,
      );
    }
    const list = next[resource];
    if (!list) continue;
    if (list.includes("*")) {
      throw new ConflictError(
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
  if (isStaticRole(role)) {
    throw new ForbiddenError(
      `"${role}" is a built-in role; its permissions can't be edited.`,
    );
  }
}

/** Who may write roles: an owner or admin, not on a Studio-issued token. */
function refuseNonEditor(ctx: StudioContext): void {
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
}

/** A name a role can take: not a built-in one. */
function refuseBuiltinName(name: string): void {
  if (isStaticRole(name)) {
    throw new ForbiddenError(`"${name}" is a built-in role name.`);
  }
}

/**
 * Better Auth's own statement keys. They gate its organization endpoints
 * (the organization itself, members, invitations, teams, roles), not Studio
 * tools, so the owner/admin bypass in `canGrant` doesn't apply to them.
 */
const BETTER_AUTH_RESOURCES: ReadonlySet<string> = new Set(
  Object.keys(defaultStatements),
);

/**
 * Refuse Better Auth statement actions the caller's built-in roles don't hold
 * (custom roles the caller holds don't count). Owner and admin both hold the
 * org plugin's admin statement here, so neither can hand out
 * `organization: ["delete"]` through a custom role.
 */
function refuseBeyondBuiltinStatement(
  callerRole: string | undefined,
  grants: Permission,
): void {
  const statements = getBuiltinRoleStatements([]);
  const held = new Map<string, Set<string>>();
  for (const role of rolesOf(callerRole)) {
    if (!isStaticRole(role)) continue;
    for (const [resource, actions] of Object.entries(statements[role] ?? {})) {
      const set = held.get(resource) ?? new Set<string>();
      for (const action of actions) set.add(action);
      held.set(resource, set);
    }
  }
  const beyond = Object.entries(grants).flatMap(([resource, actions]) =>
    BETTER_AUTH_RESOURCES.has(resource)
      ? actions
          .filter((action) => !held.get(resource)?.has(action))
          .map((action) => `${resource}:${action}`)
      : [],
  );
  if (beyond.length > 0) {
    throw new ForbiddenError(
      `Insufficient privileges: a role cannot grant ${beyond.join(", ")}, which your role doesn't hold.`,
    );
  }
}

async function refuseUngrantable(
  ctx: StudioContext,
  grants: Permission,
): Promise<void> {
  refuseBeyondBuiltinStatement(ctx.access.getRole(), grants);
  if (Object.keys(grants).length > 0 && !(await ctx.access.canGrant(grants))) {
    throw new ForbiddenError(
      "Insufficient privileges: a role cannot grant permissions beyond your own.",
    );
  }
}

function audit(
  ctx: StudioContext,
  organizationId: string,
  event: "organization_role_created" | "organization_role_updated",
  details: Record<string, unknown>,
): void {
  const actorUserId = getUserId(ctx);
  const entry = {
    organization_id: organizationId,
    actor_user_id: actorUserId,
    auth_method: ctx.auth.method ?? null,
    api_key_id: ctx.auth.apiKey?.id ?? null,
    ...details,
  };
  console.info(JSON.stringify({ audit: event, ...entry }));
  posthog.capture({
    distinctId: actorUserId ?? organizationId,
    event,
    groups: { organization: organizationId },
    properties: entry,
  });
}

export const ORGANIZATION_ROLE_GET = defineTool({
  name: "ORGANIZATION_ROLE_GET",
  description:
    'Read a custom role of this organization: its stored permissions ({ resource: [tools] }, "self" for Studio tools, "conn_…" for a connection) and the capability ids (e.g. "channels:read") it fully grants. Built-in roles (owner, admin, user, bot) have no stored permissions.',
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

export const ORGANIZATION_ROLE_CREATE = defineTool({
  name: "ORGANIZATION_ROLE_CREATE",
  description:
    'Create a custom role in this organization with the given permission map ({ resource: [tools] }: "self" for Studio tools, "conn_…" for a connection, plus the "models", "projects" and "connections" scopes). Only an owner or admin can, and only with permissions they hold themselves. Assign it to members with ORGANIZATION_MEMBER_UPDATE_ROLE.',
  annotations: {
    title: "Create Role",
    readOnlyHint: false,
    destructiveHint: false,
    idempotentHint: false,
    openWorldHint: false,
  },
  inputSchema: z.object({
    role: NewRoleNameSchema,
    permission: RolePermissionSchema,
  }),
  outputSchema: z.object({ role: RoleSchema }),
  handler: async (input, ctx) => {
    const org = await caller(ctx);
    refuseNonEditor(ctx);
    refuseBuiltinName(input.role);
    refuseUnknownStudioTools(input.permission);
    await refuseUngrantable(ctx, grantsOf(input.permission));

    const role = await ctx.storage.organizationRoles.create(
      org.id,
      input.role,
      input.permission,
    );
    audit(ctx, org.id, "organization_role_created", {
      role: role.role,
      permission_after: role.permission,
    });
    return { role: viewOf(role) };
  },
});

export const ORGANIZATION_ROLE_UPDATE = defineTool({
  name: "ORGANIZATION_ROLE_UPDATE",
  description:
    'Add or remove permissions on a custom role of this organization, as Settings → Roles does. Give capability ids (e.g. ["channels:read", "channels:send"]) and/or tools by resource (e.g. {"self": ["CHANNELS_ACTION_SEND"]}, {"conn_abc123": ["SOME_TOOL"]}); everything else on the role stays as it is. Or give `permission` to replace the whole map. `rename_to` renames the role (lower-case letters, digits, hyphens and underscores), members, pending invitations and invite links holding it included. Studio tools on the role that Studio no longer has are taken off on save and listed in `removed_unknown_tools`. Only an owner or admin can, only for custom roles, and only with permissions they hold themselves. Every member with the role gets the change at once.',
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
      permission: RolePermissionSchema.optional().describe(
        "Replaces the role's whole permission map. Not with add_* or remove_*.",
      ),
      rename_to: NewRoleNameSchema.optional(),
    })
    .refine(
      (input) =>
        input.add_capabilities ||
        input.remove_capabilities ||
        input.add_tools ||
        input.remove_tools ||
        input.permission ||
        input.rename_to,
      {
        message:
          "Say what to change: add_capabilities, remove_capabilities, add_tools, remove_tools, permission or rename_to.",
      },
    )
    .refine(
      (input) =>
        !input.permission ||
        !(
          input.add_capabilities ||
          input.remove_capabilities ||
          input.add_tools ||
          input.remove_tools
        ),
      {
        message:
          "Give either the whole permission map or add_*/remove_* changes, not both.",
      },
    ),
  outputSchema: z.object({
    role: RoleSchema,
    removed_unknown_tools: z
      .array(z.string())
      .describe(
        "Studio tools (`self` entries) the role held that Studio no longer has; they were taken off the role.",
      ),
  }),
  handler: async (input, ctx) => {
    const org = await caller(ctx);
    refuseNonEditor(ctx);
    refuseBuiltin(input.role);
    if (input.rename_to !== undefined && input.rename_to !== input.role) {
      refuseBuiltinName(input.rename_to);
      // Studio finds the bot's extras by this name.
      if (input.role === BOT_EXTRAS_ROLE) {
        throw new ForbiddenError(
          `"${BOT_EXTRAS_ROLE}" holds what the org grants its bot; it can't be renamed.`,
        );
      }
    }

    const replace = input.permission;
    const add = toolsOf(input.add_capabilities, input.add_tools);
    // A name no longer in Studio can still be taken off a role.
    const remove = toolsOf(input.remove_capabilities, input.remove_tools);
    if (replace) {
      await refuseUngrantable(ctx, grantsOf(replace));
    } else {
      refuseUnknownStudioTools(add);
      for (const [resource, tools] of Object.entries(add)) {
        const both = tools.filter((tool) => remove[resource]?.includes(tool));
        if (both.length > 0) {
          throw new InvalidInputError(
            `Both added and removed on "${resource}": ${both.join(", ")}.`,
          );
        }
      }
      await refuseUngrantable(ctx, add);
    }

    let removedUnknownTools: string[] = [];
    const result = await ctx.storage.organizationRoles.updatePermission(
      org.id,
      input.role,
      (current) => {
        // New unknown tools are refused; ones already on the role are
        // dropped and reported, so a tool Studio removed doesn't block a save.
        if (replace) refuseUnknownStudioTools(replace, current);
        const next = replace ?? applyRoleChange(current, add, remove);
        const dropped = dropUnknownStudioTools(next);
        removedUnknownTools = dropped.removed;
        return dropped.permission;
      },
      input.rename_to,
    );
    if (!result) throw new Error(`Role "${input.role}" not found.`);
    const name = input.rename_to ?? result.before.role;
    // Their cached `member.role` still names the old role.
    for (const userId of result.renamedMemberUserIds) {
      ctx.invalidateMemberRole?.(userId, org.id);
    }

    audit(ctx, org.id, "organization_role_updated", {
      role: input.role,
      ...(name !== input.role ? { renamed_to: name } : {}),
      added: replace ? null : add,
      removed: replace ? null : remove,
      removed_unknown_tools: removedUnknownTools,
      permission_before: result.before.permission,
      permission_after: result.after,
    });

    return {
      role: viewOf({ ...result.before, role: name, permission: result.after }),
      removed_unknown_tools: removedUnknownTools,
    };
  },
});
