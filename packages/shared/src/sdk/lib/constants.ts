/**
 * Well-known MCP Constants
 *
 * Single source of truth for well-known MCP IDs and connection definitions.
 * This module provides constants and factory functions for creating standard MCP connections.
 */

import type {
  ConnectionCreateData,
  ConnectionEntity,
} from "../types/connection";
import type {
  VirtualMCPCreateData,
  VirtualMCPEntity,
} from "../types/virtual-mcp";

/**
 * Well-known MCP connection ID generators (org-scoped)
 *
 * These generate org-prefixed connection IDs for well-known MCPs.
 * Example: WellKnownOrgMCPId.SELF("my-org") => "my-org_self"
 */
export const WellKnownOrgMCPId = {
  /** Self/management MCP - used for management tools (monitoring, organization, user, collections) */
  SELF: (org: string) => `${org}_self`,
  /** Deco Store registry */
  REGISTRY: (org: string) => `${org}_registry`,
  /** Community MCP registry */
  COMMUNITY_REGISTRY: (org: string) => `${org}_community-registry`,
  /** Dev Assets MCP - local file storage for development */
  DEV_ASSETS: (org: string) => `${org}_dev-assets`,
  /** Site Diagnostics agent (note: prefix-first format, not org-first) */
  SITE_DIAGNOSTICS: (org: string) => `site-diagnostics_${org}`,
  /** Reports MCP */
  REPORTS: (org: string) => `${org}_commerce-discovery`,
  /** Store-diagnosis engine behind the Plan page */
  PLAN_DIAGNOSIS: (org: string) => `${org}_plan-diagnosis`,
};

// Public origin for the Reports (reports) service. Deliberately the
// stable custom domain, NOT the Cloudflare `workers.dev` URL, so the service can
// move off Workers later by just repointing DNS — no code change or data
// migration. This is only the prod default: both the write/claim path
// (auth-client.ts's .origin) and the read-path "Store Report" connection URL
// (getWellKnownReportsConnection below, via its connectionUrl param)
// are overridable per-deploy through REPORTS_INTERNAL_API_URL (or the legacy
// COMMERCE_DISCOVERY_INTERNAL_API_URL), so
// staging derives both from reports-stg.decocms.com instead.
export const REPORTS_MCP_URL = "https://reports.decocms.com/api/v2/mcp";
export const REPORTS_TOOL_NAME = "get_my_diagnostic";
export const REPORTS_ICON = "https://github.com/decocms.png";

/**
 * Frontend connection ID for the self/management MCP endpoint.
 * Use this constant when calling the builtin management tools from the frontend.
 * The endpoint is exposed at /mcp/self.
 */
export const SELF_MCP_ALIAS_ID = "self";

/**
 * Frontend connection ID for the dev-assets MCP endpoint.
 * Use this constant when calling object storage tools from the frontend in dev mode.
 * The endpoint is exposed at /mcp/dev-assets.
 */
export const DEV_ASSETS_MCP_ALIAS_ID = "dev-assets";

/**
 * Get well-known connection definition for the Management MCP (SELF).
 * The connection URL is dynamic based on the base URL, so this is a function.
 *
 * @param baseUrl - The base URL for the MCP server (e.g., "http://localhost:3000" or "https://studio.example.com")
 * @returns ConnectionCreateData for the Management MCP
 */
export function getWellKnownSelfConnection(
  baseUrl: string,
  orgId: string,
): ConnectionCreateData {
  return {
    id: WellKnownOrgMCPId.SELF(orgId),
    title: "Deco CMS",
    description: "The MCP for the CMS API",
    connection_type: "HTTP",
    // Custom url for targeting this mcp. It's a standalone endpoint that exposes all management tools.
    connection_url: `${baseUrl}/mcp/${SELF_MCP_ALIAS_ID}`,
    icon: "https://assets.decocache.com/mcp/09e44283-f47d-4046-955f-816d227c626f/app.png",
    app_name: "@deco/management-mcp",
    connection_token: null,
    connection_headers: null,
    oauth_config: null,
    configuration_state: null,
    configuration_scopes: null,
    metadata: {
      isDefault: true,
      type: "self",
    },
  };
}

/**
 * Get well-known connection definition for Dev Assets MCP.
 * This is a dev-only MCP that provides local file storage at /data/assets/<org_id>/.
 * It implements the OBJECT_STORAGE_BINDING interface.
 *
 * @param baseUrl - The base URL for the MCP server (e.g., "http://localhost:3000")
 * @param orgId - The organization ID
 * @returns ConnectionCreateData for the Dev Assets MCP
 */
export function getWellKnownDevAssetsConnection(
  baseUrl: string,
  orgId: string,
): ConnectionCreateData {
  return {
    id: WellKnownOrgMCPId.DEV_ASSETS(orgId),
    title: "Local Files",
    description:
      "Local file storage for development. Files are stored in /data/assets/.",
    connection_type: "HTTP",
    connection_url: `${baseUrl}/mcp/${DEV_ASSETS_MCP_ALIAS_ID}`,
    // Folder icon
    icon: "https://api.iconify.design/lucide/folder.svg?color=%23888",
    app_name: "@deco/dev-assets-mcp",
    app_id: null,
    connection_token: null,
    connection_headers: null,
    oauth_config: null,
    configuration_state: null,
    configuration_scopes: null,
    metadata: {
      isFixed: true,
      devOnly: true,
      type: "dev-assets",
    },
  };
}

/**
 * Build a paired `{ is, get }` helper for an org-scoped well-known agent id
 * of shape `${prefix}${orgId}`. Centralizes the trivial check/slice/format
 * logic that every well-known agent used to hand-roll.
 *
 * `is(id)` returns the orgId when `id` matches the prefix; `null` otherwise.
 * `get(orgId)` mints the well-known id.
 */
function createWellKnownAgentPrefix(prefix: string): {
  is: (id: string | null | undefined) => string | null;
  get: (organizationId: string) => string;
} {
  return {
    is(id) {
      if (!id) return null;
      if (!id.startsWith(prefix)) return null;
      return id.slice(prefix.length) || null;
    },
    get(organizationId) {
      return `${prefix}${organizationId}`;
    },
  };
}

/**
 * Build a well-known agent VirtualMCPEntity with sensible defaults
 * (status active, system creator, empty connections, etc.). Only the
 * id/title/description/icon and optional instructions vary across agents.
 */
function defineWellKnownAgentVMCP(opts: {
  id: string;
  organizationId: string;
  title: string;
  description: string;
  icon: string;
  instructions?: string | null;
  ui?: VirtualMCPEntity["metadata"] extends { ui?: infer U } ? U : never;
}): VirtualMCPEntity {
  return {
    id: opts.id,
    organization_id: opts.organizationId,
    title: opts.title,
    description: opts.description,
    icon: opts.icon,
    status: "active",
    created_at: new Date().toISOString(),
    updated_at: new Date().toISOString(),
    created_by: "system",
    updated_by: undefined,
    metadata: {
      instructions: opts.instructions ?? null,
      ...(opts.ui ? { ui: opts.ui } : {}),
    },
    pinned: false,
    connections: [],
  };
}

// ---- Decopilot ----
// Default agent. Aggregates no connections — see `storage/virtual.ts` findById.
const decopilotPrefix = createWellKnownAgentPrefix("decopilot_");
export const isDecopilot = decopilotPrefix.is;
export const getDecopilotId = decopilotPrefix.get;

/**
 * MCP servers that accept only Claude Code's OAuth client. The user signs in
 * through Claude Code in a short-lived sandbox, and sandboxed runs call the
 * server directly with the stored token instead of through Studio's proxy.
 * A host list; detect a rejected client registration once more servers need it.
 */
const SANDBOX_SIGN_IN_HOSTS = new Set(["mcp.figma.com"]);

export function signsInFromSandbox(url: string | null | undefined): boolean {
  if (!url) return false;
  try {
    return SANDBOX_SIGN_IN_HOSTS.has(new URL(url).hostname);
  } catch {
    return false;
  }
}

// ---- Dev connection (ephemeral sandbox dev-server) ----
// Synthetic, never-persisted connection id pointing at an agent's running
// sandbox dev server: `dev_<virtualMcpId>`. Resolved per-acting-user at request
// time (see apps/api/src/api/routes/dev-connection.ts). Mirrors the `_self`
// synthetic-id bypass in the proxy. `dev_` doesn't collide with other
// well-known ids (`*_self`, `*_dev-assets` uses a hyphen).
const devConnectionPrefix = createWellKnownAgentPrefix("dev_");
/** Mint the synthetic dev-connection id for an agent (virtual MCP) id. */
export const getDevConnectionId = devConnectionPrefix.get;
/** Returns the agent id when `id` is a `dev_<agentId>` connection id; else null. */
export const parseDevConnectionId = devConnectionPrefix.is;

// ---- deco Editor connection (well-known, behind the `editor_v8` org flag) ----
// Synthetic, never-persisted connection id `editor_<organizationId>` for the
// deco Editor MCP. Resolved at request time by the connection storage, only
// when the org has `editor_v8` on; otherwise the id resolves to nothing, as
// any unknown id does. No stored credential: the proxy's per-user
// `x-studio-token` is the editor's auth. `editor_` collides with no other id.
const editorConnectionPrefix = createWellKnownAgentPrefix("editor_");
/** The well-known deco Editor connection id of an org. */
export const getEditorConnectionId = editorConnectionPrefix.get;
/** Returns the org id when `id` is an `editor_<orgId>` connection id; else null. */
export const parseEditorConnectionId = editorConnectionPrefix.is;

/**
 * The deco Editor's origin: the first entry of the MCP App URL allowlist
 * (`mcpAppUrlOrigins`) when it is a plain https origin (http only for
 * localhost dev), else null — no allowlisted origin, no connection.
 */
export function editorConnectionOrigin(
  allowedOrigins: readonly string[] | undefined,
): string | null {
  const first = allowedOrigins?.[0];
  if (!first) return null;
  let url: URL;
  try {
    url = new URL(first);
  } catch {
    return null;
  }
  if (url.origin !== first) return null;
  const local = /^(localhost|127\.0\.0\.1|\[::1\])$/.test(url.hostname);
  if (url.protocol !== "https:" && !(local && url.protocol === "http:")) {
    return null;
  }
  return url.origin;
}

/**
 * Marks the entity `getWellKnownEditorConnection` built (a symbol: no database
 * row or JSON body can carry it; object spread keeps it). The proxy sends the
 * viewer's editor app token only to a branded entity.
 */
const EDITOR_CONNECTION_BRAND: unique symbol = Symbol("deco-editor-connection");

/** Is `entity` the in-memory deco Editor connection (not a stored row)? */
export function isWellKnownEditorConnection(entity: object): boolean {
  return (entity as Record<symbol, unknown>)[EDITOR_CONNECTION_BRAND] === true;
}

/**
 * Connection ids a stored connection of `organizationId` may not take, so
 * nothing can pose as a built-in: the ids Studio mints in memory
 * (`editor_<org>`, `decopilot_<org>`, `dev_<agent>`) and any `*_self` except
 * the org's own `<org>_self`, the management connection `seedOrgDb` stores
 * for every org (the proxy serves it in memory and checks its org).
 */
export function isReservedConnectionId(
  id: string,
  organizationId?: string | null,
): boolean {
  return (
    id.startsWith("editor_") ||
    id.startsWith("decopilot_") ||
    id.startsWith("dev_") ||
    (id.endsWith("_self") &&
      (!organizationId || id !== WellKnownOrgMCPId.SELF(organizationId)))
  );
}

/** The in-memory deco Editor connection of an org, served from `origin`. */
export function getWellKnownEditorConnection(
  organizationId: string,
  origin: string,
): ConnectionEntity {
  const now = new Date().toISOString();
  const entity: ConnectionEntity = {
    id: getEditorConnectionId(organizationId),
    organization_id: organizationId,
    title: "deco Editor",
    description: "Edit your v8 sites: pages, assets, releases and hosting.",
    icon: null,
    app_name: "deco-editor",
    app_id: null,
    slug: null,
    connection_type: "HTTP",
    connection_url: `${origin}/mcp`,
    connection_token: null,
    connection_headers: null,
    oauth_config: null,
    configuration_state: null,
    configuration_scopes: null,
    // isFixed: the delete tool refuses it (it has no row to delete).
    metadata: { isDefault: true, isFixed: true, type: "editor" },
    // null: tools are discovered live through the proxy.
    tools: null,
    bindings: null,
    status: "active",
    created_at: now,
    updated_at: now,
    created_by: "system",
  };
  Object.defineProperty(entity, EDITOR_CONNECTION_BRAND, {
    value: true,
    enumerable: true,
  });
  return entity;
}

/** The Super Agent (Decopilot) brand glyph — the capybara. */
export const SUPER_AGENT_ICON_URL =
  "https://assets.decocache.com/decocms/fd07a578-6b1c-40f1-bc05-88a3b981695d/f7fc4ffa81aec04e37ae670c3cd4936643a7b269.png";

/** The Reviewer's brand color — shared by its glyph and its avatar badge tint. */
export const REVIEWER_COLOR = "#6366f1";

/** The Reviewer glyph — a code-inspection magnifier, distinguishing its review
 *  thread from the Super Agent capybara on the task card. Deliberately NOT a
 *  checkmark/shield-check: that glyph read as "already verified" even while the
 *  review was still in progress or had failed. */
export const REVIEWER_ICON_URL = `https://api.iconify.design/lucide/file-search.svg?color=${encodeURIComponent(REVIEWER_COLOR)}`;

export function getWellKnownDecopilotVirtualMCP(
  organizationId: string,
): VirtualMCPEntity {
  return defineWellKnownAgentVMCP({
    id: getDecopilotId(organizationId),
    organizationId,
    title: "Super Agent",
    description: "Default agent that aggregates all organization connections",
    icon: SUPER_AGENT_ICON_URL,
    // The org landing IS the Super Agent — it opens on the built-in Overview
    // view (recent team activity) with chat alongside. No bespoke home screen;
    // this is just an agent with a default view, like any other.
    ui: {
      layout: {
        defaultMainView: { type: "overview" },
        chatDefaultOpen: true,
      },
    },
  });
}

// ---- Site Diagnostics ----
const siteDiagnosticsPrefix = createWellKnownAgentPrefix("site-diagnostics_");
export const isSiteDiagnostics = siteDiagnosticsPrefix.is;
export const getSiteDiagnosticsId = siteDiagnosticsPrefix.get;

// ---- Reports ----
const reportsPrefix = createWellKnownAgentPrefix("commerce-discovery_");
export const isReportsAgentId = reportsPrefix.is;
export const getReportsAgentId = reportsPrefix.get;

export function getWellKnownReportsConnection(
  orgId: string,
  authorizationToken: string,
  connectionUrl = REPORTS_MCP_URL,
): ConnectionCreateData {
  return {
    id: WellKnownOrgMCPId.REPORTS(orgId),
    title: "Deco Score",
    description: "Your store's Deco Score",
    connection_type: "HTTP",
    connection_url: connectionUrl,
    icon: REPORTS_ICON,
    app_name: "commerce-discovery",
    app_id: null,
    connection_token: authorizationToken,
    connection_headers: null,
    oauth_config: null,
    configuration_state: null,
    configuration_scopes: null,
    metadata: {
      isDefault: false,
      type: "commerce-discovery",
    },
  };
}

export function getWellKnownReportVirtualMCP(
  orgId: string,
  connectionId = WellKnownOrgMCPId.REPORTS(orgId),
): VirtualMCPCreateData {
  return {
    title: "Deco Score Agent",
    description: "Ask anything about your store's Deco Score",
    icon: REPORTS_ICON,
    status: "active",
    pinned: true,
    metadata: {
      type: "commerce-discovery",
      isDefault: false,
      ui: {
        pinnedViews: [
          {
            connectionId,
            toolName: REPORTS_TOOL_NAME,
            label: "Deco Score",
            icon: REPORTS_ICON,
          },
        ],
        layout: {
          defaultMainView: {
            type: "ext-apps",
            id: connectionId,
            toolName: REPORTS_TOOL_NAME,
          },
          chatDefaultOpen: true,
        },
      },
    },
    connections: [
      {
        connection_id: connectionId,
        // null = every tool the reports MCP exposes. Selecting only the report
        // tool broke every other call the report widget makes through the
        // gateway (rerun_my_diagnostic, start_checkout, share_my_diagnostic):
        // "unknown namespace ... not found by original name in any client".
        // Existing aggregations were backfilled by hand (see PR #5759).
        selected_tools: null,
        selected_resources: null,
        selected_prompts: null,
      },
    ],
  };
}

// ---- Plan diagnosis ----
/** The engine re-reads this connection with the caller's token to confirm it. */
export const PLAN_DIAGNOSIS_SCOPES = [
  "BIGQUERY::*",
  "SELF::CUSTOMER_LAKE_QUERY",
  "SELF::ORGANIZATION_GET",
  "SELF::COLLECTION_CONNECTIONS_GET",
  "SELF::COLLECTION_VIRTUAL_MCP_LIST",
];

/** The engine's configuration: where the store's GA4 export lives. */
export interface PlanDiagnosisState extends Record<string, unknown> {
  BIGQUERY: { __type: "google-big-query"; value: string };
  bigqueryProjectId: string;
  bigqueryDatasetId: string;
}

export function getWellKnownPlanDiagnosisConnection(
  orgId: string,
  connectionUrl: string,
  state: PlanDiagnosisState,
): ConnectionCreateData {
  return {
    id: WellKnownOrgMCPId.PLAN_DIAGNOSIS(orgId),
    title: "Store diagnosis",
    description: "Finds where the store loses sales, for the Plan page",
    connection_type: "HTTP",
    connection_url: connectionUrl,
    icon: null,
    app_name: "plan-diagnosis",
    app_id: null,
    connection_token: null,
    connection_headers: null,
    oauth_config: null,
    configuration_state: state,
    configuration_scopes: [...PLAN_DIAGNOSIS_SCOPES],
    metadata: {
      isDefault: false,
      type: "plan-diagnosis",
    },
  };
}

/**
 * Studio Pack agent ID prefixes (org-scoped), keyed the same as StudioPackAgentId below.
 */
const studioPackAgentPrefixes = {
  AUTOMATION_MANAGER: createWellKnownAgentPrefix("studio-automation-manager_"),
  CONNECTION_MANAGER: createWellKnownAgentPrefix("studio-connection-manager_"),
  API_KEY_MANAGER: createWellKnownAgentPrefix("studio-api-key-manager_"),
  STORE_MANAGER: createWellKnownAgentPrefix("studio-store-manager_"),
  USAGE_MANAGER: createWellKnownAgentPrefix("studio-usage-manager_"),
} as const;

/**
 * Studio Pack agent ID generators (org-scoped)
 */
export const StudioPackAgentId = {
  AUTOMATION_MANAGER: studioPackAgentPrefixes.AUTOMATION_MANAGER.get,
  CONNECTION_MANAGER: studioPackAgentPrefixes.CONNECTION_MANAGER.get,
  API_KEY_MANAGER: studioPackAgentPrefixes.API_KEY_MANAGER.get,
  STORE_MANAGER: studioPackAgentPrefixes.STORE_MANAGER.get,
  USAGE_MANAGER: studioPackAgentPrefixes.USAGE_MANAGER.get,
} as const;

/**
 * Check if a connection or virtual MCP ID is a Studio Pack agent.
 */
export function isStudioPackAgent(id: string | null | undefined): boolean {
  if (!id) return false;
  return Object.values(studioPackAgentPrefixes).some(
    (prefix) => prefix.is(id) !== null,
  );
}

/**
 * Retired Studio Pack agent ID prefixes: agents that used to be installed
 * per-org but no longer exist. Their rows linger in orgs that once had them
 * (the backfill that deletes them is version-gated), so the UI must keep
 * hiding them as scaffolding even though they are no longer part of the pack.
 */
export const RETIRED_STUDIO_PACK_AGENT_ID_PREFIXES = [
  "studio-agent-manager_",
  "studio-task-manager_",
  "studio-brand-manager_",
] as const;

const retiredStudioPackAgentPrefixes =
  RETIRED_STUDIO_PACK_AGENT_ID_PREFIXES.map(createWellKnownAgentPrefix);

/**
 * Check if a connection or virtual MCP ID is a retired Studio Pack agent whose
 * leftover row should be hidden from users.
 */
export function isRetiredStudioPackAgent(
  id: string | null | undefined,
): boolean {
  if (!id) return false;
  return retiredStudioPackAgentPrefixes.some(
    (prefix) => prefix.is(id) !== null,
  );
}

/**
 * Whether a virtual MCP is a project a person works in, rather than plumbing:
 * Decopilot is the org-wide default, Studio Pack agents are code-owned
 * scaffolding. The web's project switcher and the task board's
 * attribution both count projects with this.
 */
export function isScopableProject(project: { id: string }): boolean {
  return (
    !isDecopilot(project.id) &&
    !isStudioPackAgent(project.id) &&
    !isRetiredStudioPackAgent(project.id)
  );
}

export function getWellKnownDecopilotConnection(
  organizationId: string,
): ConnectionEntity {
  const virtual = getWellKnownDecopilotVirtualMCP(organizationId);

  return {
    ...virtual,
    id: virtual.id!,
    connection_type: "VIRTUAL",
    connection_url: `virtual://${virtual.id}`,
    app_name: "decopilot",
    app_id: "decopilot",
    connection_token: null,
    connection_headers: null,
    oauth_config: null,
    configuration_state: null,
    configuration_scopes: null,
    metadata: {
      isDefault: true,
      type: "decopilot",
    },
    tools: [],
    bindings: [],
  };
}
