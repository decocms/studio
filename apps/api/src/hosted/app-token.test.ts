import { describe, expect, it } from "bun:test";
import { generateKeyPairSync } from "node:crypto";
import {
  calculateJwkThumbprint,
  createLocalJWKSet,
  decodeProtectedHeader,
  jwtVerify,
} from "jose";
import type { StudioContext } from "@/core/studio-context";
import {
  appTokenIssuer,
  appTokenSubject,
  loadAppSigningKey,
  previousAppPublicJwk,
} from "./app-token";
import { allowTokenRequest, resetTokenRate } from "@/api/routes/apps";
import { resolveConfig } from "@/settings/resolve-config";

const pkcs8 = () =>
  generateKeyPairSync("ed25519")
    .privateKey.export({ type: "pkcs8", format: "der" })
    .toString("base64");

function ctx(auth: Partial<StudioContext["auth"]>): StudioContext {
  return { auth: { user: { id: "u1" }, ...auth } } as unknown as StudioContext;
}

describe("loadAppSigningKey", () => {
  it("names the key by its RFC 7638 thumbprint and publishes no private part", async () => {
    const key = await loadAppSigningKey(pkcs8());
    expect(key.kid).toBe(
      await calculateJwkThumbprint({
        kty: "OKP",
        crv: "Ed25519",
        x: key.publicJwk.x,
      }),
    );
    expect(Object.keys(key.publicJwk).sort()).toEqual(
      ["alg", "crv", "kid", "kty", "use", "x"].sort(),
    );
    expect(key.privateKey.extractable).toBe(false);
  });

  it("refuses a key that is not Ed25519", async () => {
    const rsa = generateKeyPairSync("rsa", { modulusLength: 2048 })
      .privateKey.export({ type: "pkcs8", format: "der" })
      .toString("base64");
    await expect(loadAppSigningKey(rsa)).rejects.toThrow();
  });

  it("signs a token the published key verifies, with typ at+jwt", async () => {
    const { SignJWT } = await import("jose");
    const key = await loadAppSigningKey(pkcs8());
    const token = await new SignJWT({ sub: "u1" })
      .setProtectedHeader({ alg: "EdDSA", typ: "at+jwt", kid: key.kid })
      .setAudience("deco:editor")
      .setExpirationTime("5m")
      .sign(key.privateKey);
    expect(decodeProtectedHeader(token)).toEqual({
      alg: "EdDSA",
      typ: "at+jwt",
      kid: key.kid,
    });
    const jwks = createLocalJWKSet({ keys: [key.publicJwk] });
    const { payload } = await jwtVerify(token, jwks, {
      audience: "deco:editor",
      typ: "at+jwt",
      algorithms: ["EdDSA"],
    });
    expect(payload.sub).toBe("u1");
  });
});

describe("appTokenSubject", () => {
  const strict = { allowSession: false };
  const proxy = { allowSession: true };
  const code = (s: ReturnType<typeof appTokenSubject>) =>
    "refused" in s ? s.refused.code : s.credential;

  it("takes a person's MCP OAuth token, with its expiry", () => {
    const subject = appTokenSubject(
      ctx({
        method: "mcpOAuth",
        credentialExpiresAt: new Date("2030-01-01T00:00:00Z"),
        oauthClientId: "client_claude",
      }),
      strict,
    );
    expect(subject).toEqual({
      userId: "u1",
      credential: "mcpOAuth",
      fence: null,
      notAfter: Date.parse("2030-01-01T00:00:00Z") / 1000,
      clientId: "client_claude",
    });
  });

  it("takes an API key bound to one organization", () => {
    const subject = appTokenSubject(
      ctx({
        method: "apiKey",
        apiKey: { id: "k1", name: "k", userId: "u1" },
        tokenOrganizationId: "org_1",
      }),
      strict,
    );
    expect(subject).toMatchObject({ credential: "apiKey", fence: "org_1" });
  });

  it("refuses an API key bound to no organization", () => {
    expect(
      code(
        appTokenSubject(
          ctx({
            method: "apiKey",
            apiKey: { id: "k1", name: "k", userId: "u1" },
          }),
          strict,
        ),
      ),
    ).toBe("org_fence");
  });

  it("refuses an on-behalf-of key", () => {
    expect(
      code(
        appTokenSubject(
          ctx({
            method: "apiKey",
            onBehalfOf: true,
            apiKey: { id: "k1", name: "k", userId: "u1" },
            tokenOrganizationId: "org_1",
          }),
          proxy,
        ),
      ),
    ).toBe("credential_not_supported");
  });

  it("refuses a Studio JWT (x-studio-token, channel and gateway tokens)", () => {
    for (const options of [strict, proxy]) {
      expect(
        code(
          appTokenSubject(
            ctx({ method: "studioJwt", tokenOrganizationId: "org_1" }),
            options,
          ),
        ),
      ).toBe("credential_not_supported");
    }
  });

  it("takes a session only on Studio's own proxy, and never an impersonated one", () => {
    expect(code(appTokenSubject(ctx({ method: "session" }), strict))).toBe(
      "credential_not_supported",
    );
    expect(code(appTokenSubject(ctx({ method: "session" }), proxy))).toBe(
      "session",
    );
    expect(
      code(
        appTokenSubject(
          ctx({ method: "session", impersonatedBy: "admin_1" }),
          proxy,
        ),
      ),
    ).toBe("credential_not_supported");
  });

  it("refuses a caller with no user", () => {
    expect(
      code(
        appTokenSubject(
          { auth: { method: "mcpOAuth" } } as unknown as StudioContext,
          strict,
        ),
      ),
    ).toBe("unauthenticated");
  });
});

describe("appTokenIssuer", () => {
  it("is the configured public URL's origin, never the request's", () => {
    expect(
      appTokenIssuer(
        { baseUrl: "https://studio.decocms.com/x", nodeEnv: "production" },
        "https://evil.test",
      ),
    ).toBe("https://studio.decocms.com");
  });
  it("fails closed in production without one; dev and tests use the request", () => {
    expect(
      appTokenIssuer({ nodeEnv: "production" }, "https://evil.test"),
    ).toBeNull();
    expect(
      appTokenIssuer({ nodeEnv: "development" }, "http://localhost:3000/"),
    ).toBe("http://localhost:3000");
  });
});

describe("previousAppPublicJwk (rotation)", () => {
  it("reads a public JWK or its bare x, named by thumbprint", async () => {
    const key = await loadAppSigningKey(pkcs8());
    const fromX = await previousAppPublicJwk(key.publicJwk.x);
    expect(fromX).toEqual(key.publicJwk);
    expect(
      await previousAppPublicJwk(
        JSON.stringify({ kty: "OKP", crv: "Ed25519", x: key.publicJwk.x }),
      ),
    ).toEqual(key.publicJwk);
  });
  it("ignores anything else", async () => {
    for (const v of [undefined, "", "nope", '{"kty":"RSA","n":"x"}', "{bad"]) {
      expect(await previousAppPublicJwk(v)).toBeNull();
    }
  });
});

describe("token route rate", () => {
  it("allows 60 requests per user per minute", () => {
    resetTokenRate();
    const t = 1_000_000;
    for (let i = 0; i < 60; i++) expect(allowTokenRequest("u1", t)).toBe(true);
    expect(allowTokenRequest("u1", t)).toBe(false);
    expect(allowTokenRequest("u2", t)).toBe(true);
    expect(allowTokenRequest("u1", t + 60_000)).toBe(true);
  });
});

describe("signing keys at boot", () => {
  it("refuses the same key for app tokens and site tokens", () => {
    const k = pkcs8();
    expect(() =>
      resolveConfig({
        DECO_APP_TOKEN_SIGNING_KEY: k,
        DECO_SITE_TOKEN_SIGNING_KEY: k,
      }),
    ).toThrow("must differ");
    expect(() =>
      resolveConfig({
        DECO_APP_TOKEN_SIGNING_KEY: k,
        DECO_SITE_TOKEN_SIGNING_KEY: pkcs8(),
      }),
    ).not.toThrow();
  });
});
