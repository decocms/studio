/**
 * Downstream Token Storage Implementation
 *
 * Handles CRUD operations for downstream MCP OAuth tokens.
 * Supports token caching and refresh for OAuth-enabled MCP connections.
 */

import type { Kysely } from "kysely";
import type { CredentialVault } from "../encryption/credential-vault";
import { decryptGrant, encryptGrant, isGrantExpired } from "./credentials";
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
  readonly isExpired = isGrantExpired;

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
    const grant = await encryptGrant(this.vault, data);
    return {
      accessToken: grant.secret,
      refreshToken: grant.refresh_token,
      scope: grant.scope,
      expiresAt: grant.expires_at?.toISOString() ?? null,
      clientId: grant.client_id,
      clientSecret: grant.client_secret,
      tokenEndpoint: grant.token_endpoint,
    };
  }
}

/**
 * Row shape as read back from `downstream_tokens`, before decryption.
 */
export type RawDownstreamTokenRow = DownstreamToken;

/** Exported standalone (no `this.db`) so it's unit-testable without Postgres. */
export function decryptDownstreamTokenRow(
  vault: CredentialVault,
  row: RawDownstreamTokenRow,
): Promise<StoredDownstreamToken | null> {
  const warning = "[DownstreamToken] failed to decrypt token row";
  const { connectionId } = row;
  return decryptGrant(vault, row, warning, { connectionId });
}
