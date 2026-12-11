/**
 * Permission-map authorization.
 *
 * An API key is authorized SOLELY by its own stored `permissions` allowlist
 * ({ resource: [tools] }) — the owner's org role never widens it. A full-access
 * key carries an explicit wildcard (`{ "*": ["*"] }` or `{ self: ["*"] }`); a
 * key with no allowlist grants nothing (fail-closed). There is intentionally no
 * "default permission" fallback: every key is created with an explicit scope
 * (see API_KEY_CREATE and the internal minters), so "a key without a scope"
 * does not exist.
 *
 * Custom role statements are read with the same rules, less the `"*"`
 * resource (see `checkRolePermission`).
 */

import { CONNECTION_SCOPE_KEY } from "@decocms/shared/auth/connection-scope";
import {
  deniedName,
  listDenies,
  listFromFilter,
  listGrants,
  listsAllow,
  PERMISSION_WILDCARD,
  type PermissionListFilter,
  permissionListFilter,
} from "@decocms/shared/auth/permission-list";
import type { Permission } from "../storage/types";

const WILDCARD_RESOURCE = "*";

/**
 * Marks an in-process Better Auth call made for an API-key principal after
 * `ctx.access.check()` authorized it against the key's allowlist. Only these
 * calls get Better Auth's session for the key's owner: a key sent to
 * `/api/auth/*`, or to a route that reads the session, is not a user session.
 */
export const API_KEY_SESSION_CALL = Symbol("studio.apiKeySessionCall");

/** Better Auth's `customAPIKeyGetter`: the Bearer key of a marked call only. */
export function apiKeyForSessionCall(ctx: {
  headers?: Headers;
}): string | null {
  if (!(API_KEY_SESSION_CALL in ctx)) return null;
  const header = ctx.headers?.get("Authorization");
  return header?.startsWith("Bearer ")
    ? header.slice("Bearer ".length).trim()
    : null;
}

/**
 * Does a stored permission map grant the requested permission?
 *
 * Both are `{ resource: [tools] }` maps. A call check names concrete tools
 * (`{ <resource>: [<tool>] }`); every (resource, tool) must be allowed by the
 * resource's own list or the wildcard `"*"` resource, read together with the
 * permission-list rules (`*` grants all, `!tool` and `!*` deny, a denial
 * wins). For a connection resource (anything but `self`) the reserved
 * `connections` list can also grant or deny the whole connection, and its
 * denial wins over both lists. Fail-closed: an empty/absent map grants
 * nothing.
 *
 * A request carrying wildcards, denials or reserved keys is an allowlist being
 * granted (a child key, a role) and is checked as a subset instead: see
 * {@link grantCovers}.
 */
export function checkApiKeyPermission(
  granted: Permission,
  requested: Permission,
): boolean {
  if (!isCallRequest(requested)) return grantCovers(granted, requested);
  for (const [resource, tools] of Object.entries(requested)) {
    for (const tool of tools) {
      if (!allowsCall(granted, resource, tool)) return false;
    }
  }
  return true;
}

/** One (resource, tool) call under a map, by the rules above. */
function allowsCall(map: Permission, resource: string, tool: string): boolean {
  const lists = [map[resource], map[WILDCARD_RESOURCE]];
  const connectionScope =
    resource === "self" ? undefined : map[CONNECTION_SCOPE_KEY];
  if (listDenies(connectionScope, resource)) return false;
  if (listGrants(connectionScope, resource)) {
    return !lists.some((list) => listDenies(list, tool));
  }
  return listsAllow(lists, tool);
}

function isCallRequest(requested: Permission): boolean {
  return Object.entries(requested).every(
    ([resource, tools]) =>
      resource !== WILDCARD_RESOURCE &&
      resource !== CONNECTION_SCOPE_KEY &&
      tools.every(
        (tool) => tool !== PERMISSION_WILDCARD && deniedName(tool) === null,
      ),
  );
}

// Stand-ins for every resource and tool neither map names. Unnamed ones all
// read the same, so checking one of each covers them all.
const UNLISTED_RESOURCE = "\u0000unlisted-resource";
const UNLISTED_TOOL = "\u0000unlisted-tool";

/**
 * Does `granted` allow every call `requested` would allow?
 *
 * Checked per (resource, tool) rather than entry by entry: a requested `*` is
 * only covered when the parent grants it AND the child repeats every denial
 * the parent has for that resource and for `*`, which no single-entry check
 * sees (`{ self: ["*"] }` under `{ self: ["*", "!X"] }` would hold X). The
 * answer only depends on which names the lists mention, so the names in
 * either map plus one unlisted resource and tool decide it exactly.
 *
 * A list of nothing but denials grants nothing, yet it is refused: in a call
 * check it can only be a tool literally named `!x`, which must not pass as a
 * no-op.
 */
function grantCovers(granted: Permission, requested: Permission): boolean {
  if (
    Object.values(requested).some(
      (tools) =>
        tools.length > 0 && tools.every((tool) => deniedName(tool) !== null),
    )
  ) {
    return false;
  }
  const resources = new Set(["self", UNLISTED_RESOURCE]);
  for (const map of [granted, requested]) {
    for (const key of Object.keys(map)) resources.add(key);
    for (const name of namesIn(map[CONNECTION_SCOPE_KEY])) resources.add(name);
  }
  resources.delete(WILDCARD_RESOURCE);
  resources.delete(CONNECTION_SCOPE_KEY);

  for (const resource of resources) {
    const tools = new Set([UNLISTED_TOOL]);
    for (const map of [granted, requested]) {
      for (const name of namesIn(map[resource])) tools.add(name);
      for (const name of namesIn(map[WILDCARD_RESOURCE])) tools.add(name);
    }
    for (const tool of tools) {
      if (
        allowsCall(requested, resource, tool) &&
        !allowsCall(granted, resource, tool)
      ) {
        return false;
      }
    }
  }
  return true;
}

/**
 * The calls both maps allow, as a map: each resource of `requested` cut to
 * what `granted` allows on it, by the rules of {@link checkApiKeyPermission}.
 * A resource left with nothing is dropped. `requested`'s `"*"` resource and
 * `connections` scope are dropped too: no per-resource list says what they
 * cover, and dropping only narrows.
 */
export function intersectPermissions(
  granted: Permission,
  requested: Permission,
): Permission {
  const both: Permission = {};
  for (const [resource, tools] of Object.entries(requested)) {
    if (resource === WILDCARD_RESOURCE || resource === CONNECTION_SCOPE_KEY) {
      continue;
    }
    const filter = intersectFilters(
      permissionListFilter(tools),
      grantedFilter(granted, resource),
    );
    if (filter.kind === "only" && filter.names.length === 0) continue;
    both[resource] = listFromFilter(filter);
  }
  return both;
}

/** What `map` allows on one resource, as `allowsCall` reads it. */
function grantedFilter(
  map: Permission,
  resource: string,
): PermissionListFilter {
  const lists = [...(map[resource] ?? []), ...(map[WILDCARD_RESOURCE] ?? [])];
  const connectionScope =
    resource === "self" ? undefined : map[CONNECTION_SCOPE_KEY];
  if (listDenies(connectionScope, resource)) return { kind: "only", names: [] };
  if (listGrants(connectionScope, resource)) {
    return permissionListFilter([
      PERMISSION_WILDCARD,
      ...lists.filter((entry) => deniedName(entry) !== null),
    ]);
  }
  return permissionListFilter(lists);
}

function intersectFilters(
  a: PermissionListFilter,
  b: PermissionListFilter,
): PermissionListFilter {
  if (a.kind === "all") return b;
  if (b.kind === "all") return a;
  if (a.kind === "only" || b.kind === "only") {
    const [only, other] = a.kind === "only" ? [a, b] : [b, a];
    const keep =
      other.kind === "only"
        ? (name: string) => other.names.includes(name)
        : (name: string) => !other.names.includes(name);
    return { kind: "only", names: only.names.filter(keep) };
  }
  return { kind: "except", names: [...new Set([...a.names, ...b.names])] };
}

/** The names a list grants or denies, wildcard aside. */
function namesIn(list: readonly string[] | undefined): string[] {
  if (!list) return [];
  return list
    .map((entry) => deniedName(entry) ?? entry)
    .filter((name) => name !== PERMISSION_WILDCARD);
}

/**
 * Does a role statement grant the requested permission? The same rules as a
 * key, except that a `"*"` resource key grants nothing: Better Auth, which
 * evaluated custom roles before deny entries existed, only matched it for a
 * resource literally named `"*"`, so honoring it would widen stored roles.
 */
export function checkRolePermission(
  statement: Permission,
  requested: Permission,
): boolean {
  const { [WILDCARD_RESOURCE]: _anyResource, ...ownResources } = statement;
  return checkApiKeyPermission(ownResources, requested);
}
