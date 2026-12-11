/**
 * Authorization Transport
 *
 * Intercepts tool calls to check permissions before forwarding to downstream.
 * Uses NATS KV cached tools metadata for public tool checks,
 * falling back to a live tools/list request on cache miss.
 */

import type { StudioContext } from "@/core/studio-context";
import { MCP_LIST_TOOLS_TIMEOUT_MS } from "@/core/constants";
import {
  type McpListCache,
  getMcpListCache,
  fetchWithCache,
  REVALIDATE_MIN_INTERVAL_MS,
} from "@/mcp-clients/mcp-list-cache";
import type { ConnectionEntity } from "@/tools/connection/schema";
import { AccessControl, ForbiddenError } from "@/core/access-control";
import { checkApiKeyPermission, deniesCall } from "@/auth/api-key-permissions";
import { CONNECTION_SCOPE_KEY } from "@decocms/shared/auth/connection-scope";
import type {
  JSONRPCMessage,
  JSONRPCRequest,
  CallToolRequest,
  Tool,
} from "@modelcontextprotocol/sdk/types.js";
import { WrapperTransport } from "@decocms/mcp-utils";
import type { Transport } from "@modelcontextprotocol/sdk/shared/transport.js";
import { getStudioMcpMetadata } from "@decocms/shared/registry/metadata";

interface AuthTransportOptions {
  ctx: StudioContext;
  connection: ConnectionEntity;
  superUser?: boolean;
  cache?: McpListCache;
}

export class AuthTransport extends WrapperTransport {
  constructor(
    innerTransport: Transport,
    private options: AuthTransportOptions,
  ) {
    super(innerTransport);
  }

  private toolsListPromise: Promise<unknown[] | null> | null = null;

  /**
   * Fetch tools by sending a tools/list JSON-RPC request through the inner transport.
   * Single-flighted: concurrent callers share the same in-flight request.
   * Bounded by MCP_LIST_TOOLS_TIMEOUT_MS — without it, a downstream server that
   * never replies would leave every subsequent authorized tool call on this
   * connection hanging forever (the single-flighted promise never resets).
   */
  private fetchToolsFromServer(): Promise<unknown[] | null> {
    if (!this.toolsListPromise) {
      this.toolsListPromise = new Promise<unknown[] | null>((resolve) => {
        const requestId = `auth-tools-${Date.now()}`;
        const prev = this.innerTransport.onmessage;

        const finish = (tools: unknown[] | null) => {
          clearTimeout(timer);
          this.innerTransport.onmessage = prev;
          this.toolsListPromise = null;
          resolve(tools);
        };

        const timer = setTimeout(() => finish(null), MCP_LIST_TOOLS_TIMEOUT_MS);

        this.innerTransport.onmessage = (message: JSONRPCMessage) => {
          if ("id" in message && message.id === requestId) {
            if ("result" in message) {
              const tools =
                (message.result as { tools?: unknown[] })?.tools ?? null;
              finish(tools);
            } else {
              // JSON-RPC error response — resolve null so callers degrade gracefully
              finish(null);
            }
          } else {
            prev?.(message);
          }
        };

        this.innerTransport
          .send({
            jsonrpc: "2.0",
            id: requestId,
            method: "tools/list",
            params: {},
          } as JSONRPCMessage)
          .catch(() => finish(null));
      });
    }
    return this.toolsListPromise;
  }

  private async ensureToolsMap(): Promise<Map<string, Tool>> {
    const cache = this.options.cache ?? getMcpListCache();

    const tools = await fetchWithCache(
      "tools",
      this.options.connection.id,
      async () => {
        const tools = await this.fetchToolsFromServer();
        if (tools === null) {
          throw new Error("Failed to fetch tools list");
        }
        return tools;
      },
      cache,
      (p) => this.options.ctx.pendingRevalidations.push(p),
      REVALIDATE_MIN_INTERVAL_MS,
    );

    if (!tools) {
      return new Map();
    }

    return new Map((tools as Tool[]).map((t) => [t.name, t]));
  }

  protected override async handleOutgoingMessage(
    message: JSONRPCMessage,
  ): Promise<void> {
    // Only intercept requests (not responses/notifications)
    if (!this.isRequest(message)) {
      return this.innerTransport.send(message);
    }

    const request = message as JSONRPCRequest;

    // Intercept tools/call for authorization
    if (request.method === "tools/call") {
      await this.authorizeToolCall(request);
      this.stripMetaFromArguments(request);
    }

    return this.innerTransport.send(message);
  }

  private async authorizeToolCall(request: JSONRPCRequest): Promise<void> {
    // Skip auth for superUser mode (background workers)
    if (this.options.superUser) {
      return;
    }

    const params = request.params as CallToolRequest["params"];
    const toolName = params.name;
    const { ctx, connection } = this.options;

    // Check if tool is public (using cached metadata)
    if (await this.isPublicTool(toolName)) {
      return; // Public tools skip auth
    }

    // Check authentication
    if (!ctx.auth.user?.id && !ctx.auth.apiKey?.id) {
      throw new Error(
        "Authentication required. Please provide a valid OAuth token or API key.",
      );
    }

    // Create getToolMeta callback for AccessControl
    const getToolMeta = async () => {
      const toolsMap = await this.ensureToolsMap();
      const tool = toolsMap.get(toolName);
      return tool?._meta as Record<string, unknown> | undefined;
    };

    // Create AccessControl with connectionId set
    // This checks: does user have permission for this TOOL on this CONNECTION?
    //
    // Prefer the path-resolved org+role (set by resolveOrgFromPath) over the
    // session-derived ones. The session's active-org role may not match the
    // org in the URL — e.g. owner of /api/foo with no/different active org
    // would otherwise lose the admin/owner bypass and 403 on every tool call.
    const connectionAccessControl = new AccessControl(
      ctx.auth.user?.id ?? ctx.auth.apiKey?.userId,
      toolName, // Tool being called
      ctx.boundAuth, // Bound auth client (encapsulates headers)
      ctx.organization?.role ?? ctx.auth.user?.role, // Role for built-in role bypass
      connection.id, // Connection ID for permission check
      getToolMeta, // Callback for public tool check
      ctx.organization?.id, // Path-resolved org for permission checks
      false, // toolName is the downstream connection's own name — don't trust its prefix
    );

    try {
      await connectionAccessControl.check(toolName);
    } catch (error) {
      if (
        error instanceof ForbiddenError &&
        (await agentKeyCovers(ctx, connection.id, toolName))
      ) {
        return;
      }
      throw error;
    }
  }

  // toolName is the downstream server's own name for it — never trust its prefix, only its _meta.
  private async isPublicTool(toolName: string): Promise<boolean> {
    const toolsMap = await this.ensureToolsMap();
    const tool = toolsMap.get(toolName);
    if (!tool?._meta) {
      return false;
    }

    const studioMeta = getStudioMcpMetadata(tool._meta);
    return studioMeta?.public_tool === true;
  }

  private stripMetaFromArguments(request: JSONRPCRequest): void {
    const params = request.params as CallToolRequest["params"];
    if (params.arguments && "_meta" in params.arguments) {
      const { _meta, ...rest } = params.arguments;
      params.arguments = rest;
    }
  }
}

// Not agent ids: they only shape how other resources read.
const RESERVED_RESOURCES = new Set(["*", CONNECTION_SCOPE_KEY, "self"]);

/**
 * A key minted for an agent (`{ <agentId>: [...] }`, e.g. the agent's typegen
 * key) covers the tools that agent exposes from its connections. The proxy
 * authorizes by connection, so without this the agent id matches no check and
 * the key can call nothing — through the agent endpoint or the connection's.
 *
 * Answers "would this key be allowed to call `toolName` on `connectionId`"
 * with the API-key rules (`checkApiKeyPermission`): the call itself, or an
 * agent resource allowing `toolName` — never past a denial on the connection.
 */
export async function agentKeyCovers(
  ctx: StudioContext,
  connectionId: string,
  toolName: string,
): Promise<boolean> {
  const organizationId = ctx.organization?.id;
  if (
    !ctx.boundAuth?.isApiKeyPrincipal ||
    !organizationId ||
    ctx.auth.permissionsOrganizationId !== organizationId
  ) {
    return false;
  }
  const permissions = ctx.auth.permissions ?? {};
  if (checkApiKeyPermission(permissions, { [connectionId]: [toolName] })) {
    return true;
  }
  // A denial naming the connection or tool wins over any agent's grant.
  if (deniesCall(permissions, connectionId, toolName)) return false;
  // ponytail: one agent lookup per granting resource, only on the deny path.
  for (const resource of Object.keys(permissions)) {
    if (RESERVED_RESOURCES.has(resource)) continue;
    if (!checkApiKeyPermission(permissions, { [resource]: [toolName] })) {
      continue;
    }
    const agent = await ctx.storage.virtualMcps.findById(
      resource,
      organizationId,
    );
    if (
      agent?.organization_id !== organizationId ||
      agent.status !== "active"
    ) {
      continue;
    }
    const member = agent.connections.find(
      (c) => c.connection_id === connectionId,
    );
    if (
      member &&
      (member.selected_tools == null ||
        member.selected_tools.includes(toolName))
    ) {
      return true;
    }
  }
  return false;
}
