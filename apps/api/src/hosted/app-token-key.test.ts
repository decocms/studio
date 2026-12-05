/**
 * App tokens signed with Better Auth's `jwt` plugin key, against a real Better
 * Auth (memory adapter) built with Studio's plugin options: the key and `kid`
 * are the ones the plugin's JWKS publishes, an app token verifies against that
 * JWKS, and a session JWT (`set-auth-jwt`) never looks like an app token.
 */
import { beforeEach, describe, expect, it } from "bun:test";
import { betterAuth } from "better-auth";
import { memoryAdapter } from "better-auth/adapters/memory";
import { jwt } from "better-auth/plugins";
import {
  createLocalJWKSet,
  decodeJwt,
  decodeProtectedHeader,
  jwtVerify,
  SignJWT,
} from "jose";
import { JWT_PLUGIN_OPTIONS } from "@/auth/jwt-plugin-options";
import {
  type BetterAuthKeySource,
  betterAuthSigner,
  resetAppSigningKeyCache,
} from "./app-token-key";

const BASE = "http://studio.test";

function makeAuth() {
  const db: Record<string, unknown[]> = {
    user: [],
    session: [],
    account: [],
    verification: [],
    jwks: [],
  };
  const auth = betterAuth({
    baseURL: BASE,
    secret: "test-secret-test-secret-test-secret-0123",
    database: memoryAdapter(db),
    emailAndPassword: { enabled: true },
    plugins: [jwt(JWT_PLUGIN_OPTIONS)],
  });
  return { auth, db };
}

async function jwks(auth: ReturnType<typeof makeAuth>["auth"]) {
  const res = await auth.handler(new Request(`${BASE}/api/auth/jwks`));
  return (await res.json()) as { keys: Array<Record<string, string>> };
}

describe("app tokens over Better Auth's jwt plugin key", () => {
  beforeEach(() => resetAppSigningKeyCache());

  it("signs with the plugin's current key; kid matches its JWKS; typ at+jwt", async () => {
    const { auth } = makeAuth();
    const signer = betterAuthSigner(auth as unknown as BetterAuthKeySource);
    const key = await signer();
    if (!key) throw new Error("no key");
    const set = await jwks(auth);
    expect(set.keys.map((k) => k.kid)).toEqual([key.kid]);
    expect(set.keys[0]).toMatchObject({
      kty: "OKP",
      crv: "Ed25519",
      alg: "EdDSA",
    });
    const token = await new SignJWT({ sub: "u1" })
      .setProtectedHeader({ alg: "EdDSA", typ: "at+jwt", kid: key.kid })
      .setIssuer(BASE)
      .setAudience("deco:editor")
      .setIssuedAt()
      .setExpirationTime("5m")
      .sign(key.privateKey);
    const { protectedHeader } = await jwtVerify(
      token,
      createLocalJWKSet(set as never),
      {
        issuer: BASE,
        audience: "deco:editor",
        typ: "at+jwt",
        algorithms: ["EdDSA"],
      },
    );
    expect(protectedHeader.kid).toBe(key.kid);
  });

  it("uses the key the plugin already has, and a newer one after a rotation", async () => {
    const { auth, db } = makeAuth();
    const first = (await jwks(auth)).keys[0]!.kid;
    const signer = betterAuthSigner(auth as unknown as BetterAuthKeySource);
    expect((await signer())?.kid).toBe(first);
    // Better Auth's rotation: a new row (as when the old one expires, or the
    // local-mode heal deletes one it cannot decrypt) becomes the latest.
    (db.jwks as Array<{ expiresAt?: Date }>)[0]!.expiresAt = new Date(
      Date.now() - 1000,
    );
    resetAppSigningKeyCache();
    const next = await signer();
    expect(next?.kid).not.toBe(first);
    expect((await jwks(auth)).keys.map((k) => k.kid)).toContain(next!.kid);
  });

  it("a session JWT (set-auth-jwt) has no typ and Studio's URL as aud: never an app token", async () => {
    const { auth } = makeAuth();
    const signUp = await auth.handler(
      new Request(`${BASE}/api/auth/sign-up/email`, {
        method: "POST",
        headers: { "content-type": "application/json", origin: BASE },
        body: JSON.stringify({
          email: "a@b.co",
          password: "password-123456",
          name: "A",
        }),
      }),
    );
    const cookie = signUp.headers.get("set-cookie")?.split(";")[0];
    expect(cookie).toBeTruthy();
    const session = await auth.handler(
      new Request(`${BASE}/api/auth/get-session`, {
        headers: { cookie: cookie! },
      }),
    );
    const sessionJwt = session.headers.get("set-auth-jwt");
    expect(sessionJwt).toBeTruthy();
    const header = decodeProtectedHeader(sessionJwt!);
    const claims = decodeJwt(sessionJwt!);
    expect(header.typ).toBeUndefined();
    expect(claims.aud).toBe(BASE);
    expect(claims.aud).not.toBe("deco:editor");
    // It verifies with the same JWKS, so only typ and aud keep it out.
    const set = await jwks(auth);
    await expect(
      jwtVerify(sessionJwt!, createLocalJWKSet(set as never), {
        audience: "deco:editor",
      }),
    ).rejects.toThrow();
    await expect(
      jwtVerify(sessionJwt!, createLocalJWKSet(set as never), {
        typ: "at+jwt",
      }),
    ).rejects.toThrow();
  });
});
