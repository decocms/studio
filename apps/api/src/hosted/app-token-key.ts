/**
 * The key that signs app tokens: Better Auth's `jwt` plugin key pair (Ed25519
 * rows in `jwks`), the same key behind `set-auth-jwt`, published by the plugin
 * at `/api/auth/jwks` (Gimenes, 2026-12-05: no separate secret).
 *
 * The plugin's own `signJWT` writes only `{alg, kid}` in the header and cannot
 * set `typ`, so this reads the key exactly as the plugin does
 * (`plugins/jwt/sign.mjs`): the newest row by `createdAt`, created through the
 * plugin when there is none or it expired, its private JWK decrypted with
 * Better Auth's secret, and `kid` = the row id (what the JWKS publishes).
 *
 * What keeps the two kinds of token apart is the claims, not the key: an app
 * token has `typ: at+jwt` and `aud: deco:editor`; a session JWT has no `typ`
 * and Studio's base URL as `aud` (tested in app-token-key.test.ts). The editor
 * requires both, so it never accepts a session JWT, and Studio never verifies
 * a plugin JWT as a session.
 *
 * Rotation is Better Auth's: a new row (when `jwks.rotationInterval` is set,
 * or rows deleted, e.g. local-mode's heal of keys it cannot decrypt) makes the
 * next token carry the new `kid`; the JWKS lists old keys for the plugin's
 * grace period, and the editor refetches on an unknown `kid`.
 */
import { symmetricDecrypt } from "better-auth/crypto";
import { importJWK } from "jose";

export interface AppSigningKey {
  /** The `jwks` row id, which the plugin's JWKS publishes as `kid`. */
  kid: string;
  privateKey: CryptoKey | Uint8Array;
}

/** Hands out the current signing key, or null when there is none to use. */
export type AppSigner = () => Promise<AppSigningKey | null>;

interface JwksRow {
  id: string;
  publicKey: string;
  privateKey: string;
  createdAt: Date | string;
  expiresAt?: Date | string | null;
  alg?: string | null;
  crv?: string | null;
}

/** The part of a Better Auth instance this file uses. */
export interface BetterAuthKeySource {
  $context: Promise<{
    secret: string;
    adapter: {
      findMany<T>(args: { model: string }): Promise<T[]>;
    };
  }>;
  api: {
    signJWT(args: {
      body: { payload: Record<string, unknown> };
    }): Promise<unknown>;
  };
}

const time = (v: Date | string | null | undefined) =>
  v ? new Date(v).getTime() : Number.NaN;

const usable = (row: JwksRow | null, now: number): row is JwksRow =>
  !!row && !(row.expiresAt && time(row.expiresAt) < now);

/**
 * The plugin's `getLatestKey` (newest `createdAt`), skipping expired rows so a
 * tie in `createdAt` never hands back the key a rotation just replaced.
 */
function latest(rows: JwksRow[], now: number): JwksRow | null {
  return (
    rows
      .filter((r) => usable(r, now))
      .sort((a, b) => time(b.createdAt) - time(a.createdAt))[0] ?? null
  );
}

/** Decrypted keys per row id: a row's key never changes. */
const decrypted = new Map<string, Promise<AppSigningKey>>();
/** The newest row, re-read at most every LATEST_TTL_MS (rotation shows up within it). */
const LATEST_TTL_MS = 60_000;
let latestRow: { row: JwksRow; at: number } | null = null;

/** For tests. */
export function resetAppSigningKeyCache() {
  decrypted.clear();
  latestRow = null;
}

async function decrypt(row: JwksRow, secret: string): Promise<AppSigningKey> {
  const alg = row.alg ?? "EdDSA";
  const crv = row.crv ?? (JSON.parse(row.publicKey) as { crv?: string }).crv;
  if (alg !== "EdDSA" || (crv !== undefined && crv !== "Ed25519")) {
    throw new Error(
      `Better Auth's JWT key ${row.id} is ${alg}/${crv}; app tokens need Ed25519`,
    );
  }
  const privateJwk = await symmetricDecrypt({
    key: secret,
    data: JSON.parse(row.privateKey),
  });
  const privateKey = await importJWK(JSON.parse(privateJwk), "EdDSA");
  return { kid: row.id, privateKey: privateKey as CryptoKey | Uint8Array };
}

/** The current app-token signer over Better Auth's `jwt` plugin key. */
export function betterAuthSigner(auth: BetterAuthKeySource): AppSigner {
  return async () => {
    const context = await auth.$context;
    const now = Date.now();
    let row =
      latestRow && now - latestRow.at < LATEST_TTL_MS ? latestRow.row : null;
    if (!usable(row, now)) {
      row = latest(
        await context.adapter.findMany<JwksRow>({ model: "jwks" }),
        now,
      );
      if (!usable(row, now)) {
        // No key yet, or it expired: the plugin makes one (as on its first
        // set-auth-jwt), then read it back.
        await auth.api.signJWT({ body: { payload: {} } });
        row = latest(
          await context.adapter.findMany<JwksRow>({ model: "jwks" }),
          now,
        );
      }
      if (!usable(row, now)) return null;
      latestRow = { row, at: now };
    }
    const current = row;
    let found = decrypted.get(current.id);
    if (!found) {
      found = decrypt(current, context.secret);
      found.catch(() => decrypted.delete(current.id));
      decrypted.set(current.id, found);
    }
    return found;
  };
}
