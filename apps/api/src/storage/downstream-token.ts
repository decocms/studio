/**
 * Downstream Token Storage Implementation
 *
 * Handles CRUD operations for downstream MCP OAuth tokens.
 * Supports token caching and refresh for OAuth-enabled MCP connections.
 */

import type { Kysely } from "kysely";
import type { CredentialVault } from "../encryption/credential-vault";
import type { Database, DownstreamToken, StoredDownstreamToken } from "./types";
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
}

/**
 * Downstream Token Storage Implementation
 */
export class DownstreamTokenStorage {
  readonly table = "downstream_tokens";

  constructor(
    private db: Kysely<Database>,
    private vault: CredentialVault,
  ) {}

  async get(connectionId: string): Promise<StoredDownstreamToken | null> {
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
    const columns = await this.encryptColumns(data);

    // Atomic upsert on the connectionId unique index — race-free under concurrent calls.
    const row = await this.db
      .insertInto("downstream_tokens")
      .values({
        id: generatePrefixedId("dtok"),
        connectionId: data.connectionId,
        ...columns,
        createdAt: now as unknown as string,
        updatedAt: now as unknown as string,
      })
      .onConflict((oc) =>
        oc.column("connectionId").doUpdateSet({ ...columns, updatedAt: now }),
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
    };
  }

  async delete(connectionId: string): Promise<void> {
    await this.db
      .deleteFrom("downstream_tokens")
      .where("connectionId", "=", connectionId)
      .execute();
  }

  /** Save `data` only if the row is still the one `read` came from. */
  async replaceIfUnchanged(
    read: StoredDownstreamToken,
    data: DownstreamTokenData,
  ): Promise<boolean> {
    const result = await this.db
      .updateTable("downstream_tokens")
      .set({
        ...(await this.encryptColumns(data)),
        updatedAt: new Date().toISOString(),
      })
      .where("connectionId", "=", read.connectionId)
      .where("accessToken", "=", read.version)
      .executeTakeFirst();
    return result.numUpdatedRows > 0n;
  }

  /** Delete the row only if it is still the one `read` came from. */
  async deleteIfUnchanged(read: StoredDownstreamToken): Promise<boolean> {
    const result = await this.db
      .deleteFrom("downstream_tokens")
      .where("connectionId", "=", read.connectionId)
      .where("accessToken", "=", read.version)
      .executeTakeFirst();
    return result.numDeletedRows > 0n;
  }

  private async encryptColumns(data: DownstreamTokenData) {
    return {
      accessToken: await this.vault.encrypt(data.accessToken),
      refreshToken: data.refreshToken
        ? await this.vault.encrypt(data.refreshToken)
        : null,
      scope: data.scope,
      expiresAt: data.expiresAt?.toISOString() ?? null,
      clientId: data.clientId,
      clientSecret: data.clientSecret
        ? await this.vault.encrypt(data.clientSecret)
        : null,
      tokenEndpoint: data.tokenEndpoint,
    };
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
): Promise<StoredDownstreamToken | null> {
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
      version: row.accessToken,
    };
  } catch (error) {
    console.warn("[DownstreamToken] failed to decrypt token row", {
      connectionId: row.connectionId,
      message: error instanceof Error ? error.message : String(error),
    });
    return null;
  }
}
