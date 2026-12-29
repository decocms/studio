/**
 * Site tokens: what a hosted site passes as `createCMS({ token })` to send
 * telemetry. A token is a JWS (compact JWT) signed by Studio with Ed25519:
 *
 *   header  {"alg":"EdDSA","typ":"JWT"}
 *   payload {"site":"<site>","kid":"<token id>","iat":<unix seconds>}
 *
 * No expiry and no revocation: the edge checks only the signature, and stamps
 * the telemetry with the token's site. Issuing again only adds a token; the
 * older ones keep working for as long as the signing key does. Studio records
 * what it issued (kid, time, who asked), never the token, which is shown once.
 *
 * A key pair is one of those tokens (the private key) and a browser key for
 * Deco Analytics, signed by the same key under the same `kid`:
 *
 *   payload {"use":"analytics","site_id":"<analytics id>","site_slug":"<site>",
 *            "kid","iat"}
 *
 * The browser key is printed in the page source, so it must never carry
 * `site`: the edge would take it for a server token. Being public, it is kept
 * in the record.
 */

import type { KVStorage } from "@/storage/kv";

/** What the organization's members see of an issued token. */
export interface SiteTokenRecord {
  kid: string;
  /** Issued at, Unix seconds (the token's `iat`). */
  iat: number;
  /** Only on a key pair. */
  analyticsSiteId?: string;
  publicKey?: string;
}

/** Stored, not listed. Records from before it have none. */
export interface SiteTokenIssuer {
  userId: string;
  /** The credential kind (`auth.method`). */
  method: string;
  apiKeyId?: string;
  /** The deployment admin acting as `userId`. */
  impersonatedBy?: string;
}

// OPEN: O-S2 — token records live in the org KV per site; no migration.
/** Reserved: the generic kv REST API refuses keys under it. */
export const SITE_TOKENS_KEY_PREFIX = "site-tokens:";

function recordsKey(site: string): string {
  return `${SITE_TOKENS_KEY_PREFIX}${site}`;
}

function parseRecords(
  value: Record<string, unknown> | null,
): SiteTokenRecord[] {
  const tokens = value?.tokens;
  if (!Array.isArray(tokens)) return [];
  return tokens
    .filter(
      (t): t is SiteTokenRecord =>
        typeof t === "object" &&
        t !== null &&
        typeof (t as SiteTokenRecord).kid === "string" &&
        typeof (t as SiteTokenRecord).iat === "number",
    )
    .map(({ kid, iat, analyticsSiteId, publicKey }) => ({
      kid,
      iat,
      ...(typeof analyticsSiteId === "string" ? { analyticsSiteId } : {}),
      ...(typeof publicKey === "string" ? { publicKey } : {}),
    }));
}

export async function listSiteTokens(
  kv: KVStorage,
  organizationId: string,
  site: string,
): Promise<SiteTokenRecord[]> {
  return parseRecords(await kv.get(organizationId, recordsKey(site)));
}

const b64u = (bytes: Uint8Array | ArrayBuffer) =>
  Buffer.from(
    bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes),
  ).toString("base64url");

// OPEN: O-S6 — the signing key is base64 PKCS8 (`openssl genpkey -algorithm ed25519`).
export function importSigningKey(base64Pkcs8: string): Promise<CryptoKey> {
  return crypto.subtle.importKey(
    "pkcs8",
    Buffer.from(base64Pkcs8, "base64"),
    { name: "Ed25519" },
    false,
    ["sign"],
  );
}

async function signToken(
  key: CryptoKey,
  payload: Record<string, unknown>,
): Promise<string> {
  const encode = (value: unknown) =>
    b64u(new TextEncoder().encode(JSON.stringify(value)));
  const signingInput = `${encode({ alg: "EdDSA", typ: "JWT" })}.${encode(payload)}`;
  const signature = await crypto.subtle.sign(
    { name: "Ed25519" },
    key,
    new TextEncoder().encode(signingInput),
  );
  return `${signingInput}.${b64u(signature)}`;
}

export function createSiteTokens(deps: {
  kv: KVStorage;
  signingKey: () => Promise<CryptoKey>;
}) {
  // OPEN: O-15 — kid is this token's id: 16 random bytes, base64url.
  const newRecord = (): SiteTokenRecord => ({
    kid: b64u(crypto.getRandomValues(new Uint8Array(16))),
    iat: Math.floor(Date.now() / 1000),
  });

  const save = (
    organizationId: string,
    site: string,
    record: SiteTokenRecord,
    issuedBy: SiteTokenIssuer,
  ) =>
    deps.kv.append(organizationId, recordsKey(site), "tokens", {
      ...record,
      issuedBy,
    });

  return {
    list: (organizationId: string, site: string) =>
      listSiteTokens(deps.kv, organizationId, site),

    async issue(
      organizationId: string,
      site: string,
      issuedBy: SiteTokenIssuer,
    ) {
      const record = newRecord();
      const token = await signToken(await deps.signingKey(), {
        site,
        ...record,
      });
      await save(organizationId, site, record, issuedBy);
      return { token, record };
    },

    /** The caller has proven that `analyticsSiteId` is the site's. */
    async issuePair(
      organizationId: string,
      site: string,
      analyticsSiteId: string,
      issuedBy: SiteTokenIssuer,
    ) {
      const { kid, iat } = newRecord();
      const key = await deps.signingKey();
      const [privateKey, publicKey] = await Promise.all([
        signToken(key, { site, kid, iat }),
        signToken(key, {
          use: "analytics",
          site_id: analyticsSiteId,
          site_slug: site,
          kid,
          iat,
        }),
      ]);
      const record = { kid, iat, analyticsSiteId, publicKey };
      await save(organizationId, site, record, issuedBy);
      return { privateKey, publicKey, record };
    },
  };
}
