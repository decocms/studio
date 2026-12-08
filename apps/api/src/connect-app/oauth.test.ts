import { describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import {
  buildAuthorizeUrl,
  connectAppState,
  parseConnectAppState,
  pkcePair,
  tokenRequestBody,
} from "./oauth";

const NONCE = "n".repeat(43);

describe("pkcePair", () => {
  test("the challenge is the verifier's S256, and each pair is new", () => {
    const { verifier, challenge } = pkcePair();
    expect(verifier).toMatch(/^[\w-]{43}$/);
    expect(challenge).toBe(
      createHash("sha256").update(verifier).digest("base64url"),
    );
    expect(pkcePair().verifier).not.toBe(verifier);
  });
});

describe("the OAuth state of a connect-app link", () => {
  test("names the link and the attempt, and reads back", () => {
    const state = connectAppState("cac_abc-123", NONCE);
    expect(state).toBe(`cac.cac_abc-123.${NONCE}`);
    expect(parseConnectAppState(state)).toEqual({
      claimId: "cac_abc-123",
      nonce: NONCE,
    });
  });

  test("anything else is not a link's", () => {
    for (const state of [
      null,
      undefined,
      "",
      "3f2a1b-uuid",
      `cac.chc_abc.${NONCE}`,
      "cac.cac_abc.short",
      `cac.cac_abc.${NONCE}x`,
      `cac.cac_a.b.${NONCE}`,
      `xcac.cac_abc.${NONCE}`,
    ]) {
      expect(parseConnectAppState(state)).toBeNull();
    }
  });
});

describe("buildAuthorizeUrl", () => {
  const base = {
    authorizationEndpoint: "https://auth.example.com/authorize?tenant=t1",
    clientId: "client-1",
    redirectUri: "https://app.example.com/oauth/callback",
    state: `cac.cac_x.${NONCE}`,
    codeChallenge: "challenge",
    resource: "https://mcp.example.com/mcp",
    scopes: [] as string[],
    decoHosted: false,
  };

  test("is an S256 PKCE code request bound to the connection's resource", () => {
    const url = new URL(buildAuthorizeUrl(base));
    expect(url.origin + url.pathname).toBe(
      "https://auth.example.com/authorize",
    );
    expect(Object.fromEntries(url.searchParams)).toEqual({
      tenant: "t1",
      response_type: "code",
      client_id: "client-1",
      redirect_uri: "https://app.example.com/oauth/callback",
      state: `cac.cac_x.${NONCE}`,
      code_challenge: "challenge",
      code_challenge_method: "S256",
      resource: "https://mcp.example.com/mcp",
    });
  });

  test("asks for the scopes the app advertises, and deco's own flags", () => {
    const url = new URL(
      buildAuthorizeUrl({
        ...base,
        scopes: ["read", "write"],
        decoHosted: true,
      }),
    );
    expect(url.searchParams.get("scope")).toBe("read write");
    expect(url.searchParams.get("auto_personal")).toBe("true");
    expect(url.searchParams.get("force_new")).toBe("true");
  });
});

describe("tokenRequestBody", () => {
  const attempt = {
    nonce: NONCE,
    codeVerifier: "verifier",
    clientId: "client-1",
    clientSecret: null,
    tokenEndpoint: "https://auth.example.com/token",
    redirectUri: "https://app.example.com/oauth/callback",
    resource: "https://mcp.example.com/mcp",
  };

  test("a public client sends the verifier and no secret", () => {
    expect(Object.fromEntries(tokenRequestBody(attempt, "code-1"))).toEqual({
      grant_type: "authorization_code",
      code: "code-1",
      redirect_uri: "https://app.example.com/oauth/callback",
      code_verifier: "verifier",
      client_id: "client-1",
      resource: "https://mcp.example.com/mcp",
    });
  });

  test("a registered client also sends its secret", () => {
    const body = tokenRequestBody(
      { ...attempt, clientSecret: "s3cret", resource: null },
      "code-1",
    );
    expect(body.get("client_secret")).toBe("s3cret");
    expect(body.has("resource")).toBe(false);
  });
});
