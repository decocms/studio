/**
 * Studio's MCP OAuth server end to end, on a real Better Auth (memory
 * adapter) built with Studio's provider options, consent/redirect hook and
 * `getMcpSession` plugin, behind the routes that keep the old paths working:
 * registration, authorization, consent, code exchange, refresh, and the
 * token lookup Studio runs on every bearer request.
 */
import { describe, expect, it } from "bun:test";
import { createHash, randomBytes } from "node:crypto";
import { oauthProvider } from "@better-auth/oauth-provider";
import { betterAuth } from "better-auth";
import { memoryAdapter } from "better-auth/adapters/memory";
import { jwt } from "better-auth/plugins";
import { createMcpOAuthCompatRoutes } from "../api/routes/mcp-oauth-compat";
import { mcpOAuthBeforeHook } from "./mcp-consent";
import {
  MCP_OAUTH_TABLES,
  mcpIdTokenClaims,
  mcpOAuthProviderOptions,
  mcpProtectedResourceMetadata,
} from "./mcp-oauth";
import { hashOAuthToken, type McpSession, mcpSession } from "./mcp-session";

const STUDIO = "http://localhost:3000";
const CLIENT_CB = "https://client.example/cb";

function createAuth() {
  const table = (): Record<string, unknown>[] => [];
  const db: Record<string, Record<string, unknown>[]> = {
    user: table(),
    session: table(),
    account: table(),
    verification: table(),
    jwks: table(),
    [MCP_OAUTH_TABLES.client]: table(),
    [MCP_OAUTH_TABLES.accessToken]: table(),
    [MCP_OAUTH_TABLES.refreshToken]: table(),
    [MCP_OAUTH_TABLES.consent]: table(),
    oauthResource: table(),
    oauthClientResource: table(),
    oauthClientAssertion: table(),
  };
  const auth = betterAuth({
    baseURL: STUDIO,
    secret: "test-secret-test-secret-test-secret",
    database: memoryAdapter(db),
    emailAndPassword: { enabled: true },
    plugins: [
      jwt({ jwt: { issuer: STUDIO } }),
      oauthProvider(mcpOAuthProviderOptions(["self:SOME_TOOL"])),
      mcpSession(),
    ],
    hooks: { before: mcpOAuthBeforeHook },
  });
  const lookup = async (clientId: string) => {
    const client = db[MCP_OAUTH_TABLES.client]!.find(
      (row) => row.clientId === clientId,
    );
    return (client?.tokenEndpointAuthMethod as string | undefined) ?? null;
  };
  const app = createMcpOAuthCompatRoutes((req) => auth.handler(req), lookup);
  /** What reaches Studio's server: the compat routes first, then Better Auth. */
  const request = async (path: string, init?: RequestInit) => {
    const res = await app.request(`${STUDIO}${path}`, init);
    return res.status === 404 && !path.includes("/mcp/")
      ? auth.handler(new Request(`${STUDIO}${path}`, init))
      : res;
  };
  return { auth, db, request };
}

type Harness = ReturnType<typeof createAuth>;

async function signUp(auth: Harness["auth"]) {
  const res = await auth.api.signUpEmail({
    body: { email: "person@example.com", password: "password-123", name: "P" },
    asResponse: true,
  });
  const cookie = res.headers.get("set-cookie")?.split(";")[0] ?? "";
  expect(cookie).toContain("session_token");
  return cookie;
}

function pkce() {
  const verifier = randomBytes(32).toString("base64url");
  const challenge = createHash("sha256").update(verifier).digest("base64url");
  return { verifier, challenge };
}

async function register(
  h: Harness,
  path: string,
  redirectUri = CLIENT_CB,
): Promise<Response> {
  return h.request(path, {
    method: "POST",
    headers: { "content-type": "application/json", origin: STUDIO },
    body: JSON.stringify({
      client_name: "probe",
      redirect_uris: [redirectUri],
      grant_types: ["authorization_code", "refresh_token"],
      token_endpoint_auth_method: "none",
    }),
  });
}

function authorizeQuery(
  clientId: string,
  challenge: string,
  extra: Record<string, string> = {},
) {
  return new URLSearchParams({
    response_type: "code",
    client_id: clientId,
    redirect_uri: CLIENT_CB,
    scope: "openid",
    state: "s1",
    code_challenge: challenge,
    code_challenge_method: "S256",
    ...extra,
  });
}

/** Register, authorize, consent and exchange the code, through the old paths. */
async function connect(h: Harness, scope = "openid") {
  const cookie = await signUp(h.auth);
  const registered = await register(h, "/api/auth/mcp/register");
  expect(registered.status).toBe(201);
  const { client_id } = (await registered.json()) as { client_id: string };
  const { verifier, challenge } = pkce();

  const authorize = await h.request(
    `/api/auth/mcp/authorize?${authorizeQuery(client_id, challenge, {
      resource: `${STUDIO}/api/acme/mcp/self`,
      scope,
    })}`,
    { headers: { cookie } },
  );
  const consentUrl = authorize.headers.get("location") ?? "";
  expect(consentUrl).toStartWith("/oauth/consent?");
  const signed = new URL(consentUrl, STUDIO).searchParams;
  expect(signed.get("scope")).toBe(`${scope} offline_access`);
  expect(signed.has("resource")).toBe(false);

  const consent = await h.request("/api/auth/oauth2/consent", {
    method: "POST",
    headers: { "content-type": "application/json", cookie, origin: STUDIO },
    body: JSON.stringify({ accept: true, oauth_query: signed.toString() }),
  });
  expect(consent.status).toBe(200);
  const { url } = (await consent.json()) as { url: string };
  expect(url).toStartWith(`${CLIENT_CB}?code=`);
  const code = new URL(url).searchParams.get("code") ?? "";

  const token = await h.request("/api/auth/mcp/token", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({
      grant_type: "authorization_code",
      code,
      redirect_uri: CLIENT_CB,
      client_id,
      code_verifier: verifier,
      resource: `${STUDIO}/api/acme/mcp/self`,
    }),
  });
  expect(token.status).toBe(200);
  const tokens = (await token.json()) as {
    access_token: string;
    refresh_token?: string;
    id_token?: string;
  };
  return { cookie, client_id, tokens };
}

const sessionOf = (auth: Harness["auth"], accessToken: string) =>
  auth.api.getMcpSession({
    headers: new Headers({ Authorization: `Bearer ${accessToken}` }),
  }) as Promise<McpSession | null>;

describe("MCP OAuth server", () => {
  it("connects a client through the old /api/auth/mcp paths", async () => {
    const h = createAuth();
    const { client_id, tokens } = await connect(h);

    expect(tokens.refresh_token).toBeString();
    expect(tokens.id_token).toBeString();
    const session = await sessionOf(h.auth, tokens.access_token);
    expect(session?.userId).toBe(h.db.user?.[0]?.id as string);
    expect(session?.clientId).toBe(client_id);
    expect(session?.scopes.split(" ").sort()).toEqual([
      "offline_access",
      "openid",
    ]);
    expect(session?.accessTokenExpiresAt?.getTime()).toBeGreaterThan(
      Date.now(),
    );
    // Stored hashed, never in clear.
    const stored = h.db[MCP_OAUTH_TABLES.accessToken]!;
    expect(stored.map((row) => row.token)).toEqual([
      hashOAuthToken(tokens.access_token),
    ]);
  });

  it("refreshes on the new path and the rotated token keeps working", async () => {
    const h = createAuth();
    const { client_id, tokens } = await connect(h);

    const res = await h.request("/api/auth/oauth2/token", {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({
        grant_type: "refresh_token",
        refresh_token: tokens.refresh_token ?? "",
        client_id,
      }).toString(),
    });
    expect(res.status).toBe(200);
    const refreshed = (await res.json()) as {
      access_token: string;
      refresh_token: string;
    };
    expect(refreshed.refresh_token).not.toBe(tokens.refresh_token);
    expect((await sessionOf(h.auth, refreshed.access_token))?.clientId).toBe(
      client_id,
    );
  });

  it("asks a signed-out user to log in", async () => {
    const h = createAuth();
    const registered = await register(h, "/api/auth/oauth2/register");
    const { client_id } = (await registered.json()) as { client_id: string };
    const res = await h.request(
      `/api/auth/oauth2/authorize?${authorizeQuery(client_id, pkce().challenge)}`,
    );
    expect(res.headers.get("location")).toStartWith("/login?");
  });

  it("skips consent once given for those scopes", async () => {
    const h = createAuth();
    const { cookie, client_id } = await connect(h);
    const res = await h.request(
      `/api/auth/oauth2/authorize?${authorizeQuery(client_id, pkce().challenge)}`,
      { headers: { cookie } },
    );
    expect(res.headers.get("location")).toStartWith(`${CLIENT_CB}?code=`);
  });

  it("refuses to register a redirect on a Studio page", async () => {
    const h = createAuth();
    const res = await register(
      h,
      "/api/auth/oauth2/register",
      `${STUDIO}/api/acme/fs/workspace/read?path=/x.html`,
    );
    expect(res.status).toBe(400);
  });

  it("refuses to authorize a client registered with a disallowed redirect", async () => {
    const h = createAuth();
    const cookie = await signUp(h.auth);
    const studioPage = `${STUDIO}/api/acme/fs/workspace/read?path=/x.html`;
    // Copied from the old plugin's table by migration 317.
    h.db[MCP_OAUTH_TABLES.client]!.push({
      id: "legacy",
      clientId: "legacy",
      redirectUris: [studioPage],
      tokenEndpointAuthMethod: "none",
      grantTypes: ["authorization_code"],
      disabled: false,
    });
    const res = await h.request(
      `/api/auth/oauth2/authorize?${authorizeQuery("legacy", pkce().challenge, {
        redirect_uri: studioPage,
      })}`,
      { headers: { cookie } },
    );
    expect(res.status).toBe(400);
    expect(res.headers.get("location")).toBeNull();
  });

  it("finds no session for an unknown token", async () => {
    const h = createAuth();
    expect(await sessionOf(h.auth, "not-a-token")).toBeNull();
  });
});

describe("id_token identity claims", () => {
  const idTokenClaims = (idToken: string | undefined) =>
    JSON.parse(
      Buffer.from(idToken?.split(".")[1] ?? "", "base64url").toString("utf8"),
    ) as Record<string, unknown>;

  it("carries email and name, as the deco CLI reads them", async () => {
    const h = createAuth();
    const { tokens } = await connect(h, "openid profile email");
    const claims = idTokenClaims(tokens.id_token);
    expect(claims.sub).toBe(h.db.user?.[0]?.id as string);
    expect(claims.email).toBe("person@example.com");
    expect(claims.email_verified).toBe(false);
    expect(claims.name).toBe("P");
  });

  it("leaves them out without the email and profile scopes", async () => {
    const h = createAuth();
    const { tokens } = await connect(h);
    const claims = idTokenClaims(tokens.id_token);
    expect(claims.email).toBeUndefined();
    expect(claims.name).toBeUndefined();
  });

  it("follows the scopes", () => {
    const user = { email: "a@example.com", emailVerified: true, name: " Ada " };
    expect(mcpIdTokenClaims(user, ["openid"])).toEqual({});
    expect(mcpIdTokenClaims(user, ["openid", "email"])).toEqual({
      email: "a@example.com",
      email_verified: true,
    });
    expect(mcpIdTokenClaims(user, ["profile"])).toEqual({ name: "Ada" });
    expect(mcpIdTokenClaims({ ...user, name: "  " }, ["profile"])).toEqual({});
  });
});

describe("mcpProtectedResourceMetadata", () => {
  it("names Studio's origin as resource and authorization server", () => {
    expect(mcpProtectedResourceMetadata(STUDIO)).toEqual({
      resource: STUDIO,
      authorization_servers: [STUDIO],
      jwks_uri: `${STUDIO}/api/auth/jwks`,
      scopes_supported: ["openid", "profile", "email", "offline_access"],
      bearer_methods_supported: ["header"],
    });
  });
});
