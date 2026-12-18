/**
 * Virtual MCP Client
 *
 * Factory functions for creating MCP clients from Virtual MCP entities.
 * Shared between Virtual MCP routes and proxy routes for VIRTUAL connections.
 */

import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import {
  getDevConnectionId,
  isDecopilot,
  WellKnownOrgMCPId,
} from "@decocms/shared/sdk";
import { SpanStatusCode } from "@opentelemetry/api";
import { getMcpListCache } from "../mcp-list-cache";
import type { StudioContext } from "../../core/studio-context";
import type { ConnectionEntity } from "../../tools/connection/schema";
import type { VirtualMCPEntity } from "../../tools/virtual/schema";
import { isOrgSharedConnection } from "@decocms/shared/github-repo-scope";
import { namespaceCode } from "@decocms/mcp-utils/aggregate";
import { PassthroughClient } from "./passthrough-client";
import { renderSkillsCatalogBlock } from "./skills-instructions";
import type { VirtualClientOptions } from "./types";

/**
 * Check if a connection would cause a self-reference for a Virtual MCP
 * (i.e., a VIRTUAL connection that references the same Virtual MCP)
 */
function isSelfReferencingVirtual(
  connection: ConnectionEntity,
  virtualMcpId: string | null,
): boolean {
  if (connection.connection_type !== "VIRTUAL") return false;
  if (!virtualMcpId || isDecopilot(virtualMcpId)) return false; // Decopilot agent can't self-reference
  return connection.id === virtualMcpId;
}

/**
 * Create a virtual MCP client from a connection entity
 *
 * @param connection - Connection entity with VIRTUAL type
 * @param ctx - Studio context for creating proxies
 * @param superUser - Whether to use superuser mode for background processes
 * @returns Client instance with aggregated tools, resources, and prompts
 */
export async function createVirtualClient(
  connection: ConnectionEntity,
  ctx: StudioContext,
  superUser = false,
): Promise<Client> {
  // Virtual MCP ID is the connection ID
  const virtualMcpId = connection.id;

  // Load virtual MCP entity
  const virtualMcp = await ctx.storage.virtualMcps.findById(virtualMcpId);
  if (!virtualMcp) {
    throw new Error(`Virtual MCP not found: ${virtualMcpId}`);
  }

  // Create client from virtual MCP entity
  return createVirtualClientFrom(virtualMcp, ctx, superUser);
}

/**
 * Board tools a coding agent (one with a checkout) is granted at runtime so it
 * can surface a PR it opens as a card in review. Narrow on purpose: never
 * REVIEW_DECISION or PROMOTE — an agent must not sign off on its own work.
 */
const CODE_AGENT_BOARD_TOOLS = [
  "TASK_BOARD_ITEM_LIST",
  "TASK_BOARD_ITEM_CREATE",
  "TASK_BOARD_ITEM_UPDATE",
  "TASK_BOARD_COMMENT_CREATE",
] as const;

/**
 * The scoped SELF connection entry to graft onto a coding agent so it can put a
 * PR it opens into review, or null when the agent isn't a coding agent (no
 * `metadata.repository.url`) or already declares its own SELF connection. Pure
 * so the inject/skip decision is unit-tested without a StudioContext.
 */
export function codeAgentBoardConnection(
  virtualMcp: Pick<
    VirtualMCPEntity,
    "organization_id" | "metadata" | "connections"
  >,
): VirtualMCPEntity["connections"][number] | null {
  const repositoryUrl = (
    virtualMcp.metadata as { repository?: { url?: string } | null } | undefined
  )?.repository?.url;
  if (!virtualMcp.organization_id || !repositoryUrl) return null;
  const selfId = WellKnownOrgMCPId.SELF(virtualMcp.organization_id);
  if (virtualMcp.connections.some((c) => c.connection_id === selfId)) {
    return null;
  }
  return {
    connection_id: selfId,
    selected_tools: [...CODE_AGENT_BOARD_TOOLS],
    selected_resources: null,
    selected_prompts: null,
  };
}

/**
 * Load virtual MCP entity and create passthrough MCP client
 * Uses inclusion mode: only connections specified in virtualMcp.connections are included
 *
 * @param virtualMcp - Virtual MCP entity from database
 * @param ctx - Studio context for creating proxies
 * @param superUser - Whether to use superuser mode for background processes
 * @returns Client instance with aggregated tools, resources, and prompts
 */
export async function createVirtualClientFrom(
  virtualMcp: VirtualMCPEntity,
  ctx: StudioContext,
  superUser = false,
  options?: {
    listTimeoutMs?: number;
    includeSkillsCatalog?: boolean;
    /**
     * Pre-resolved connections to prepend to the aggregated set — e.g. the
     * ephemeral per-user dev-server connection (`dev_<id>`). Prepended so they
     * shadow same-named virtual-mcp tools (the aggregator dedups first-wins).
     */
    additionalConnections?: ConnectionEntity[];
  },
): Promise<PassthroughClient> {
  // Inclusion mode: use only the connections specified in virtual MCP
  const connectionIds = virtualMcp.connections.map((c) => c.connection_id);

  // Settled: one connection lookup failing must not drop every other connection's tools.
  const allConnections = await ctx.tracer.startActiveSpan(
    "studio.virtual_mcp.load_connections",
    {
      attributes: {
        "virtual_mcp.id": virtualMcp.id ?? "decopilot",
        "virtual_mcp.connection_count": connectionIds.length,
      },
    },
    async (span) => {
      const settled = await Promise.allSettled(
        connectionIds.map((connId) => ctx.storage.connections.findById(connId)),
      );
      const failures = settled.filter(
        (r): r is PromiseRejectedResult => r.status === "rejected",
      );
      if (failures.length > 0) {
        span.setStatus({
          code: SpanStatusCode.ERROR,
          message: `${failures.length}/${settled.length} connection lookups failed`,
        });
        for (const failure of failures) {
          span.recordException(failure.reason as Error);
          console.error(
            `[virtual-mcp] failed to load a connection for virtual MCP ${virtualMcp.id ?? "decopilot"}:`,
            failure.reason,
          );
        }
      } else {
        span.setStatus({ code: SpanStatusCode.OK });
      }
      span.end();
      return settled.map((r) => (r.status === "fulfilled" ? r.value : null));
    },
  );

  // Filter out inactive connections and self-referencing VIRTUAL connections
  const loadedConnections = allConnections.filter(
    (conn): conn is ConnectionEntity =>
      conn !== null &&
      conn.status === "active" &&
      !isSelfReferencingVirtual(conn, virtualMcp.id),
  );

  // Prepend caller-provided connections (e.g. the ephemeral dev-server
  // connection for a dev-capable agent). Prepended so their tools win the
  // aggregator's first-occurrence-wins dedup over any same-named tool.
  if (options?.additionalConnections?.length) {
    loadedConnections.unshift(...options.additionalConnections);
  }

  // Org-shared repo connections ("Add repo" in the sidebar) are available to
  // every agent by default. Appended (not the agent's own, so all their tools
  // are exposed), deduped, and guarded on a real org so the well-known agents
  // (Decopilot, which resolves with no org) don't fan them in.
  // ponytail: one slug-filtered connections.list per client build; memoize in
  // createRequestCachedVirtualMcps like virtualMcps.list if this path gets hot.
  if (virtualMcp.organization_id) {
    const existingIds = new Set(loadedConnections.map((c) => c.id));
    const { items } = await ctx.storage.connections.list(
      virtualMcp.organization_id,
      { slug: "mcp-github" },
    );
    for (const conn of items) {
      if (
        conn.status === "active" &&
        !existingIds.has(conn.id) &&
        isOrgSharedConnection(conn)
      ) {
        loadedConnections.push(conn);
      }
    }
  }

  // Agent runtimes opt into the skill catalog: enumerate the org's skills now
  // (async — the sync getInstructions() can't) and stash the rendered block so
  // it reaches both hosted Decopilot and native coding-agent terminals. Cheap:
  // the public portion is cached process-wide. Skipped for non-agent consumers
  // (e.g. the home-next-actions prompt poll).
  const skillsBlock = options?.includeSkillsCatalog
    ? ((await renderSkillsCatalogBlock(ctx, virtualMcp)) ?? undefined)
    : undefined;

  // Graft scoped board access onto a coding agent at runtime (see codeAgentBoardConnection).
  let effectiveVirtualMcp = virtualMcp;
  const boardConn = codeAgentBoardConnection(virtualMcp);
  if (
    boardConn &&
    !loadedConnections.some((c) => c.id === boardConn.connection_id)
  ) {
    const self = await ctx.storage.connections.findById(
      boardConn.connection_id,
      virtualMcp.organization_id,
    );
    if (self && self.status === "active") {
      loadedConnections.push(self);
      effectiveVirtualMcp = {
        ...virtualMcp,
        connections: [...virtualMcp.connections, boardConn],
      };
    }
  }

  // Build aggregator options
  const clientOptions: VirtualClientOptions = {
    connections: loadedConnections,
    virtualMcp: effectiveVirtualMcp,
    superUser,
    mcpListCache: getMcpListCache() ?? undefined,
    listTimeoutMs: options?.listTimeoutMs,
    skillsBlock,
  };

  return new PassthroughClient(clientOptions, ctx);
}

/**
 * The connections `/mcp/virtual-mcp/<agentId>` can route a call to, with the
 * tools it exposes from each (null is every tool): the agent's own rows, the
 * org-shared repo connections and the coding-agent board grant
 * ({@link createVirtualClientFrom}), and the acting user's dev connection (the
 * route). A key for that surface is scoped to this, so it has to follow any
 * connection those add.
 *
 * A row that is another agent is replaced by that agent's own connections:
 * its calls are authorized per inner connection, never under the agent's id,
 * so a key naming the agent would grant nothing there and, through
 * `agentKeyCovers`, could reach inner tools a role denies.
 */
export async function virtualMcpExposedTools(
  virtualMcp: VirtualMCPEntity,
  ctx: StudioContext,
): Promise<Record<string, string[] | null>> {
  const exposed = await aggregatedConnections(virtualMcp, ctx, new Set());
  if (virtualMcp.id) exposed[getDevConnectionId(virtualMcp.id)] = null;
  return exposed;
}

/** {@link virtualMcpExposedTools} less the route's dev connection. */
async function aggregatedConnections(
  virtualMcp: VirtualMCPEntity,
  ctx: StudioContext,
  seen: Set<string>,
): Promise<Record<string, string[] | null>> {
  if (virtualMcp.id) seen.add(virtualMcp.id);
  const exposed: Record<string, string[] | null> = {};
  const nested: Array<{ agent: VirtualMCPEntity; selected: string[] | null }> =
    [];
  for (const row of virtualMcp.connections) {
    const agent = await ctx.storage.virtualMcps.findById(
      row.connection_id,
      virtualMcp.organization_id ?? undefined,
    );
    if (!agent) {
      exposed[row.connection_id] = row.selected_tools ?? null;
    } else if (
      agent.organization_id === virtualMcp.organization_id &&
      agent.status === "active" &&
      agent.id &&
      !seen.has(agent.id)
    ) {
      nested.push({ agent, selected: row.selected_tools ?? null });
    }
  }
  if (virtualMcp.organization_id) {
    const { items } = await ctx.storage.connections.list(
      virtualMcp.organization_id,
      { slug: "mcp-github" },
    );
    for (const conn of items) {
      if (
        conn.status === "active" &&
        !(conn.id in exposed) &&
        isOrgSharedConnection(conn)
      ) {
        exposed[conn.id] = null;
      }
    }
  }
  const boardConn = codeAgentBoardConnection(virtualMcp);
  if (boardConn && !(boardConn.connection_id in exposed)) {
    exposed[boardConn.connection_id] = boardConn.selected_tools ?? null;
  }
  for (const { agent, selected } of nested) {
    // A copy per branch: `seen` only stops a cycle, not a sibling's reuse.
    const inner = await aggregatedConnections(agent, ctx, new Set(seen));
    for (const [id, tools] of Object.entries(inner)) {
      // The row's selection names the nested agent's aggregated tools,
      // `<namespaceCode(connectionId)>_<tool>`.
      const prefix = `${namespaceCode(id)}_`;
      const picked =
        selected === null
          ? tools
          : selected
              .filter((name) => name.startsWith(prefix))
              .map((name) => name.slice(prefix.length))
              .filter((tool) => tools === null || tools.includes(tool));
      if (picked !== null && picked.length === 0) continue;
      const current = exposed[id];
      exposed[id] =
        picked === null || current === null
          ? null
          : [...new Set([...(current ?? []), ...picked])];
    }
  }
  return exposed;
}

/**
 * Create the tool gateway for an ephemeral subagent backed by one concrete
 * MCP connection. No Virtual MCP row is created or required: the connection
 * itself supplies the subagent's complete MCP scope for this run.
 */
export function createConnectionClient(
  connection: ConnectionEntity,
  ctx: StudioContext,
  superUser = false,
  options?: { listTimeoutMs?: number },
): PassthroughClient {
  if (connection.connection_type === "VIRTUAL") {
    throw new Error(
      `Concrete MCP connection required, received Virtual MCP: ${connection.id}`,
    );
  }

  const description = connection.description?.trim();
  const instructions = [
    `You are an ephemeral specialist for the "${connection.title}" MCP connection (ID: ${connection.id}).`,
    description || undefined,
  ]
    .filter((part): part is string => part !== undefined)
    .join("\n\n");

  return new PassthroughClient(
    {
      connections: [connection],
      superUser,
      mcpListCache: getMcpListCache() ?? undefined,
      listTimeoutMs: options?.listTimeoutMs,
      instructions,
    },
    ctx,
  );
}

// Re-export types and utilities
export { type VirtualClientOptions } from "./types";
