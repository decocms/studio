/**
 * Shared utility to fetch tools from an MCP connection
 *
 * Used by create/update to populate tools at save time.
 * Supports HTTP, SSE, and STDIO transports based on connection_type.
 */

import { serviceTokenFor } from "../../mcp-clients/outbound/service-tokens";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { sharedJsonSchemaValidator } from "@decocms/mcp-utils";
import { SSEClientTransport } from "@modelcontextprotocol/sdk/client/sse.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { secretFieldsFromStateSchema } from "@decocms/shared/sdk";
import { getSettings } from "../../settings";
import {
  createNoRedirectFetch,
  guardAgainstPrivateUrl,
} from "../../mcp-clients/url-security";
import {
  buildAuthorizationHeaderValue,
  sanitizeCustomHeaders,
} from "@/mcp-clients/outbound/headers";
import type { ConnectionParameters, ToolDefinition } from "./schema";
import { isStdioParameters } from "./schema";

/**
 * Minimal connection data needed for tool fetching
 */
export interface ConnectionForToolFetch {
  id: string;
  title: string;
  connection_type: "HTTP" | "SSE" | "Websocket" | "STDIO" | "VIRTUAL";
  connection_url?: string | null;
  connection_token?: string | null;
  connection_headers?: ConnectionParameters | null;
}

/**
 * Result of fetching data from an MCP connection
 */
export interface FetchedMCPData {
  tools: ToolDefinition[] | null;
  scopes: string[] | null;
  /** Null when MCP_CONFIGURATION is missing or failed: callers keep what they stored. */
  secretFields?: string[] | null;
  secretDelivery?: "fetch" | null;
}

/**
 * Fetches tools and configuration scopes from an MCP connection server.
 * Supports HTTP, SSE, and STDIO transports based on connection_type.
 * VIRTUAL connections return null since tools are fetched dynamically at runtime.
 *
 * @param connection - Connection details for connecting to MCP
 * @returns Fetched tools and scopes, or null if fetch failed or not applicable
 */
export async function fetchToolsFromMCP(
  connection: ConnectionForToolFetch,
): Promise<FetchedMCPData | null> {
  switch (connection.connection_type) {
    case "STDIO":
      return fetchToolsFromStdioMCP(connection);
    case "HTTP":
    case "Websocket":
      return fetchToolsFromHttpMCP(connection);
    case "SSE":
      return fetchToolsFromSSEMCP(connection);
    case "VIRTUAL":
      // VIRTUAL connections aggregate tools from their underlying Virtual MCP
      // Tools are fetched dynamically at runtime, not cached at creation time
      return null;
    default:
      return null;
  }
}

/**
 * Builds the request headers (bearer token + custom headers) shared by the
 * HTTP and SSE transports. `connection_headers` is typed as a union with
 * STDIO params, so narrow it with `isStdioParameters` instead of casting.
 */
/**
 * Races `promise` against a timeout, clearing the timer either way so a
 * resolved/rejected call doesn't leave a dangling timeout running for the
 * full duration (these fetches happen per-connection on create/update).
 */
async function withTimeout<T>(
  promise: Promise<T>,
  ms: number,
  message: string,
): Promise<T> {
  let timer: ReturnType<typeof setTimeout>;
  const timeoutPromise = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error(message)), ms);
  });
  try {
    return await Promise.race([promise, timeoutPromise]);
  } finally {
    clearTimeout(timer!);
  }
}

export function buildConnectionRequestHeaders(
  connection: ConnectionForToolFetch,
): Record<string, string> {
  const headers: Record<string, string> = {
    "Content-Type": "application/json",
  };

  const serviceToken = serviceTokenFor(connection.connection_url);
  if (connection.connection_token) {
    headers.Authorization = buildAuthorizationHeaderValue(
      connection.connection_token,
    );
  } else if (serviceToken) {
    headers.Authorization = `Bearer ${serviceToken}`;
  }

  const params = connection.connection_headers;
  if (params && !isStdioParameters(params) && params.headers) {
    // Drop an unsafe/oversized header instead of failing the whole fetch.
    Object.assign(headers, sanitizeCustomHeaders(params.headers));
  }

  return headers;
}

/**
 * Maps a `listTools()` result into our stored `ToolDefinition[]` shape.
 * Shared by the HTTP and SSE fetchers, which map identically; STDIO omits
 * the `additionalProperties` relaxation since its output schemas aren't
 * meant to be lenient the same way a remote server's are.
 */
function mapListedTools(
  tools: Array<{
    name: string;
    description?: string;
    inputSchema?: unknown;
    outputSchema?: Record<string, unknown>;
    annotations?: unknown;
    _meta?: unknown;
  }>,
  { relaxOutputSchema }: { relaxOutputSchema: boolean },
): ToolDefinition[] | null {
  if (tools.length === 0) return null;
  return tools.map((tool) => ({
    name: tool.name,
    description: tool.description ?? undefined,
    inputSchema: tool.inputSchema ?? {},
    outputSchema: tool.outputSchema
      ? relaxOutputSchema
        ? // We strive to have lenient output schemas, so allow additional properties
          { ...tool.outputSchema, additionalProperties: true }
        : tool.outputSchema
      : undefined,
    annotations: tool.annotations ?? undefined,
    _meta: tool._meta ?? undefined,
  })) as ToolDefinition[];
}

/**
 * Scopes and secret fields from MCP_CONFIGURATION (null when it fails); non-string scopes are dropped because parseScope splits them.
 */
export async function fetchConfigurationFromMCP(client: Client): Promise<{
  scopes: string[] | null;
  secretFields: string[] | null;
  secretDelivery: "fetch" | null;
}> {
  try {
    const configResult = await withTimeout(
      client.callTool({ name: "MCP_CONFIGURATION", arguments: {} }),
      5_000,
      "MCP_CONFIGURATION timeout",
    );
    if (!configResult.isError && Array.isArray(configResult.content)) {
      const textContent = configResult.content.find(
        (c: { type: string }) => c.type === "text",
      );
      if (textContent && "text" in textContent) {
        const config = JSON.parse(String(textContent.text));
        const scopes =
          Array.isArray(config?.scopes) &&
          config.scopes.length > 0 &&
          config.scopes.every((scope: unknown) => typeof scope === "string")
            ? (config.scopes as string[])
            : null;
        return {
          scopes,
          secretFields: secretFieldsFromStateSchema(config?.stateSchema),
          secretDelivery: config?.secretDelivery === "fetch" ? "fetch" : null,
        };
      }
    }
  } catch {
    // MCP_CONFIGURATION not implemented or failed — not all MCPs support it
  }
  return { scopes: null, secretFields: null, secretDelivery: null };
}

/**
 * Shared connect/listTools/scopes/close flow for the HTTP and SSE
 * transports, which differ only in transport class, label, and timeout.
 */
async function fetchToolsFromRemoteMCP(
  connection: ConnectionForToolFetch,
  options: {
    label: string;
    timeoutMs: number;
    createTransport: (
      url: URL,
      headers: Record<string, string>,
    ) => StreamableHTTPClientTransport | SSEClientTransport;
  },
): Promise<FetchedMCPData | null> {
  if (!connection.connection_url) {
    console.error(`${options.label} connection ${connection.id} missing URL`);
    return null;
  }

  // connection_url is user-supplied — without this guard a connection
  // create/update call could reach a private/metadata address that the
  // registry discovery flow already blocks for the same URL.
  const guardError = await guardAgainstPrivateUrl(connection.connection_url);
  if (guardError) {
    console.error(
      `Blocked ${options.label} connection ${connection.id}: ${guardError}`,
    );
    return null;
  }

  let client: Client | null = null;

  try {
    const headers = buildConnectionRequestHeaders(connection);
    const transport = options.createTransport(
      new URL(connection.connection_url),
      headers,
    );

    client = new Client(
      { name: "mcp-cms-tool-fetcher", version: "1.0.0" },
      { jsonSchemaValidator: sharedJsonSchemaValidator },
    );

    const timeoutMessage = `${options.label} connection timeout`;
    await withTimeout(
      client.connect(transport),
      options.timeoutMs,
      timeoutMessage,
    );
    const result = await withTimeout(
      client.listTools(),
      options.timeoutMs,
      timeoutMessage,
    );

    const tools = mapListedTools(result.tools ?? [], {
      relaxOutputSchema: true,
    });

    return { tools, ...(await fetchConfigurationFromMCP(client)) };
  } catch (error) {
    console.error(
      `Failed to fetch tools from ${options.label} connection ${connection.id}:`,
      error,
    );
    return null;
  } finally {
    try {
      if (client && typeof client.close === "function") {
        await client.close();
      }
    } catch (error) {
      console.warn(
        `Failed to close ${options.label} client for ${connection.id}:`,
        error,
      );
    }
  }
}

/**
 * Fetch tools from an HTTP-based MCP connection
 */
function fetchToolsFromHttpMCP(
  connection: ConnectionForToolFetch,
): Promise<FetchedMCPData | null> {
  return fetchToolsFromRemoteMCP(connection, {
    label: "HTTP",
    timeoutMs: 10_000,
    createTransport: (url, headers) =>
      new StreamableHTTPClientTransport(url, {
        requestInit: { headers },
        fetch: createNoRedirectFetch(),
      }),
  });
}

/**
 * Fetch tools from an SSE-based MCP connection
 */
function fetchToolsFromSSEMCP(
  connection: ConnectionForToolFetch,
): Promise<FetchedMCPData | null> {
  return fetchToolsFromRemoteMCP(connection, {
    label: "SSE",
    timeoutMs: 15_000,
    createTransport: (url, headers) =>
      new SSEClientTransport(url, {
        requestInit: { headers },
        fetch: createNoRedirectFetch(),
      }),
  });
}

/**
 * Fetch tools from a STDIO-based MCP connection.
 * Guarded by localMode — STDIO spawns arbitrary commands as child processes.
 */
async function fetchToolsFromStdioMCP(
  connection: ConnectionForToolFetch,
): Promise<FetchedMCPData | null> {
  // Defense-in-depth: callers should check localMode before reaching here,
  // but reject anyway to prevent any code path from spawning commands in
  // production deployments.
  if (!getSettings().localMode) {
    console.error(
      `[fetch-tools] Blocked STDIO spawn for ${connection.id}: not in local mode`,
    );
    return null;
  }

  const stdioParams = isStdioParameters(connection.connection_headers)
    ? connection.connection_headers
    : null;

  if (!stdioParams) {
    console.error(`STDIO connection ${connection.id} missing parameters`);
    return null;
  }

  let client: Client | null = null;

  try {
    const transport = new StdioClientTransport({
      command: stdioParams.command,
      args: stdioParams.args,
      env: stdioParams.envVars,
      cwd: stdioParams.cwd,
    });

    client = new Client(
      {
        name: "mcp-cms-tool-fetcher",
        version: "1.0.0",
      },
      { jsonSchemaValidator: sharedJsonSchemaValidator },
    );

    await withTimeout(client.connect(transport), 10_000, "Tool fetch timeout");
    const result = await withTimeout(
      client.listTools(),
      10_000,
      "Tool fetch timeout",
    );

    const tools = mapListedTools(result.tools ?? [], {
      relaxOutputSchema: false,
    });

    return { tools, ...(await fetchConfigurationFromMCP(client)) };
  } catch (error) {
    console.error(
      `Failed to fetch tools from STDIO connection ${connection.id}:`,
      error,
    );
    return null;
  } finally {
    try {
      if (client && typeof client.close === "function") {
        await client.close();
      }
    } catch (error) {
      console.warn(`Failed to close STDIO client for ${connection.id}:`, error);
    }
  }
}
