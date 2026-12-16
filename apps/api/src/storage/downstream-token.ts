/**
 * Downstream Token Storage Implementation
 *
 * Handles CRUD operations for downstream MCP OAuth tokens.
 * Supports token caching and refresh for OAuth-enabled MCP connections.
 */

import type { Kysely } from "kysely";
import type { CredentialVault } from "../encryption/credential-vault";
import type { Database, DownstreamToken, TokenEndpointSource } from "./types";
import { generatePrefixedId } from "@decocms/shared/utils/generate-id";

/**
 * Data for creating/updating a downstream token
 */
export interface DownstreamTokenData {
  connectionId: string;
  accessToken: string;
  refreshToken: string | null;
  scope: string | null;
  expiresAt: Date | null;
  // Dynamic Client Registration info
  clientId: string | null;
  clientSecret: string | null;
  tokenEndpoint: string | null;
  /**
   * Where `tokenEndpoint` came from. Left out, the row reads as unknown,
   * which refresh treats like `client_supplied`.
   */
  tokenEndpointSource?: TokenEndpointSource | null;
}

const TOKEN_ENDPOINT_SOURCES: readonly TokenEndpointSource[] = [
  "proxy_pinned",
  "server_discovered",
  "server_configured",
  "client_supplied",
];

function parseTokenEndpointSource(
  value: string | null | undefined,
): TokenEndpointSource | null {
  return TOKEN_ENDPOINT_SOURCES.find((source) => source === value) ?? null;
}

/**
 * Whether Studio's server code chose this token endpoint, so a client secret
 * Studio holds may go there. An endpoint from a request body, or from a row
 * saved before sources were recorded, is not.
 */
export function isServerControlledTokenEndpoint(
  source: TokenEndpointSource | null | undefined,
): boolean {
  return (
    source === "proxy_pinned" ||
    source === "server_discovered" ||
    source === "server_configured"
  );
}

/**
 * Downstream Token Storage Implementation
 */
export class DownstreamTokenStorage {
  constructor(
    private db: Kysely<Database>,
    private vault: CredentialVault,
  ) {}

  async get(connectionId: string): Promise<DownstreamToken | null> {
    const row = await this.db
      .selectFrom("downstream_tokens")
      .selectAll()
      .where("connectionId", "=", connectionId)
      .executeTakeFirst();

    if (!row) return null;

    return decryptDownstreamTokenRow(this.vault, row);
  }

  async upsert(data: DownstreamTokenData): Promise<DownstreamToken> {
    const now = new Date().toISOString();

    // Encrypt sensitive fields
    const encryptedAccessToken = await this.vault.encrypt(data.accessToken);
    const encryptedRefreshToken = data.refreshToken
      ? await this.vault.encrypt(data.refreshToken)
      : null;
    const encryptedClientSecret = data.clientSecret
      ? await this.vault.encrypt(data.clientSecret)
      : null;
    const expiresAt = data.expiresAt?.toISOString() ?? null;
    const tokenEndpointSource = data.tokenEndpoint
      ? (data.tokenEndpointSource ?? null)
      : null;

    // Atomic upsert on the connectionId unique index — race-free under concurrent calls.
    const row = await this.db
      .insertInto("downstream_tokens")
      .values({
        id: generatePrefixedId("dtok"),
        connectionId: data.connectionId,
        accessToken: encryptedAccessToken,
        refreshToken: encryptedRefreshToken,
        scope: data.scope,
        expiresAt,
        clientId: data.clientId,
        clientSecret: encryptedClientSecret,
        tokenEndpoint: data.tokenEndpoint,
        tokenEndpointSource,
        createdAt: now as unknown as string,
        updatedAt: now as unknown as string,
      })
      .onConflict((oc) =>
        oc.column("connectionId").doUpdateSet({
          accessToken: encryptedAccessToken,
          refreshToken: encryptedRefreshToken,
          scope: data.scope,
          expiresAt,
          clientId: data.clientId,
          clientSecret: encryptedClientSecret,
          tokenEndpoint: data.tokenEndpoint,
          tokenEndpointSource,
          updatedAt: now,
        }),
      )
      .returning(["id", "createdAt"])
      .executeTakeFirstOrThrow();

    return {
      id: row.id,
      connectionId: data.connectionId,
      accessToken: data.accessToken,
      refreshToken: data.refreshToken,
      scope: data.scope,
      expiresAt: data.expiresAt,
      createdAt: row.createdAt as unknown as string,
      updatedAt: now,
      clientId: data.clientId,
      clientSecret: data.clientSecret,
      tokenEndpoint: data.tokenEndpoint,
      tokenEndpointSource,
    };
  }

  async delete(connectionId: string): Promise<void> {
    await this.db
      .deleteFrom("downstream_tokens")
      .where("connectionId", "=", connectionId)
      .execute();
  }

  /**
   * Check if token is expired or will expire within buffer time.
   *
   * Note: the default buffer is 0 (actual expiry). Callers that can refresh
   * should pass a buffer (e.g. 5 minutes) to refresh proactively.
   */
  isExpired(token: DownstreamToken, bufferMs: number = 0): boolean {
    if (!token.expiresAt) {
      // No expiry = never expires
      return false;
    }

    const expiresAt =
      token.expiresAt instanceof Date
        ? token.expiresAt
        : new Date(token.expiresAt);

    const expiryTime = expiresAt.getTime();
    if (Number.isNaN(expiryTime)) {
      // Fail-safe: if date is invalid, treat as expired
      return true;
    }

    return expiryTime - bufferMs < Date.now();
  }
}

/**
 * Row shape as read back from `downstream_tokens`, before decryption.
 */
export interface RawDownstreamTokenRow {
  id: string;
  connectionId: string;
  accessToken: string;
  refreshToken: string | null;
  scope: string | null;
  expiresAt: Date | string | null;
  createdAt: Date | string;
  updatedAt: Date | string;
  clientId: string | null;
  clientSecret: string | null;
  tokenEndpoint: string | null;
  tokenEndpointSource?: string | null;
}

/**
 * Decrypt sensitive fields from a database row. Corrupted ciphertext (a
 * tampered value, or a row encrypted under a vault key that has since been
 * rotated) makes AES-GCM's tag check throw — that must not crash the caller.
 * Callers already treat a missing row as "no cached token, go refresh/reconnect";
 * an undecryptable row degrades to the same outcome instead of a 500.
 * Exported standalone (no `this.db`) so it's unit-testable without Postgres.
 */
export async function decryptDownstreamTokenRow(
  vault: CredentialVault,
  row: RawDownstreamTokenRow,
): Promise<DownstreamToken | null> {
  try {
    const accessToken = await vault.decrypt(row.accessToken);
    const refreshToken = row.refreshToken
      ? await vault.decrypt(row.refreshToken)
      : null;
    const clientSecret = row.clientSecret
      ? await vault.decrypt(row.clientSecret)
      : null;

    return {
      id: row.id,
      connectionId: row.connectionId,
      accessToken,
      refreshToken,
      scope: row.scope,
      expiresAt: row.expiresAt,
      createdAt: row.createdAt,
      updatedAt: row.updatedAt,
      clientId: row.clientId,
      clientSecret,
      tokenEndpoint: row.tokenEndpoint,
      tokenEndpointSource: parseTokenEndpointSource(row.tokenEndpointSource),
    };
  } catch (error) {
    console.warn("[DownstreamToken] failed to decrypt token row", {
      connectionId: row.connectionId,
      message: error instanceof Error ? error.message : String(error),
    });
    return null;
  }
}
