/**
 * Built-in Studio Role Definitions
 *
 * Separated to avoid circular dependencies between auth and context-factory modules.
 */

/**
 * Built-in (non-custom) roles. These have no row in the organizationRole table,
 * so `fetchRolePermissions` returns no stored permissions for them.
 *
 * NOTE: being built-in does NOT mean bypassing permission checks. Only
 * ADMIN_ROLES (owner/admin) bypass; the `user` role is enforced like any
 * member — it receives basic-usage plus its explicit grants and nothing else.
 */
export const BUILTIN_ROLES = ["owner", "admin", "user"] as const;

export type BuiltinRole = (typeof BUILTIN_ROLES)[number];

/**
 * The role for service users (a chat bot answering in an org's channels). Its
 * statement is `BOT_ROLE_TOOLS`, defined in code like the built-in roles' and
 * the same in every org, so it has no `organizationRole` row and can't be
 * edited. What one org grants its bot beyond that goes in `BOT_EXTRAS_ROLE`.
 */
export const BOT_ROLE = "bot";

/**
 * The org's own additions to `BOT_ROLE`: an ordinary custom role, created
 * when the bot joins the org and edited in Settings → Roles. It starts empty,
 * except in a founder org (one made for a channel account), where it starts
 * with `FOUNDER_DEX_TOOLS` (`apps/api/src/auth/bot-role.ts`).
 */
export const BOT_EXTRAS_ROLE = "bot-extras";

/** The bot's `member.role`, in Better Auth's comma-joined multi-role form. */
export const BOT_MEMBER_ROLE = [BOT_ROLE, BOT_EXTRAS_ROLE].join(",");

/**
 * Roles whose statement lives in code, not in an `organizationRole` row. Not
 * the same as BUILTIN_ROLES: `bot` has none of owner/admin/user's semantics
 * (assignment rules, admin bypass), only a static statement.
 */
export const STATIC_ROLES = [...BUILTIN_ROLES, BOT_ROLE] as const;

export function isStaticRole(role: string): boolean {
  return (STATIC_ROLES as readonly string[]).includes(role);
}

/** True if `role` (single or comma-joined) includes `BOT_ROLE`: a bot member,
 *  whose roles Studio sets and people don't pick. */
export function hasBotRole(role: string | null | undefined): boolean {
  return rolesOf(role).includes(BOT_ROLE);
}

/**
 * Roles with full org access — they bypass all permission checks at runtime.
 */
export const ADMIN_ROLES: BuiltinRole[] = ["owner", "admin"];

/**
 * True if `role` — a single role OR Better Auth's comma-joined multi-role
 * string (see `parseRoles`) — includes an admin/owner grant. A plain
 * `ADMIN_ROLES.includes(role)` exact-match silently denies a legitimate
 * multi-role owner/admin (e.g. `"admin,billing-manager"`) the runtime bypass,
 * same failure mode already fixed for `canAssignRole`'s caller check.
 */
export function hasAdminRole(role: string | undefined): boolean {
  if (!role) return false;
  const roles = role.split(",");
  return roles.some((r) => (ADMIN_ROLES as readonly string[]).includes(r));
}

/**
 * The individual roles in a `member.role` value. Better Auth stores multiple
 * roles comma-joined (`"admin,billing-manager"`), and a caller that treats that
 * string as one role name finds no statement for it and silently grants
 * nothing.
 */
export function rolesOf(role: string | null | undefined): string[] {
  return (role ?? "")
    .split(",")
    .map((one) => one.trim())
    .filter(Boolean);
}

/**
 * What a custom role's name may be: lower-case letters, digits, `-` and `_`,
 * starting with a letter or digit, at most 100 characters. `member.role`
 * holds several roles comma-joined, so a comma would let one name stand for
 * several roles; a space or upper-case letter would not survive Better Auth's
 * own handling of the name.
 */
export const ROLE_NAME_PATTERN = /^[a-z0-9][a-z0-9_-]{0,99}$/;

/**
 * Whether `name` can be given to a new or renamed custom role. Names of
 * `Object.prototype` members (`constructor`) are refused too: role statements
 * are looked up by name in plain objects.
 */
export function isValidRoleName(name: string): boolean {
  return ROLE_NAME_PATTERN.test(name) && !(name in Object.prototype);
}

/**
 * The role name Settings → Roles derives from the label a person types:
 * accents dropped, lower-cased, every run of other characters turned into
 * one `-`. Empty when the label has no letter or digit to keep.
 */
export function roleNameFromLabel(label: string): string {
  return label
    .normalize("NFKD")
    .replace(/[\u0300-\u036f]/g, "")
    .toLowerCase()
    .replace(/[^a-z0-9_-]+/g, "-")
    .replace(/^[^a-z0-9]+/, "")
    .slice(0, 100)
    .replace(/-+$/, "");
}

/**
 * True if `role` names exactly one role: not empty, no comma, no surrounding
 * whitespace. Better Auth joins a role array with "," before storing it, so an
 * entry like `"user,owner"` is stored as two roles while a check that compares
 * whole entries sees neither.
 */
export function isSingleRole(role: string): boolean {
  const roles = rolesOf(role);
  return roles.length === 1 && roles[0] === role;
}

/**
 * True if `role` is a well-formed `member.role` value: one or more single
 * roles joined by ",", none empty or padded (`" owner"` is rejected, since
 * `rolesOf` would later read it as `owner`).
 */
export function isRoleList(role: string): boolean {
  const roles = rolesOf(role);
  return roles.length > 0 && roles.join(",") === role;
}

/**
 * Validate that the caller's role is allowed to assign the target role(s).
 * Owners can assign any role. Admins can assign "user" or "admin" but NOT
 * "owner" — preventing vertical privilege escalation.
 *
 * `targetRole` may be an array: Better Auth's organization plugin supports
 * multi-role members (stored comma-joined), so every entry must be checked —
 * validating only the first element would let an admin smuggle "owner" in
 * alongside an allowed role (e.g. `["user", "owner"]`).
 *
 * Each entry must be a single role (`isSingleRole`): `["user,owner"]` would
 * pass a whole-entry `!== "owner"` check and still be stored as owner, and
 * `"support, owner"` or `" owner"` would be read as owner once trimmed.
 *
 * `callerRole` can ALSO be that same comma-joined string (Better Auth's
 * `parseRoles` joins an assigned role array before storing `member.role`), so
 * a multi-role owner/admin — e.g. `"owner,billing-manager"` — must still be
 * recognized. A plain `=== "owner"` check would silently deny them.
 */
export function canAssignRole(
  callerRole: string | undefined,
  targetRole: string | string[],
): boolean {
  const targetRoles = Array.isArray(targetRole) ? targetRole : [targetRole];
  if (targetRoles.length === 0 || !targetRoles.every(isSingleRole)) {
    return false;
  }
  const callerRoles = callerRole ? callerRole.split(",") : [];
  if (callerRoles.includes("owner")) return true;
  if (callerRoles.includes("admin")) {
    return !targetRoles.flatMap(rolesOf).includes("owner");
  }
  return false;
}
