/**
 * Outbound MCP Client Factory
 *
 * Factory functions for creating MCP clients for outbound connections
 * (STDIO, HTTP, Websocket, SSE).
 */

import { getSettings } from "../../settings";
import { AccessControl } from "@/core/access-control";
import { getBaseUrl, getPublicUrl } from "@/core/server-constants";
import type { StudioContext } from "@/core/studio-context";
import { platformIngestUrl } from "@/monitoring/order-platforms";
import { resolveReportsMcpUrl } from "@/tools/reports/auth-client";
import {
  type ConnectionEntity,
  isStdioParameters,
} from "@/tools/connection/schema";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { SSEClientTransport } from "@modelcontextprotocol/sdk/client/sse.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import type { Transport } from "@modelcontextprotocol/sdk/shared/transport.js";
import { buildRequestHeaders, sanitizeCustomHeaders } from "./headers";
import { createClientPool } from "./client-pool";
import { outboundFetchLimiter } from "./concurrency";
import { withFetchDeadlines } from "./fetch-deadlines";
import { internalizeMcpUrl } from "./internalize-url";
import { createStdioTransport } from "./transport-stdio";
import {
  createGuardedRedirectFetch,
  guardAgainstPrivateUrl,
  isPrivateUrl,
} from "../url-security";
import {
  composeTransport,
  AuthTransport,
  MonitoringTransport,
} from "./transports";

// Singleton pool for STDIO connections — child processes must persist across requests.
// Separate from the per-request pool on StudioContext (used by HTTP/SSE).
const stdioPool = createClientPool();

function sameUrl(
  configured: string | null | undefined,
  part: "origin" | "href",
  target: URL,
): boolean {
  return (
    !!configured &&
    URL.canParse(configured) &&
    new URL(configured)[part] === target[part]
  );
}

/**
 * Targets the private-network check skips: Studio's own origin (the self
 * connection); the exact reports, plan-diagnosis and order-ingest MCP URLs
 * Studio writes as connection URLs (exact, so other paths on those services
 * stay checked); and every URL in single-tenant local mode or when the
 * deployment allows private MCP servers (MCP_ALLOW_PRIVATE_URLS).
 */
function isTrustedMcpTarget(url: string): boolean {
  const settings = getSettings();
  if (settings.localMode || settings.mcpAllowPrivateUrls) return true;
  if (!URL.canParse(url)) return false;
  const target = new URL(url);
  const ingestUrl = settings.orderMonitorIngestUrl;
  return (
    [getBaseUrl(), getPublicUrl()].some((studio) =>
      sameUrl(studio, "origin", target),
    ) ||
    [
      resolveReportsMcpUrl(),
      settings.planDiagnosisMcpUrl,
      ingestUrl,
      ingestUrl && platformIngestUrl(ingestUrl, "shopify"),
      ingestUrl && platformIngestUrl(ingestUrl, "wake"),
    ].some((operator) => sameUrl(operator, "href", target))
  );
}

function guardRedirectTarget(url: string): Promise<string | null> {
  return isTrustedMcpTarget(url)
    ? Promise.resolve(null)
    : guardAgainstPrivateUrl(url);
}

/** Rejects saving a remote connection whose URL names a private-network host. */
export function assertConnectionUrlAllowed(
  connectionType: ConnectionEntity["connection_type"],
  url: string | null | undefined,
): void {
  if (
    connectionType !== "HTTP" &&
    connectionType !== "SSE" &&
    connectionType !== "Websocket"
  ) {
    return;
  }
  if (url && !isTrustedMcpTarget(url) && isPrivateUrl(url)) {
    throw new Error(
      "connection_url: URLs targeting private networks are not allowed",
    );
  }
}

// Shared by every outbound transport: auth first, then monitoring.
function withAuthAndMonitoring(
  transport: Transport,
  opts: {
    ctx: StudioContext;
    connection: ConnectionEntity;
    superUser: boolean;
    connectionId: string;
    virtualMcpId: string | undefined;
  },
): Transport {
  return composeTransport(
    transport,
    (t) =>
      new AuthTransport(t, {
        ctx: opts.ctx,
        connection: opts.connection,
        superUser: opts.superUser,
      }),
    (t) =>
      new MonitoringTransport(t, {
        ctx: opts.ctx,
        connectionId: opts.connectionId,
        virtualMcpId: opts.virtualMcpId,
      }),
  );
}

/**
 * Create an MCP client for outbound connections (STDIO, HTTP, Websocket, SSE)
 *
 * @param connection - Connection entity from database
 * @param ctx - Studio context for creating clients
 * @param superUser - Whether to use superuser mode for background processes
 * @returns Client instance connected to the downstream MCP server
 */
export async function createOutboundClient(
  connection: ConnectionEntity,
  ctx: StudioContext,
  superUser = false,
): Promise<Client> {
  const connectionId = connection.id;

  // Extract virtualMcpId if request is routed through a Virtual MCP (agent)
  const virtualMcpId =
    ctx.connectionId && ctx.connectionId !== connectionId
      ? ctx.connectionId
      : undefined;

  switch (connection.connection_type) {
    case "STDIO": {
      // STDIO transports spawn arbitrary local commands, so they're only
      // available in Studio's single-tenant local mode.
      if (!getSettings().localMode) {
        throw new Error(
          "STDIO connections are only available in local mode (--local-mode).",
        );
      }

      const maybeParams = connection.connection_headers;

      if (!isStdioParameters(maybeParams)) {
        throw new Error("STDIO connection missing parameters");
      }

      // Create base transport with stderr logging
      let transport: Transport = createStdioTransport({
        id: connectionId,
        name: connection.title,
        command: maybeParams.command,
        args: maybeParams.args,
        env: maybeParams.envVars,
        cwd: maybeParams.cwd,
      });

      transport = withAuthAndMonitoring(transport, {
        ctx,
        connection,
        superUser,
        connectionId,
        virtualMcpId,
      });

      // STDIO uses a singleton pool — child processes must persist across requests.
      // NOT the per-request pool on ctx (that one is for HTTP/SSE with fresh auth headers).
      return stdioPool(() => transport, connectionId);
    }

    case "HTTP":
    case "Websocket":
    case "SSE": {
      if (!connection.connection_url) {
        throw new Error(`${connection.connection_type} connection missing URL`);
      }
      const connectionUrl = connection.connection_url;
      type GuardedFetch = ReturnType<typeof createGuardedRedirectFetch>;
      const makeBaseTransport =
        connection.connection_type === "SSE"
          ? (url: URL, headers: Record<string, string>, fetch: GuardedFetch) =>
              new SSEClientTransport(url, { requestInit: { headers }, fetch })
          : (url: URL, headers: Record<string, string>, fetch: GuardedFetch) =>
              new StreamableHTTPClientTransport(url, {
                requestInit: { headers },
                fetch,
              });

      // Deferred: only builds headers (DB lookup + JWT issuance) on a cache miss.
      return ctx.getOrCreateClient(async () => {
        const storedUrl = new URL(connectionUrl);
        const targetUrl = internalizeMcpUrl(
          storedUrl,
          getSettings().mcpInternalHostMap,
        );
        // Redirects within this origin skip a new check: a MCP_INTERNAL_HOST_MAP
        // target (operator-configured) or a host the guard just vetted.
        let vettedOrigin = targetUrl === storedUrl ? null : targetUrl.origin;
        if (targetUrl === storedUrl && !isTrustedMcpTarget(connectionUrl)) {
          const blocked = await guardAgainstPrivateUrl(connectionUrl);
          if (blocked) throw new Error(blocked);
          vettedOrigin = storedUrl.origin;
        }
        // Deadlines wrap the whole redirect chain; see fetch-deadlines.ts.
        // Inside them, every fetch of the transport (tool calls, pings, SSE
        // streams) takes a slot per connection, org and process (concurrency.ts).
        // The limiter sees the deadline/cancel signal, so an aborted request
        // frees its slot, and its deadline also bounds the time spent queued.
        const fetch = withFetchDeadlines(
          outboundFetchLimiter.wrap(
            createGuardedRedirectFetch((url) =>
              new URL(url).origin === vettedOrigin
                ? Promise.resolve(null)
                : guardRedirectTarget(url),
            ),
            { connectionId, organizationId: connection.organization_id },
          ),
        );

        const headers = await buildRequestHeaders(connection, ctx, superUser);

        const httpParams = connection.connection_headers;
        if (httpParams && "headers" in httpParams) {
          Object.assign(headers, sanitizeCustomHeaders(httpParams.headers));
        }

        let transport: Transport = makeBaseTransport(targetUrl, headers, fetch);

        transport = withAuthAndMonitoring(transport, {
          ctx,
          connection,
          superUser,
          connectionId,
          virtualMcpId,
        });

        return transport;
      }, connectionId);
    }

    default:
      throw new Error(`Unknown connection type: ${connection.connection_type}`);
  }
}

/**
 * A plain HTTP request to an HTTP connection's own server, for the few calls a
 * tool's JSON arguments fit badly (a raw file upload). `path` replaces the MCP
 * path on the same origin. It gets what a tools/call to `tool` gets: the
 * editor must be allowed to call that tool on this connection, the target
 * passes the private-network guard, and the request carries the same
 * configuration token and custom headers. Redirects are refused.
 */
export async function connectionRequest(
  connection: ConnectionEntity,
  ctx: StudioContext,
  tool: string,
  path: string,
  init: {
    method: string;
    body: Uint8Array;
    headers: Record<string, string>;
    signal: AbortSignal;
  },
): Promise<Response> {
  if (connection.status === "inactive") {
    throw new Error(`Connection inactive: ${connection.id}`);
  }
  if (connection.connection_type !== "HTTP" || !connection.connection_url) {
    throw new Error(`Not an HTTP connection: ${connection.id}`);
  }
  if (!ctx.auth.user?.id) throw new Error("Authentication required.");
  await new AccessControl(
    ctx.auth.user.id,
    tool,
    ctx.boundAuth,
    ctx.organization?.role ?? ctx.auth.user.role,
    connection.id,
    async () => undefined,
    ctx.organization?.id,
    false,
  ).check(tool);

  const storedUrl = new URL(connection.connection_url);
  const targetUrl = internalizeMcpUrl(
    storedUrl,
    getSettings().mcpInternalHostMap,
  );
  const url = new URL(path, targetUrl);
  if (
    targetUrl === storedUrl &&
    !isTrustedMcpTarget(connection.connection_url)
  ) {
    const blocked = await guardAgainstPrivateUrl(url.href);
    if (blocked) throw new Error(blocked);
  }
  const headers = await buildRequestHeaders(connection, ctx, false);
  const httpParams = connection.connection_headers;
  if (httpParams && "headers" in httpParams) {
    Object.assign(headers, sanitizeCustomHeaders(httpParams.headers));
  }
  return fetch(url, {
    method: init.method,
    headers: { ...headers, ...init.headers },
    body: init.body as BodyInit,
    signal: init.signal,
    redirect: "error",
  });
}
