import "../../../test/setup"; // happy-dom: window.location and window.open
import { afterEach, describe, expect, spyOn, test } from "bun:test";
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

describe("MCP OAuth authorization response issuer (RFC 9207)", () => {
  const ISSUER = "https://auth.example.com";

  /** Completes a popup flow with the given `iss` in the callback. */
  async function completeWith(
    iss: string | undefined,
    asMetadata: Record<string, unknown> = {},
  ) {
    serveDiscovery({
      registration_endpoint:
        "http://localhost:4000/api/org_example/oauth-proxy/conn_1/register",
      ...asMetadata,
    });
    let opened: string | undefined;
    window.open = ((url: string) => {
      opened = url;
      return {} as Window;
    }) as typeof window.open;
    const pending = authenticateMcp({
      connectionId: "conn_1",
      orgSlug: "org_example",
      timeout: 2_000,
    });
    for (let i = 0; i < 100 && !opened; i++) {
      await new Promise((r) => setTimeout(r, 5));
    }
    const state = new URL(opened ?? "http://x").searchParams.get("state");
    window.dispatchEvent(
      new MessageEvent("message", {
        data: {
          type: "mcp:oauth:callback",
          success: true,
          code: "code",
          state,
          ...(iss && { iss }),
        },
      }),
    );
    return pending;
  }

  test("accepts the issuer the flow started with", async () => {
    const result = await completeWith(ISSUER, {
      authorization_response_iss_parameter_supported: true,
    });
    expect(result.error).toBeNull();
    expect(result.token).toBe("access");
  });

  test("rejects a code from another authorization server", async () => {
    const result = await completeWith("https://honest.example");
    expect(result.error).toBe(
      "OAuth response came from an unexpected authorization server",
    );
    expect(result.token).toBeNull();
  });

  test("requires iss when the server says it sends one", async () => {
    expect(
      (
        await completeWith(undefined, {
          authorization_response_iss_parameter_supported: true,
        })
      ).error,
    ).toBe("OAuth response is missing the authorization server's issuer");
    expect((await completeWith(undefined)).error).toBeNull();
  });
});

describe("redirect-mode OAuth", () => {
  test("stores the issuer to check before leaving for the provider", async () => {
    serveDiscovery({
      registration_endpoint:
        "http://localhost:4000/api/org_example/oauth-proxy/conn_1/register",
      authorization_response_iss_parameter_supported: true,
    });
    const assign = spyOn(window.location, "assign").mockImplementation(
      () => {},
    );
    try {
      const result = await authenticateMcp({
        connectionId: "conn_1",
        orgSlug: "org_example",
        windowMode: "redirect",
        returnTo: "/connect-app/org_example/conn_1",
      });
      expect(result.redirecting).toBe(true);
      const state = new URL(String(assign.mock.calls[0]?.[0])).searchParams.get(
        "state",
      );
      expect(
        JSON.parse(localStorage.getItem(`mcp:oauth:redirect:${state}`) ?? "{}"),
      ).toMatchObject({
        expectedIssuer: { issuer: "https://auth.example.com", required: true },
      });
    } finally {
      assign.mockRestore();
      localStorage.clear();
    }
  });
});
