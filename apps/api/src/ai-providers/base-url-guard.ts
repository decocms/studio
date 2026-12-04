import {
  createNoRedirectFetch,
  guardAgainstPrivateUrl,
} from "../mcp-clients/url-security";
import { getSettings } from "../settings";

export const BLOCKED_PROVIDER_BASE_URL =
  "AI provider base URL must be a public http(s) address";

interface GuardOptions {
  /** Defaults to the deployment's local mode, where Ollama/LM Studio on localhost are expected. */
  localMode?: boolean;
  /** Defaults to `AI_PROVIDER_ALLOW_LOCAL_BASE_URL` (e2e stand-in model servers). */
  allowLocalBaseUrl?: boolean;
  resolveHost?: (host: string) => Promise<string[]>;
}

const LOCAL_HOSTS = new Set(["localhost", "127.0.0.1"]);

function settingsOrDefault<
  K extends "localMode" | "aiProviderAllowLocalBaseUrl",
>(key: K): boolean {
  try {
    return getSettings()[key];
  } catch {
    // Settings not initialized (unit tests): the strict rule applies.
    return false;
  }
}

/** `http(s)://localhost:<port>` or `http(s)://127.0.0.1:<port>`, nothing else. */
function isLocalModelServerUrl(url: string): boolean {
  try {
    const { protocol, hostname, port } = new URL(url);
    return (
      (protocol === "http:" || protocol === "https:") &&
      LOCAL_HOSTS.has(hostname) &&
      port !== ""
    );
  } catch {
    return false;
  }
}

function isHttpUrl(url: string): boolean {
  try {
    const { protocol } = new URL(url);
    return protocol === "http:" || protocol === "https:";
  } catch {
    return false;
  }
}

/**
 * A caller-configured provider base URL is fetched server-side, so it gets the
 * same DNS-resolving private-network guard as MCP connection URLs. Only a
 * local-mode deployment (the server runs on the user's own machine) may reach
 * loopback and LAN model servers.
 */
export async function guardProviderBaseUrl(
  url: string,
  options: GuardOptions = {},
): Promise<string | null> {
  const localMode = options.localMode ?? settingsOrDefault("localMode");
  if (localMode) return isHttpUrl(url) ? null : BLOCKED_PROVIDER_BASE_URL;
  const allowLocal =
    options.allowLocalBaseUrl ??
    settingsOrDefault("aiProviderAllowLocalBaseUrl");
  if (allowLocal && isLocalModelServerUrl(url)) return null;
  return (await guardAgainstPrivateUrl(url, options.resolveHost))
    ? BLOCKED_PROVIDER_BASE_URL
    : null;
}

/**
 * `fetch` for AI SDK clients pointed at a caller-configured base URL: vets
 * every request URL at send time (keys stored before validation existed, DNS
 * changed since) and refuses redirects so an upstream can't bounce the request
 * to an unvetted address.
 */
export function createGuardedProviderFetch(
  options: GuardOptions = {},
  fetchImpl?: Parameters<typeof createNoRedirectFetch>[0],
): typeof fetch {
  const noRedirectFetch = createNoRedirectFetch(fetchImpl);
  const guarded = async (
    input: string | URL | Request,
    init?: RequestInit,
  ): Promise<Response> => {
    // The AI SDK always calls fetch(url, init); a Request would carry method
    // and body that this wrapper does not forward.
    if (input instanceof Request) {
      throw new Error("Guarded provider fetch expects a URL, not a Request");
    }
    const blocked = await guardProviderBaseUrl(String(input), options);
    if (blocked) throw new Error(blocked);
    return noRedirectFetch(input, init);
  };
  return guarded as typeof fetch;
}
