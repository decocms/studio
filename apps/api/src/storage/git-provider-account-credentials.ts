import type { Kysely } from "kysely";
import type { CredentialVault } from "../encryption/credential-vault";
import { decryptGrant, encryptGrant, isGrantExpired } from "./credentials";
import type { DownstreamTokenData } from "./downstream-token";
import type {
  Database,
  GitProviderAccountCredentialTable,
  StoredDownstreamToken,
} from "./types";

/**
 * `git_provider_account_credentials` (migration 199): the OAuth grant or
 * long-lived token of an `oauth` / `token` git provider account. Same
 * encrypted columns and the same `OAuthGrantStore` surface as
 * `DownstreamTokenStorage`, so `getValidDownstreamAccessToken` /
 * `refreshAndStore` work unchanged — here `DownstreamToken.connectionId`
 * carries the account id.
 */
export class GitProviderAccountCredentialStorage {
  readonly table = "git_provider_account_credentials";
  readonly isExpired = isGrantExpired;

  constructor(
    private readonly db: Kysely<Database>,
    private readonly vault: CredentialVault,
  ) {}

  async get(accountId: string): Promise<StoredDownstreamToken | null> {
    const row = await this.db
      .selectFrom("git_provider_account_credentials")
      .selectAll()
      .where("account_id", "=", accountId)
      .executeTakeFirst();
    if (!row) return null;
    return decryptGitProviderAccountCredentialRow(this.vault, row);
  }

  /** `data.connectionId` is the account id (see module doc). */
  async upsert(data: DownstreamTokenData): Promise<void> {
    const columns = await this.encryptColumns(data);
    await this.db
      .insertInto("git_provider_account_credentials")
      .values({ account_id: data.connectionId, ...columns })
      .onConflict((oc) =>
        oc
          .column("account_id")
          .doUpdateSet({ ...columns, updated_at: new Date() }),
      )
      .execute();
  }

  async delete(accountId: string): Promise<void> {
    await this.db
      .deleteFrom("git_provider_account_credentials")
      .where("account_id", "=", accountId)
      .execute();
  }

  /** Save `data` only if the row is still the one `read` came from. */
  async replaceIfUnchanged(
    read: StoredDownstreamToken,
    data: DownstreamTokenData,
  ): Promise<boolean> {
    const result = await this.db
      .updateTable("git_provider_account_credentials")
      .set({ ...(await this.encryptColumns(data)), updated_at: new Date() })
      .where("account_id", "=", read.connectionId)
      .where("access_token", "=", read.version)
      .executeTakeFirst();
    return result.numUpdatedRows > 0n;
  }

  /** Delete the row only if it is still the one `read` came from. */
  async deleteIfUnchanged(read: StoredDownstreamToken): Promise<boolean> {
    const result = await this.db
      .deleteFrom("git_provider_account_credentials")
      .where("account_id", "=", read.connectionId)
      .where("access_token", "=", read.version)
      .executeTakeFirst();
    return result.numDeletedRows > 0n;
  }

  private async encryptColumns(data: DownstreamTokenData) {
    const { secret, ...columns } = await encryptGrant(this.vault, data);
    return { access_token: secret, ...columns };
  }
}

/**
 * Row shape as read back from `git_provider_account_credentials`, before
 * decryption.
 */
export type RawGitProviderAccountCredentialRow = Pick<
  GitProviderAccountCredentialTable,
  | "access_token"
  | "refresh_token"
  | "scope"
  | "client_id"
  | "client_secret"
  | "token_endpoint"
> & {
  account_id: string;
  expires_at: Date | string | null;
  created_at: Date | string;
  updated_at: Date | string;
};

/** Exported standalone (no `this.db`) so it's unit-testable without Postgres. */
export function decryptGitProviderAccountCredentialRow(
  vault: CredentialVault,
  row: RawGitProviderAccountCredentialRow,
): Promise<StoredDownstreamToken | null> {
  const grant = {
    id: row.account_id,
    connectionId: row.account_id,
    accessToken: row.access_token,
    refreshToken: row.refresh_token,
    scope: row.scope,
    expiresAt: row.expires_at,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
    clientId: row.client_id,
    clientSecret: row.client_secret,
    tokenEndpoint: row.token_endpoint,
  };
  const warning =
    "[GitProviderAccountCredential] failed to decrypt credential row";
  return decryptGrant(vault, grant, warning, { accountId: row.account_id });
}
