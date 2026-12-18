import "../../../test/setup"; // happy-dom: window.location and window.open
import { afterEach, describe, expect, test } from "bun:test";
import { authenticateMcp } from "./mcp-oauth";

const STUDIO = "https://studio.example.com";
const METADATA_URL = `${STUDIO}/api/_oauth/client-metadata.json`;

const happyDOM = (
  window as unknown as { happyDOM: { setURL: (url: string) => void } }
).happyDOM;
const originalFetch = globalThis.fetch;
const originalOpen = window.open;

afterEach(() => {
  globalThis.fetch = originalFetch;
  window.open = originalOpen;
  happyDOM.setURL("http://localhost:4000/");
});

/**
 * Serves the proxied discovery documents for one connection, with the given
 * authorization server metadata, and records registration requests.
 */
function serveDiscovery(asMetadata: Record<string, unknown>) {
  const registrations: unknown[] = [];
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input instanceof Request ? input.url : input);
    const origin = window.location.origin;
    if (url.includes("/.well-known/oauth-protected-resource")) {
      return Response.json({
        resource: `${origin}/api/org_example/mcp/conn_1`,
        authorization_servers: [`${origin}/oauth-proxy/conn_1`],
      });
    }
    if (url.includes("/.well-known/oauth-authorization-server")) {
      return Response.json({
        issuer: "https://auth.example.com",
        authorization_endpoint: `${origin}/api/org_example/oauth-proxy/conn_1/authorize`,
        token_endpoint: `${origin}/api/org_example/oauth-proxy/conn_1/token`,
        response_types_supported: ["code"],
        code_challenge_methods_supported: ["S256"],
        ...asMetadata,
      });
    }
    if (url.endsWith("/token")) {
      return Response.json({ access_token: "access", token_type: "Bearer" });
    }
    if (url.endsWith("/register")) {
      const body = JSON.parse(String(init?.body));
      registrations.push(body);
      return Response.json({ ...body, client_id: "registered-client" });
    }
    return new Response("not found", { status: 404 });
  }) as typeof fetch;
  return registrations;
}

/** Runs the popup flow up to the consent screen and returns its URL. */
async function authorizationUrl(): Promise<URL> {
  let opened: string | undefined;
  window.open = ((url: string) => {
    opened = url;
    return {} as Window;
  }) as typeof window.open;
  const result = await authenticateMcp({
    connectionId: "conn_1",
    orgSlug: "org_example",
    timeout: 50,
  });
  if (!opened) throw new Error(result.error ?? "no authorization URL");
  return new URL(opened);
}

describe("MCP OAuth client registration", () => {
  test("uses Studio's metadata document URL as client_id when the server supports it", async () => {
    happyDOM.setURL(`${STUDIO}/`);
    const registrations = serveDiscovery({
      client_id_metadata_document_supported: true,
    });

    const url = await authorizationUrl();
    expect(url.searchParams.get("client_id")).toBe(METADATA_URL);
    expect(url.searchParams.get("redirect_uri")).toBe(
      `${STUDIO}/oauth/callback`,
    );
    expect(registrations).toEqual([]);
  });

  test("registers dynamically when the server does not support metadata documents", async () => {
    happyDOM.setURL(`${STUDIO}/`);
    const registrations = serveDiscovery({
      registration_endpoint: `${STUDIO}/api/org_example/oauth-proxy/conn_1/register`,
    });

    const url = await authorizationUrl();
    expect(url.searchParams.get("client_id")).toBe("registered-client");
    expect(registrations).toHaveLength(1);
  });

  test("registers dynamically on a local HTTPS host the server cannot fetch", async () => {
    happyDOM.setURL("https://studio.localhost/");
    const registrations = serveDiscovery({
      client_id_metadata_document_supported: true,
      registration_endpoint:
        "https://studio.localhost/api/org_example/oauth-proxy/conn_1/register",
    });

    const url = await authorizationUrl();
    expect(url.searchParams.get("client_id")).toBe("registered-client");
    expect(registrations).toHaveLength(1);
  });

  test("registers dynamically over http, where a URL client_id is not allowed", async () => {
    const registrations = serveDiscovery({
      client_id_metadata_document_supported: true,
      registration_endpoint:
        "http://localhost:4000/api/org_example/oauth-proxy/conn_1/register",
    });

    const url = await authorizationUrl();
    expect(url.searchParams.get("client_id")).toBe("registered-client");
    expect(registrations).toHaveLength(1);
  });
});
