import { describe, it, expect, beforeEach, afterAll, mock } from "bun:test";
import { guardTokenEndpoint, refreshAccessToken } from "./refresh-access-token";
import type { DownstreamToken } from "../storage/types";

const baseToken: DownstreamToken = {
  id: "dtok_test",
  connectionId: "conn_test",
  accessToken: "stale",
  refreshToken: "rt",
  scope: "repo",
  expiresAt: new Date(Date.now() - 1000),
  createdAt: new Date(),
  updatedAt: new Date(),
  clientId: "cid",
  clientSecret: null,
  tokenEndpoint: "https://example.com/token",
};

const originalFetch = globalThis.fetch;

/** example.com is public; skip the DNS lookup so the suite runs offline. */
const publicHost = { guard: async () => null };

const installFetch = (responder: () => Response | Promise<Response>): void => {
  globalThis.fetch = (async () =>
    await responder()) as unknown as typeof globalThis.fetch;
};

describe("refreshAccessToken", () => {
  beforeEach(() => {
    globalThis.fetch = originalFetch;
  });

  afterAll(() => {
    globalThis.fetch = originalFetch;
  });

  it("flags 400 invalid_grant as permanent so callers can delete the token", async () => {
    installFetch(
      () =>
        new Response(
          JSON.stringify({
            error: "invalid_grant",
            error_description: "refresh token revoked",
          }),
          { status: 400, headers: { "Content-Type": "application/json" } },
        ),
    );

    const result = await refreshAccessToken(baseToken, publicHost);

    expect(result.success).toBe(false);
    expect(result.permanent).toBe(true);
    expect(result.error).toContain("revoked");
  });

  it("flags 400 bad_refresh_token as permanent (non-standard GitHub MCP code)", async () => {
    installFetch(
      () =>
        new Response(
          JSON.stringify({
            error: "bad_refresh_token",
            error_description:
              "The refresh token passed is incorrect or expired.",
          }),
          { status: 400, headers: { "Content-Type": "application/json" } },
        ),
    );

    const result = await refreshAccessToken(baseToken, publicHost);

    expect(result.success).toBe(false);
    expect(result.permanent).toBe(true);
  });

  it("ignores a non-string error/error_description instead of leaking them onto the result", async () => {
    installFetch(
      () =>
        new Response(
          JSON.stringify({ error: 400, error_description: { code: 400 } }),
          { status: 400, headers: { "Content-Type": "application/json" } },
        ),
    );

    const result = await refreshAccessToken(baseToken, publicHost);

    expect(result.success).toBe(false);
    expect(result.permanent).toBe(false);
    expect(result.errorCode).toBeUndefined();
    expect(result.error).toBe("Token refresh failed: 400");
  });

  it("flags other 4xx errors as transient (could be config issue, retry-worthy)", async () => {
    installFetch(
      () =>
        new Response(
          JSON.stringify({
            error: "invalid_request",
            error_description: "missing parameter",
          }),
          { status: 400, headers: { "Content-Type": "application/json" } },
        ),
    );

    const result = await refreshAccessToken(baseToken, publicHost);

    expect(result.success).toBe(false);
    expect(result.permanent).toBe(false);
  });

  it("flags 5xx as transient — the OAuth server is broken, the token might still be valid", async () => {
    installFetch(
      () =>
        new Response(
          JSON.stringify({
            error: "server_error",
            error_description: "Failed to process token request",
          }),
          { status: 500, headers: { "Content-Type": "application/json" } },
        ),
    );

    const result = await refreshAccessToken(baseToken, publicHost);

    expect(result.success).toBe(false);
    expect(result.permanent).toBe(false);
  });

  it("flags network errors as transient", async () => {
    installFetch(() => {
      throw new Error("network down");
    });

    const result = await refreshAccessToken(baseToken, publicHost);

    expect(result.success).toBe(false);
    expect(result.permanent).toBe(false);
  });

  it("flags missing prerequisites as transient (config bug, not a bad refresh_token)", async () => {
    const noRefreshToken = { ...baseToken, refreshToken: null };
    const result = await refreshAccessToken(noRefreshToken, publicHost);

    expect(result.success).toBe(false);
    expect(result.permanent).toBe(false);
  });

  it("does not flag success results as permanent", async () => {
    installFetch(
      () =>
        new Response(
          JSON.stringify({
            access_token: "new",
            token_type: "Bearer",
            expires_in: 3600,
          }),
          { status: 200, headers: { "Content-Type": "application/json" } },
        ),
    );

    const result = await refreshAccessToken(baseToken, publicHost);

    expect(result.success).toBe(true);
    expect(result.permanent).toBeUndefined();
    expect(result.accessToken).toBe("new");
  });

  it("ignores a malformed expires_in instead of producing an Invalid Date", async () => {
    installFetch(
      () =>
        new Response(
          JSON.stringify({
            access_token: "new",
            token_type: "Bearer",
            expires_in: "not-a-number",
          }),
          { status: 200, headers: { "Content-Type": "application/json" } },
        ),
    );

    const result = await refreshAccessToken(baseToken, publicHost);

    expect(result.success).toBe(true);
    expect(result.expiresIn).toBeUndefined();
  });

  it("keeps expires_in: 0 as already-expired, not never-expiring", async () => {
    installFetch(
      () =>
        new Response(
          JSON.stringify({
            access_token: "new",
            token_type: "Bearer",
            expires_in: 0,
          }),
          { status: 200, headers: { "Content-Type": "application/json" } },
        ),
    );

    const result = await refreshAccessToken(baseToken, publicHost);

    expect(result.success).toBe(true);
    expect(result.expiresIn).toBe(0);
  });

  it("ignores a negative expires_in", async () => {
    installFetch(
      () =>
        new Response(
          JSON.stringify({
            access_token: "new",
            token_type: "Bearer",
            expires_in: -1,
          }),
          { status: 200, headers: { "Content-Type": "application/json" } },
        ),
    );

    const result = await refreshAccessToken(baseToken, publicHost);

    expect(result.success).toBe(true);
    expect(result.expiresIn).toBeUndefined();
  });

  it("ignores an absurdly large expires_in instead of producing an Invalid Date downstream", async () => {
    installFetch(
      () =>
        new Response(
          JSON.stringify({
            access_token: "new",
            token_type: "Bearer",
            expires_in: 1e20,
          }),
          { status: 200, headers: { "Content-Type": "application/json" } },
        ),
    );

    const result = await refreshAccessToken(baseToken, publicHost);

    expect(result.success).toBe(true);
    expect(result.expiresIn).toBeUndefined();
  });

  it("treats a 200 with no access_token as a transient failure, not success", async () => {
    installFetch(
      () =>
        new Response(JSON.stringify({ token_type: "Bearer" }), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        }),
    );

    const result = await refreshAccessToken(baseToken, publicHost);

    expect(result.success).toBe(false);
    expect(result.permanent).toBe(false);
    expect(result.accessToken).toBeUndefined();
  });

  it("treats a non-string access_token as a transient failure, not success", async () => {
    installFetch(
      () =>
        new Response(JSON.stringify({ access_token: 12345 }), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        }),
    );

    const result = await refreshAccessToken(baseToken, publicHost);

    expect(result.success).toBe(false);
    expect(result.permanent).toBe(false);
    expect(result.accessToken).toBeUndefined();
  });

  it("falls back to the prior refresh token when the response's refresh_token isn't a string", async () => {
    installFetch(
      () =>
        new Response(
          JSON.stringify({ access_token: "new", refresh_token: 987 }),
          { status: 200, headers: { "Content-Type": "application/json" } },
        ),
    );

    const result = await refreshAccessToken(baseToken, publicHost);

    expect(result.success).toBe(true);
    expect(result.refreshToken).toBe("rt");
  });
});

describe("refreshAccessToken token endpoint guard", () => {
  const okToken = () =>
    new Response(JSON.stringify({ access_token: "fresh" }), {
      status: 200,
      headers: { "Content-Type": "application/json" },
    });

  it("does not call a token endpoint on a private address", async () => {
    const fetch = mock(async () => okToken());
    const result = await refreshAccessToken(
      { ...baseToken, tokenEndpoint: "http://169.254.169.254/latest" },
      { fetch },
    );

    expect(result.success).toBe(false);
    expect(result.permanent).toBe(false);
    expect(fetch).not.toHaveBeenCalled();
  });

  it("does not follow a redirect to a private address", async () => {
    const fetch = mock(
      async (_url: string | URL, _init?: RequestInit) =>
        new Response(null, {
          status: 307,
          headers: { location: "http://10.0.0.5/token" },
        }),
    );
    const result = await refreshAccessToken(baseToken, {
      guard: guardTokenEndpointFor("example.com"),
      fetch,
    });

    expect(result.success).toBe(false);
    expect(fetch).toHaveBeenCalledTimes(1);
  });

  it("refuses private IP literals without a DNS lookup", async () => {
    expect(await guardTokenEndpoint("http://127.0.0.1:8080/token")).not.toBe(
      null,
    );
  });
});

/** The real guard, with `allowedHost` treated as resolving to a public address. */
function guardTokenEndpointFor(allowedHost: string) {
  return async (url: string) =>
    new URL(url).hostname === allowedHost ? null : guardTokenEndpoint(url);
}
