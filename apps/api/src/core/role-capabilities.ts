import type { Kysely } from "kysely";
import { hasAdminRole, rolesOf } from "@decocms/shared/auth/roles";
import {
  allCapabilitiesGranted,
  resolveCapabilities,
  USER_ROLE_TOOLS,
} from "@decocms/shared/tools/registry-metadata";
import type { Database } from "../storage/types";
import { fetchRolePermissions } from "./context-factory";

/** The permission capabilities a member's role grants, by capability id. */
export async function resolveRoleCapabilities(
  db: Kysely<Database>,
  organizationId: string,
  role: string,
): Promise<Record<string, boolean>> {
  // owner / admin bypass every permission check — match AccessControl.
  // `role` can be Better Auth's comma-joined multi-role string (e.g.
  // "admin,billing-manager"); a plain `=== "admin"` would silently deny a
  // multi-role owner/admin the bypass, same failure mode `hasAdminRole`
  // already guards against for AccessControl.
  if (hasAdminRole(role)) return allCapabilitiesGranted();

  // The built-in "user" role has no organizationRole row; its gated grants are
  // baked into code (USER_ROLE_TOOLS, empty by default), NOT stored in the DB.
  // Resolve from that set so UI gating matches the role's `self` grant in the
  // auth config. Empty set → no gated capabilities, same as before. Other
  // roles (`bot` from code, custom ones from their row) go through
  // fetchRolePermissions; a multi-role member holds what any one role grants.
  const capabilities: Record<string, boolean> = {};
  for (const one of rolesOf(role)) {
    const stored =
      one === "user"
        ? { self: [...USER_ROLE_TOOLS] }
        : await fetchRolePermissions(db, organizationId, one);
    // Stored permission must be a JSON object map. Anything else (array,
    // primitive, null) is treated as no permissions rather than trusted.
    const permission =
      stored && typeof stored === "object" && !Array.isArray(stored)
        ? stored
        : {};
    for (const [id, granted] of Object.entries(
      resolveCapabilities(permission),
    )) {
      capabilities[id] = capabilities[id] || granted;
    }
  }
  return capabilities;
}
