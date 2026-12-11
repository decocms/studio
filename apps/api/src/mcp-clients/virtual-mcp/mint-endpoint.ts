/**
 * Mint a 1h-TTL API key + return the MCP endpoint URL/headers a sandbox-side
 * consumer uses to talk to Studio's virtual-MCP gateway over HTTP. Callers:
 * the sandbox-hosted harness dispatcher (`SandboxDispatchClient`) and the
 * cluster sandbox-fs layer (materializing the tool-scripting endpoint file
 * into a provisioned sandbox).
 *
 * Always the PUBLIC url. Every consumer of this endpoint dials it from outside
 * this process — a sandbox pod or the user's laptop — so a loopback url names
 * the consumer's own localhost, not Studio. In a sandbox pod that is the
 * tenant's dev server on :3000, which answers 404s instead of MCP.
 *
 * A pod reaches it the same way it reaches every other API: egress is limited
 * to DNS + TCP/443 (`netinit.allowedTCPPorts`), and RFC1918 destinations are
 * rejected, so the url has to be the public HTTPS one.
 */

import {
  mintRunScopeGrant,
  RUN_SCOPE_METADATA_FIELD,
  type RunScopeInput,
} from "@/core/run-scope";
import { getPublicUrl } from "@/core/server-constants";
import { mintSignedGrant } from "@/core/signed-grant";
import type { StudioContext } from "@/core/studio-context";
import { childKeyUnder, parentKeyOf } from "@/tools/apiKeys/key-metadata";

const MCP_KEY_TTL_SECONDS = 3600;

/**
 * Which Studio MCP surface the minted endpoint points at.
 *
 * - `"agent-tools"` — `/mcp/virtual-mcp/<agentId>`: the tools the agent
 *   aggregates. Correct for an agent with `connection_aggregations` rows.
 * - `"management"` — `/api/<slug>/mcp/self`: Studio's own management tools
 *   (TASK_BOARD_*, connections, agents...). Needed by any out-of-process
 *   harness expected to act on Studio itself.
 * - `"thread"` — `/api/<slug>/mcp/thread/<threadId>`: the surface for a
 *   sandbox-hosted run (`resolveThreadToolNames`), scoped to the thread in the
 *   path. `agentId` is unused; the thread id identifies it.
 *
 * Explicit per caller rather than inferred from the agent: a run that silently
 * picks the wrong surface reports `connected` with an empty tool list, which
 * reads as "the agent ignored its instructions" instead of a misconfiguration.
 */
export type McpEndpointTarget = "agent-tools" | "management" | "thread";

export class MissingOrganizationSlugError extends Error {
  constructor(organizationId: string, target: McpEndpointTarget) {
    super(
      `cannot mint a "${target}" MCP endpoint for organization "${organizationId}": ` +
        `the org-scoped path needs the org slug, which was not loaded.`,
    );
    this.name = "MissingOrganizationSlugError";
  }
}

/**
 * The endpoint path for one target. Pure — exported for the unit test, which is
 * the only place the two path shapes are pinned against regression.
 *
 * Throws before any credential is minted when a management endpoint is asked
 * for without a slug: the org-scoped path cannot be built without one, and a
 * key minted for an unusable url is a live credential nobody will revoke.
 */
export function mcpEndpointUrl(args: {
  publicUrl: string;
  agentId: string;
  organization: { id: string; slug?: string };
  target: McpEndpointTarget;
  /** Required by `target: "thread"` — the thread the surface is scoped to. */
  threadId?: string;
}): string {
  const { publicUrl, agentId, organization, target, threadId } = args;
  if (target === "agent-tools") {
    return `${publicUrl}/mcp/virtual-mcp/${encodeURIComponent(agentId)}`;
  }
  if (!organization.slug) {
    throw new MissingOrganizationSlugError(organization.id, target);
  }
  if (target === "thread") {
    if (!threadId) {
      throw new Error(
        "a thread MCP endpoint is scoped to a thread: threadId is required",
      );
    }
    return `${publicUrl}/api/${organization.slug}/mcp/thread/${encodeURIComponent(threadId)}`;
  }
  return `${publicUrl}/api/${organization.slug}/mcp/self`;
}

/**
 * What a minted key stores beside its permissions. A thread key carries its
 * thread as a signed grant, which is the only source of the thread a
 * key-authenticated call is bound to (`threadIdFromApiKey`); a run limited to
 * some channel conversations carries that scope the same way
 * (`runScopeFromApiKey`).
 */
export function mcpKeyMetadata(args: {
  organization: { id: string; slug?: string; name?: string };
  target: McpEndpointTarget;
  threadId?: string;
  runMetadata?: Record<string, string>;
  runScope?: RunScopeInput;
  /** The key's lifetime, which its signed grants share. */
  ttlSeconds?: number;
}): Record<string, unknown> {
  const {
    organization,
    target,
    threadId,
    runMetadata,
    runScope,
    ttlSeconds = MCP_KEY_TTL_SECONDS,
  } = args;
  const expiresAt = Date.now() + ttlSeconds * 1000;
  return {
    organization: {
      id: organization.id,
      slug: organization.slug,
      name: organization.name,
    },
    ...(target === "thread" && threadId
      ? {
          threadGrant: mintSignedGrant({
            threadId,
            organizationId: organization.id,
            expiresAt,
          }),
        }
      : {}),
    ...(runMetadata ? { runMetadata } : {}),
    ...(runScope
      ? {
          [RUN_SCOPE_METADATA_FIELD]: mintRunScopeGrant(
            runScope,
            organization.id,
            expiresAt,
          ),
        }
      : {}),
  };
}

export async function mintMcpEndpoint(
  ctx: StudioContext,
  agentId: string,
  organization: { id: string; slug?: string; name?: string },
  apiKeyName: string,
  target: McpEndpointTarget,
  /** Required by `target: "thread"`. */
  threadId: string | undefined,
  /**
   * The key's allowlist: exactly what the run may call on its surface. No
   * default — the key is a live credential handed to an autonomous run, and
   * "every tool in Studio" is not a scope anyone chose, it is one nobody
   * narrowed.
   */
  permissions: Record<string, string[]>,
  /**
   * The run's metadata, stored on the key so the run's tool calls carry it.
   * An out-of-process run reaches Studio only through this key, so without it
   * every downstream MCP saw a run with no context.
   */
  runMetadata?: Record<string, string>,
  /**
   * The channel conversations the run may read and send to; without it the
   * run reads them as its permissions allow. No caller passes one yet.
   */
  runScope?: RunScopeInput,
): Promise<{
  url: string;
  headers: Record<string, string>;
  expiresAt: number;
} | null> {
  // Before minting: a throw after `apiKey.create` would leave a live 1h key
  // behind for a run that never starts.
  const url = mcpEndpointUrl({
    publicUrl: getPublicUrl(),
    agentId,
    organization,
    target,
    ...(threadId ? { threadId } : {}),
  });
  // A run started by an API key acts as that key: what it mints is cut to
  // the key, or not minted at all (null) when nothing fits.
  const child = childKeyUnder(parentKeyOf(ctx), {
    permissions,
    expiresIn: MCP_KEY_TTL_SECONDS,
  });
  if ("refused" in child) {
    console.warn(
      `[mint-endpoint] no ${apiKeyName} key minted: ${child.refused}`,
    );
    return null;
  }
  const apiKey = await ctx.boundAuth.apiKey.create({
    name: apiKeyName,
    // The per-run key is the agent's own callback credential — it acts on
    // behalf of the user for the duration of the run. With no implicit default
    // (auth/index.ts), the scope must be explicit; see the parameter.
    permissions: child.permissions,
    expiresIn: child.expiresIn,
    metadata: {
      ...mcpKeyMetadata({
        organization,
        target,
        threadId,
        runMetadata,
        runScope,
        ttlSeconds: child.expiresIn,
      }),
      ...child.metadata,
    },
  });
  return {
    url,
    headers: mcpEndpointHeaders(apiKey.key, organization),
    // Wire-shape: HarnessStreamInputWire requires expiresAt for the
    // remote-cli path so the daemon can pre-empt expiry with a refresh
    // (v2 — currently only used for logging / forward-compat).
    expiresAt: Date.now() + child.expiresIn * 1000,
  };
}

/**
 * A run's thread endpoint with no credential, for a run whose calling key
 * allows none of its surface (`mintMcpEndpoint` returned null). The wire
 * requires `mcp`; every call on this one is refused.
 */
export function uncredentialedRunEndpoint(args: {
  publicUrl: string;
  organization: { id: string; slug?: string };
  threadId: string;
}): { url: string; headers: Record<string, string>; expiresAt: number } {
  const { publicUrl, organization, threadId } = args;
  return {
    url: mcpEndpointUrl({
      publicUrl,
      agentId: "",
      organization,
      target: "thread",
      threadId,
    }),
    headers: { "x-org-id": organization.id },
    expiresAt: Date.now() + MCP_KEY_TTL_SECONDS * 1000,
  };
}

/** The headers a minted endpoint is called with. Pure, for the unit test. */
export function mcpEndpointHeaders(
  key: string,
  organization: { id: string },
): Record<string, string> {
  return { Authorization: `Bearer ${key}`, "x-org-id": organization.id };
}

/**
 * One MCP server entry per org connection, for a run that gets the org's
 * connections on top of its own Studio surface (`orgMcps` on the wire).
 *
 * Every entry points at Studio's per-connection proxy and reuses the run's
 * already-minted credential — the key names every connection it mounts
 * (`runKeyPermissions`); a key per connection would be N live credentials
 * nobody revokes for one run.
 *
 * Names are the client's tool namespace (`mcp__<name>__<tool>`), so they are
 * sanitized to what an MCP client accepts and deduped — two connections with
 * the same title must not collapse into one server. Pure: the unit test owns
 * the naming.
 */
export function orgMcpServers(args: {
  publicUrl: string;
  organizationSlug: string;
  headers: Record<string, string>;
  connections: {
    id: string;
    title?: string | null;
    slug?: string | null;
  }[];
}): { name: string; url: string; headers: Record<string, string> }[] {
  const { publicUrl, organizationSlug, headers, connections } = args;
  const taken = new Set<string>();
  return connections.map((connection) => {
    const base =
      sanitizeServerName(connection.slug ?? connection.title ?? "") || "mcp";
    let name = base;
    for (let n = 2; taken.has(name); n++) name = `${base}-${n}`;
    taken.add(name);
    return {
      name,
      url: `${publicUrl}/api/${organizationSlug}/mcp/${encodeURIComponent(connection.id)}`,
      headers,
    };
  });
}

/** Lowercase alphanumerics and hyphens — what an MCP client accepts as a name. */
function sanitizeServerName(raw: string): string {
  return raw
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "");
}

/**
 * The allowlist for a run's key: the tools its own Studio surface exposes,
 * under `self`, plus one entry per connection it mounts.
 *
 * Both halves are load-bearing and the connection half was missed once, which
 * denied every org-MCP call a run made (`Access denied to: VTEX_LIST_BRANDS`).
 * A proxied tool call is authorized as `{ <connectionId>: [<toolName>] }` — the
 * connection is the RESOURCE, not the tool — so a key that names only `self`
 * can call nothing on any connection. Pure, so that stays pinned.
 */
export function runKeyPermissions(args: {
  /** Management tools the run's own surface exposes (checked under `self`). */
  toolNames: readonly string[];
  /**
   * Per-connection grants for the run, `{ <connectionId>: [tools] }` — see
   * `connectionGrantsFor`, which derives them from the dispatching user's own
   * authority rather than from the org's connection list.
   */
  grants: Record<string, string[]>;
}): Record<string, string[]> {
  return { self: [...args.toolNames], ...args.grants };
}
