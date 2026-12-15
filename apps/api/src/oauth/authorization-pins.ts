/**
 * Which token endpoint may redeem a code that the OAuth proxy sent the
 * browser to get.
 *
 * The proxy reads an origin's authorization server metadata on every request,
 * so the origin could name one server when the browser is sent to authorize
 * and another when the code comes back: the code and its PKCE verifier would
 * then reach a token endpoint of the origin's choosing, which can redeem the
 * code at the server that issued it. The authorize leg pins the token endpoint
 * under the PKCE challenge, and the token leg only sends the code there.
 *
 * Pins live in the organization's kv table under a reserved prefix, so every
 * replica sees them, and expire after ten minutes, like the browser flow.
 */

import { createHash } from "node:crypto";
import type { Kysely } from "kysely";
import type { Database } from "../storage/types";

export const AUTHORIZATION_PIN_KEY_PREFIX = "oauth-proxy-pin:";
const PIN_TTL_MS = 10 * 60_000;
/**
 * Live pins kept per connection. The authorize leg is open to anonymous
 * callers, so past this the oldest pins are dropped rather than new
 * authorizations refused.
 */
const MAX_LIVE_PINS_PER_CONNECTION = 200;

export interface AuthorizationPin {
  tokenEndpoint: string;
  authMethods?: unknown;
}

/** RFC 7636 S256: BASE64URL(SHA256(code_verifier)). */
export function pkceS256Challenge(codeVerifier: string): string {
  return createHash("sha256").update(codeVerifier).digest("base64url");
}

function pinKey(connectionId: string, codeChallenge: string): string {
  return `${AUTHORIZATION_PIN_KEY_PREFIX}${connectionId}:${codeChallenge}`;
}

export class AuthorizationPins {
  constructor(private readonly db: Kysely<Database>) {}

  /**
   * Pin a challenge to a token endpoint. A pin is never replaced, so nobody
   * can repoint a flow in progress: false when the challenge is pinned to
   * another endpoint. Pinning the same endpoint again (a reloaded authorize
   * page) succeeds.
   */
  async remember(
    organizationId: string,
    connectionId: string,
    codeChallenge: string,
    pin: AuthorizationPin,
  ): Promise<boolean> {
    const now = new Date();
    // Abandoned flows would otherwise stay forever.
    await this.db
      .deleteFrom("kv")
      .where("organization_id", "=", organizationId)
      .where("key", "like", `${AUTHORIZATION_PIN_KEY_PREFIX}%`)
      .where("updated_at", "<", new Date(now.getTime() - PIN_TTL_MS))
      .execute();
    const oldest = await this.db
      .selectFrom("kv")
      .select("key")
      .where("organization_id", "=", organizationId)
      .where("key", "like", `${AUTHORIZATION_PIN_KEY_PREFIX}${connectionId}:%`)
      .orderBy("updated_at", "desc")
      .offset(MAX_LIVE_PINS_PER_CONNECTION - 1)
      .execute();
    if (oldest.length > 0) {
      await this.db
        .deleteFrom("kv")
        .where("organization_id", "=", organizationId)
        .where(
          "key",
          "in",
          oldest.map((row) => row.key),
        )
        .execute();
    }
    const value = JSON.stringify({
      tokenEndpoint: pin.tokenEndpoint,
      ...(pin.authMethods !== undefined && { authMethods: pin.authMethods }),
    });
    const inserted = await this.db
      .insertInto("kv")
      .values({
        organization_id: organizationId,
        key: pinKey(connectionId, codeChallenge),
        value,
        updated_at: now,
      })
      .onConflict((oc) => oc.columns(["organization_id", "key"]).doNothing())
      .returning("key")
      .executeTakeFirst();
    if (inserted) return true;
    const existing = await this.db
      .selectFrom("kv")
      .select("value")
      .where("organization_id", "=", organizationId)
      .where("key", "=", pinKey(connectionId, codeChallenge))
      .executeTakeFirst();
    const existingValue = (
      typeof existing?.value === "string"
        ? JSON.parse(existing.value)
        : existing?.value
    ) as Record<string, unknown> | undefined;
    return existingValue?.tokenEndpoint === pin.tokenEndpoint;
  }

  /** The pin for this code verifier, once; null when none is live. */
  async consume(
    organizationId: string,
    connectionId: string,
    codeVerifier: string,
  ): Promise<AuthorizationPin | null> {
    const row = await this.db
      .deleteFrom("kv")
      .where("organization_id", "=", organizationId)
      .where("key", "=", pinKey(connectionId, pkceS256Challenge(codeVerifier)))
      .returning(["value", "updated_at"])
      .executeTakeFirst();
    if (!row) return null;
    if (Date.now() - new Date(row.updated_at).getTime() > PIN_TTL_MS) {
      return null;
    }
    const value = (
      typeof row.value === "string" ? JSON.parse(row.value) : row.value
    ) as Record<string, unknown>;
    return typeof value.tokenEndpoint === "string"
      ? { tokenEndpoint: value.tokenEndpoint, authMethods: value.authMethods }
      : null;
  }
}
