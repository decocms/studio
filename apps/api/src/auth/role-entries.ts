/**
 * Role-shape checks for Better Auth's own organization routes.
 *
 * Better Auth joins a role array with "," before storing it, but its owner
 * checks read the raw entries: `update-member-role` compares whole entries, so
 * `"user,owner"` passes and is stored as owner, and `invite-member` splits
 * without trimming, so `"support, owner"` passes and is read as owner once
 * trimmed. Studio's tools check entries in `canAssignRole`; these cover the
 * same routes when they are called directly, plus the role CRUD routes, whose
 * new names must be valid role names.
 */
import type { BetterAuthPlugin } from "better-auth";
import { APIError, createAuthMiddleware } from "better-auth/api";
import {
  isRoleList,
  isSingleRole,
  isValidRoleName,
} from "@decocms/shared/auth/roles";

const INVALID_ROLE = "Each role must be a single role name.";
const INVALID_ROLE_NAME =
  "Role names use lower-case letters, digits, hyphens and underscores.";

/**
 * Throws unless a requested `role` (one string or an array) holds only single
 * role names. A missing role is left to the endpoint's own validation.
 */
export function assertSingleRoleEntries(role: unknown): void {
  if (role === undefined || role === null) return;
  const entries: unknown[] = Array.isArray(role) ? role : [role];
  const valid =
    entries.length > 0 &&
    entries.every((entry) => typeof entry === "string" && isSingleRole(entry));
  if (!valid) throw new APIError("BAD_REQUEST", { message: INVALID_ROLE });
}

/** Throws unless a role about to be stored is a well-formed role list. */
export function assertRoleList(role: string): void {
  if (!isRoleList(role)) {
    throw new APIError("BAD_REQUEST", { message: INVALID_ROLE });
  }
}

/**
 * Throws unless `name`, a new or renamed custom role, is a valid role name.
 * Better Auth lower-cases the name before storing it, so that is the form
 * checked. A missing name is left to the endpoint.
 */
export function assertNewRoleName(name: unknown): void {
  if (name === undefined || name === null) return;
  if (typeof name !== "string" || !isValidRoleName(name.toLowerCase())) {
    throw new APIError("BAD_REQUEST", { message: INVALID_ROLE_NAME });
  }
}

type RoleBody = {
  role?: unknown;
  data?: { roleName?: unknown };
};

/** Better Auth routes that take a role or a new role name from the caller. */
const CHECKS = new Map<string, (body: RoleBody) => void>([
  [
    "/organization/update-member-role",
    (body) => assertSingleRoleEntries(body.role),
  ],
  ["/organization/invite-member", (body) => assertSingleRoleEntries(body.role)],
  ["/organization/create-role", (body) => assertNewRoleName(body.role)],
  [
    "/organization/update-role",
    (body) => assertNewRoleName(body.data?.roleName),
  ],
]);

export const roleEntryGuard = () =>
  ({
    id: "role-entry-guard",
    hooks: {
      before: [
        {
          matcher: (ctx) => CHECKS.has(ctx.path ?? ""),
          handler: createAuthMiddleware(async (ctx) => {
            CHECKS.get(ctx.path ?? "")?.((ctx.body ?? {}) as RoleBody);
          }),
        },
      ],
    },
  }) satisfies BetterAuthPlugin;
