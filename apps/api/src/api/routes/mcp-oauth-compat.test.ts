import { describe, expect, it } from "bun:test";
import {
  createMcpOAuthCompatRoutes,
  normalizeAuthorizeParams,
  normalizeTokenRequest,
} from "./mcp-oauth-compat";

const STUDIO = "http://localhost:3000";
const TOKEN_URL = `${STUDIO}/api/auth/oauth2/token`;

const basic = (id: string, secret: string) =>
  `Basic ${Buffer.from(`${id}:${secret}`).toString("base64")}`;

describe("normalizeAuthorizeParams", () => {
  it("drops resource and adds offline_access", () => {
    const out = normalizeAuthorizeParams(
      new URLSearchParams({
        client_id: "c",
        scope: "openid profile",
        resource: `${STUDIO}/api/acme/mcp/self`,
      }),
    );
    expect(out.has("resource")).toBe(false);
    expect(out.get("scope")).toBe("openid profile offline_access");
    expect(out.get("client_id")).toBe("c");
  });

  it("asks for openid when the client names no scope, as the old plugin did", () => {
    expect(normalizeAuthorizeParams(new URLSearchParams()).get("scope")).toBe(
      "openid offline_access",
    );
  });

  it("leaves a scope that already has offline_access alone", () => {
    const scope = "offline_access openid";
    expect(
      normalizeAuthorizeParams(new URLSearchParams({ scope })).get("scope"),
    ).toBe(scope);
  });
});

describe("normalizeTokenRequest", () => {
  const lookup = (method: string | null) => async () => method;

  it("turns a JSON body into a form without resource", async () => {
    const req = await normalizeTokenRequest(
      new Request(`${STUDIO}/api/auth/mcp/token`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          grant_type: "refresh_token",
          refresh_token: "rt",
          client_id: "c",
          resource: ["https://a.example", "https://b.example"],
        }),
      }),
      TOKEN_URL,
      lookup("none"),
    );
    expect(req.url).toBe(TOKEN_URL);
    expect(req.headers.get("content-type")).toBe(
      "application/x-www-form-urlencoded",
    );
    const body = new URLSearchParams(await req.text());
    expect(Object.fromEntries(body)).toEqual({
      grant_type: "refresh_token",
      refresh_token: "rt",
      client_id: "c",
    });
  });

  it("sends a posted secret as Basic for a client registered for Basic", async () => {
    const req = await normalizeTokenRequest(
      new Request(TOKEN_URL, {
        method: "POST",
        headers: { "content-type": "application/x-www-form-urlencoded" },
        body: "grant_type=refresh_token&refresh_token=rt&client_id=c&client_secret=s%2B1",
      }),
      TOKEN_URL,
      lookup("client_secret_basic"),
    );
    expect(req.headers.get("authorization")).toBe(basic("c", "s%2B1"));
    const body = new URLSearchParams(await req.text());
    expect(body.has("client_secret")).toBe(false);
    expect(body.has("client_id")).toBe(false);
  });

  it("posts a Basic secret for a client registered for client_secret_post", async () => {
    const req = await normalizeTokenRequest(
      new Request(TOKEN_URL, {
        method: "POST",
        headers: {
          "content-type": "application/x-www-form-urlencoded",
          authorization: basic("c", "s"),
        },
        body: "grant_type=refresh_token&refresh_token=rt",
      }),
      TOKEN_URL,
      lookup("client_secret_post"),
    );
    expect(req.headers.get("authorization")).toBeNull();
    const body = new URLSearchParams(await req.text());
    expect(body.get("client_id")).toBe("c");
    expect(body.get("client_secret")).toBe("s");
  });

  it("leaves a public client's request as it is", async () => {
    let looked = false;
    const req = await normalizeTokenRequest(
      new Request(TOKEN_URL, {
        method: "POST",
        headers: { "content-type": "application/x-www-form-urlencoded" },
        body: "grant_type=authorization_code&code=x&client_id=c",
      }),
      TOKEN_URL,
      async () => {
        looked = true;
        return "none";
      },
    );
    expect(looked).toBe(false);
    expect(await req.text()).toBe(
      "grant_type=authorization_code&code=x&client_id=c",
    );
  });
});

describe("createMcpOAuthCompatRoutes", () => {
  const seen: Request[] = [];
  const app = createMcpOAuthCompatRoutes(
    async (req) => {
      seen.push(req);
      return new Response(null, { status: 204 });
    },
    async () => null,
  );

  it("sends the old paths to the provider's", async () => {
    seen.length = 0;
    await app.request(`${STUDIO}/api/auth/mcp/authorize?client_id=c`);
    await app.request(`${STUDIO}/api/auth/mcp/register`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: "{}",
    });
    await app.request(`${STUDIO}/api/auth/mcp/jwks`);
    await app.request(`${STUDIO}/api/auth/mcp/token`, {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      body: "grant_type=refresh_token",
    });
    expect(seen.map((req) => new URL(req.url).pathname)).toEqual([
      "/api/auth/oauth2/authorize",
      "/api/auth/oauth2/register",
      "/api/auth/jwks",
      "/api/auth/oauth2/token",
    ]);
    expect(await seen[1]!.text()).toBe("{}");
  });

  it("normalizes requests to the new authorize path too", async () => {
    seen.length = 0;
    await app.request(
      `${STUDIO}/api/auth/oauth2/authorize?client_id=c&resource=https%3A%2F%2Fx`,
    );
    const url = new URL(seen[0]!.url);
    expect(url.searchParams.has("resource")).toBe(false);
    expect(url.searchParams.get("scope")).toBe("openid offline_access");
  });
});
