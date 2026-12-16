/**
 * A custom role's permission map, as the Settings → Roles form edits it.
 *
 * The form shows only part of what a map can hold, so saving rebuilds only
 * the sections the user changed and copies every other entry as stored:
 * `!tool` denials, the `"*"` resource, and keys no tab displays.
 */

import { CONNECTION_SCOPE_KEY } from "@decocms/shared/auth/connection-scope";
import {
  deniedName,
  denyEntry,
  listFromFilter,
  listsAllow,
  PERMISSION_WILDCARD,
  permissionListFilter,
} from "@decocms/shared/auth/permission-list";
import {
  getProjectScope,
  PROJECT_SCOPE_KEY,
  projectScopeFilter,
} from "@decocms/shared/auth/project-scope";

export type PermissionMap = Record<string, string[]>;

const SELF_KEY = "self";
const MODELS_KEY = "models";
const ALL_MODELS = "*:*";

const RESERVED_KEYS: ReadonlySet<string> = new Set([
  SELF_KEY,
  MODELS_KEY,
  PROJECT_SCOPE_KEY,
  CONNECTION_SCOPE_KEY,
]);

interface RolePermissionFields {
  allowAllStaticPermissions: boolean;
  /** `self` entries other than `*`, `!tool` denials included. */
  staticPermissions: string[];
  /** Every non-reserved key's list as stored, `*` and `!tool` included. */
  toolSet: Record<string, string[]>;
  allowAllModels: boolean;
  modelSet: Record<string, string[]>;
  allowAllProjects: boolean;
  projectSet: string[];
  /** Projects hidden from a role that otherwise sees all of them. */
  projectExceptions: string[];
  allowAllConnections: boolean;
  /** Connections left out of an all-connections grant. */
  connectionExceptions: string[];
}

function parseModelEntry(entry: string): [string, string] | null {
  const colon = entry.indexOf(":");
  return colon === -1 ? null : [entry.slice(0, colon), entry.slice(colon + 1)];
}

export function permissionToFields(
  permission: PermissionMap | null | undefined,
): RolePermissionFields {
  const map = permission ?? {};
  const self = map[SELF_KEY] ?? [];

  const toolSet: Record<string, string[]> = {};
  for (const [key, entries] of Object.entries(map)) {
    if (!RESERVED_KEYS.has(key)) toolSet[key] = [...entries];
  }

  // An absent `models` key allows every model; an empty list allows none.
  const models = map[MODELS_KEY];
  const allowAllModels = models === undefined || models.includes(ALL_MODELS);
  const modelSet: Record<string, string[]> = {};
  if (!allowAllModels) {
    for (const entry of models) {
      const parsed = parseModelEntry(entry);
      if (!parsed) continue;
      const [keyId, modelId] = parsed;
      modelSet[keyId] = [...(modelSet[keyId] ?? []), modelId];
    }
  }

  const projectFilter = projectScopeFilter(getProjectScope(map));
  const connectionFilter = permissionListFilter(
    map[CONNECTION_SCOPE_KEY] ?? [],
  );

  return {
    allowAllStaticPermissions: self.includes(PERMISSION_WILDCARD),
    staticPermissions: self.filter((entry) => entry !== PERMISSION_WILDCARD),
    toolSet,
    allowAllModels,
    modelSet,
    allowAllProjects: projectFilter.kind !== "only",
    projectSet: projectFilter.kind === "only" ? projectFilter.names : [],
    projectExceptions:
      projectFilter.kind === "except" ? projectFilter.names : [],
    allowAllConnections: connectionFilter.kind !== "only",
    connectionExceptions:
      connectionFilter.kind === "except" ? connectionFilter.names : [],
  };
}

function sameEntries(a: readonly string[], b: readonly string[]): boolean {
  const left = new Set(a);
  const right = new Set(b);
  return left.size === right.size && [...left].every((x) => right.has(x));
}

function modelEntries(modelSet: Record<string, string[]>): string[] {
  return Object.entries(modelSet).flatMap(([keyId, models]) =>
    models.map((modelId) => `${keyId}:${modelId}`),
  );
}

function setOrDelete(map: PermissionMap, key: string, list: string[] | null) {
  if (list === null) delete map[key];
  else map[key] = list;
}

/**
 * The map to save: `original` with the sections whose fields differ from
 * what `original` loads as rebuilt from `fields`.
 */
export function buildPermission(
  fields: RolePermissionFields,
  original: PermissionMap | null | undefined,
): PermissionMap {
  const base = original ?? {};
  const initial = permissionToFields(base);
  const next: PermissionMap = { ...base };

  if (
    fields.allowAllStaticPermissions !== initial.allowAllStaticPermissions ||
    !sameEntries(fields.staticPermissions, initial.staticPermissions)
  ) {
    const self = [
      ...(fields.allowAllStaticPermissions ? [PERMISSION_WILDCARD] : []),
      ...new Set(fields.staticPermissions),
    ];
    // Basic-usage tools are granted at runtime by AccessControl, so they are
    // intentionally NOT persisted here — only the role's explicit grants are.
    setOrDelete(next, SELF_KEY, self.length > 0 ? self : null);
  }

  for (const key of Object.keys(base)) {
    if (!RESERVED_KEYS.has(key) && !(key in fields.toolSet)) delete next[key];
  }
  for (const [key, entries] of Object.entries(fields.toolSet)) {
    if (RESERVED_KEYS.has(key)) continue;
    if (base[key] && sameEntries(entries, base[key])) continue;
    setOrDelete(next, key, entries.length > 0 ? [...new Set(entries)] : null);
  }

  if (
    fields.allowAllModels !== initial.allowAllModels ||
    !sameEntries(modelEntries(fields.modelSet), modelEntries(initial.modelSet))
  ) {
    // Entries the form can't show (no `key:model` shape) stay on the role.
    const unparsed = (base[MODELS_KEY] ?? []).filter(
      (entry) => entry !== ALL_MODELS && !parseModelEntry(entry),
    );
    next[MODELS_KEY] = fields.allowAllModels
      ? [ALL_MODELS]
      : [...modelEntries(fields.modelSet), ...unparsed];
  }

  if (
    fields.allowAllProjects !== initial.allowAllProjects ||
    !sameEntries(fields.projectSet, initial.projectSet) ||
    !sameEntries(fields.projectExceptions, initial.projectExceptions)
  ) {
    // Omit key = all projects; present = scoped (project-scope.ts).
    setOrDelete(
      next,
      PROJECT_SCOPE_KEY,
      !fields.allowAllProjects
        ? [...fields.projectSet]
        : fields.projectExceptions.length > 0
          ? listFromFilter({ kind: "except", names: fields.projectExceptions })
          : null,
    );
  }

  if (
    fields.allowAllConnections !== initial.allowAllConnections ||
    !sameEntries(fields.connectionExceptions, initial.connectionExceptions)
  ) {
    setOrDelete(
      next,
      CONNECTION_SCOPE_KEY,
      fields.allowAllConnections
        ? [PERMISSION_WILDCARD, ...fields.connectionExceptions.map(denyEntry)]
        : null,
    );
  }

  return next;
}

// ----------------------------------------------------------------------------
// Studio tools (`self`) as the Organization tab toggles them
// ----------------------------------------------------------------------------

interface SelfToolsState {
  allowAll: boolean;
  /** `self` entries other than `*`. */
  entries: string[];
}

function selfList({ allowAll, entries }: SelfToolsState): string[] {
  return allowAll ? [PERMISSION_WILDCARD, ...entries] : entries;
}

/** Whether `state` grants every one of `tools`, denials counted. */
export function selfGrantsAll(
  state: SelfToolsState,
  tools: readonly string[],
): boolean {
  const list = selfList(state);
  return tools.every((tool) => listsAllow([list], tool));
}

/** The `self` tools `state` denies with a `!tool` entry. */
export function selfDeniedTools(state: SelfToolsState): string[] {
  return state.entries.flatMap((entry) => {
    const name = deniedName(entry);
    return name === null ? [] : [name];
  });
}

/**
 * Grant or take away `tools`. Granting lifts their denials. Taking one away
 * from an all-tools grant switches to naming every other tool in
 * `allTools`; denials stay either way.
 */
export function setSelfTools(
  state: SelfToolsState,
  tools: readonly string[],
  enable: boolean,
  allTools: readonly string[],
): SelfToolsState {
  const target = new Set(tools);
  if (enable) {
    const entries = state.entries.filter((entry) => {
      const name = deniedName(entry);
      return name === null || !target.has(name);
    });
    if (!state.allowAll) {
      for (const tool of tools) {
        if (!entries.includes(tool)) entries.push(tool);
      }
    }
    return { allowAll: state.allowAll, entries };
  }
  if (state.allowAll) {
    const denied = new Set(selfDeniedTools(state));
    const granted = [...new Set(allTools)].filter(
      (tool) => !target.has(tool) && !denied.has(tool),
    );
    return {
      allowAll: false,
      entries: [...granted, ...[...denied].map(denyEntry)],
    };
  }
  return {
    allowAll: false,
    entries: state.entries.filter((entry) => !target.has(entry)),
  };
}
