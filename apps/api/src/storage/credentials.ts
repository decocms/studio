/**
 * The shared store for credentials: one row of `credentials` per secret. A
 * channel connection names the ones it uses in `channels.credential_links`,
 * one per purpose (`api`, `webhook`, `reader`), and several may share one.
 *
 * To use an OAuth token, pass this store and the credential's id to
 * `getValidDownstreamAccessToken` (`oauth/token-refresh.ts`), which refreshes
 * it when needed.
 *
 * The grant functions also serve the stores of MCP connections and git
 * accounts, which still have their own tables.
 */
import { generatePrefixedId } from "@decocms/shared/utils/generate-id";
import type { Kysely } from "kysely";
import { ConflictError } from "../core/conflict-error";
import type { CredentialVault } from "../encryption/credential-vault";
import type { OAuthGrantStore } from "../oauth/token-refresh";
import type { DownstreamTokenData } from "./downstream-token";
import type {
  CredentialTable,
  CredentialType,
  Database,
  DownstreamToken,
  StoredDownstreamToken,
} from "./types";

type Grant = Omit<DownstreamTokenData, "connectionId">;

/** The grant's columns, with its secrets encrypted. What it lacks is null. */
export async function encryptGrant(
  vault: CredentialVault,
  grant: Partial<Grant> & { accessToken: string },
) {
  const encrypt = async (secret: string | null | undefined) =>
    secret ? await vault.encrypt(secret) : null;
  return {
    secret: await vault.encrypt(grant.accessToken),
    refresh_token: await encrypt(grant.refreshToken),
    scope: grant.scope ?? null,
    expires_at: grant.expiresAt ?? null,
    client_id: grant.clientId ?? null,
    client_secret: await encrypt(grant.clientSecret),
    token_endpoint: grant.tokenEndpoint ?? null,
  };
}

/**
 * The grant with its secrets decrypted. One that can't be (tampered with, or
 * encrypted under a key rotated since) reads as missing, with a warning:
 * callers answer that with "connect again" instead of a 500.
 */
export async function decryptGrant(
  vault: CredentialVault,
  row: DownstreamToken,
  warning: string,
  owner: Record<string, string>,
): Promise<StoredDownstreamToken | null> {
  const decrypt = async (secret: string | null) =>
    secret ? await vault.decrypt(secret) : null;
  try {
    return {
      ...row,
      accessToken: await vault.decrypt(row.accessToken),
      refreshToken: await decrypt(row.refreshToken),
      clientSecret: await decrypt(row.clientSecret),
      version: row.accessToken,
    };
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    console.warn(warning, { ...owner, message });
    return null;
  }
}

/**
 * Whether the grant has expired, or will within `bufferMs`, for callers that
 * refresh ahead of time. No expiry never expires; an invalid one has expired.
 */
export function isGrantExpired(grant: DownstreamToken, bufferMs = 0): boolean {
  if (!grant.expiresAt) return false;
  const expiresAt = new Date(grant.expiresAt).getTime();
  return Number.isNaN(expiresAt) || expiresAt - bufferMs < Date.now();
}

/** What a channel connection uses a credential for. */
export interface CredentialUse {
  organizationId: string;
  connectionId: string;
  purpose: string;
}

/** A secret to save; an `oauth` one comes with what its refresh takes. */
export type NewCredential = { secret: string; createdBy: string | null } & (
  | { type: Exclude<CredentialType, "oauth"> }
  | ({ type: "oauth" } & Omit<Grant, "accessToken">)
);

export class CredentialStorage implements OAuthGrantStore {
  readonly table = "credentials";
  readonly isExpired = isGrantExpired;

  constructor(
    private readonly db: Kysely<Database>,
    private readonly vault: CredentialVault,
  ) {}

  /** Null when there is none. An `oauth` one's access token may have expired. */
  async read(use: CredentialUse) {
    const row = await linkedCredentials(this.db, use)
      .selectAll("k")
      .executeTakeFirst();
    const grant = row && (await this.decrypt(row));
    if (!grant) return null;
    return {
      id: row.id,
      type: row.type,
      secret: grant.accessToken,
      createdBy: row.created_by,
      createdAt: row.created_at,
    };
  }

  /**
   * Saves a new credential, or replaces the current one for all that share it.
   * Returns its id; null when the organization has no such connection.
   */
  async save(
    use: CredentialUse,
    credential: NewCredential,
  ): Promise<string | null> {
    const grant = { ...credential, accessToken: credential.secret };
    const now = new Date();
    const columns = {
      ...(await encryptGrant(this.vault, grant)),
      type: credential.type,
      created_by: credential.createdBy,
      created_at: now,
      updated_at: now,
    };
    return inTransaction(this.db, async (trx) => {
      const linked = await lockCredentials(trx, use);
      if (!linked) return null;
      const [current] = linked;
      const id = current ?? generatePrefixedId("cred");
      await trx
        .insertInto("credentials")
        .values({ id, organization_id: use.organizationId, ...columns })
        .onConflict((oc) => oc.column("id").doUpdateSet(columns))
        .execute();
      if (current) return id;
      await trx
        .insertInto("channels.credential_links")
        .values({
          connection_id: use.connectionId,
          purpose: use.purpose,
          credential_id: id,
        })
        .execute();
      return id;
    });
  }

  /**
   * Saves the account a connection is (`external_id`) with its credentials, by
   * purpose. False when the organization has no such connection. Throws when
   * another of its connections of the same source has the account.
   */
  async saveAccount(
    connection: Omit<CredentialUse, "purpose">,
    externalId: string,
    credentials: Record<string, NewCredential>,
  ): Promise<boolean> {
    try {
      return await inTransaction(this.db, async (trx) => {
        const result = await trx
          .updateTable("channels.connections")
          .set({ external_id: externalId, updated_at: new Date() })
          .where("id", "=", connection.connectionId)
          .where("organization_id", "=", connection.organizationId)
          .executeTakeFirst();
        if (result.numUpdatedRows === 0n) return false;
        const store = new CredentialStorage(trx, this.vault);
        for (const [purpose, credential] of Object.entries(credentials)) {
          await store.save({ ...connection, purpose }, credential);
        }
        return true;
      });
    } catch (error) {
      if ((error as { code?: string }).code !== "23505") throw error;
      throw new ConflictError(
        `Another channel of this organization is already connected to ${externalId}.`,
      );
    }
  }

  /** False when there was none. One that other connections share stays. */
  async remove(use: CredentialUse): Promise<boolean> {
    return inTransaction(this.db, (trx) => unlinkCredentials(trx, use));
  }

  /**
   * By id alone, whatever the organization: only for the refresh
   * (`oauth/token-refresh.ts`), given an id that `read` or `save` returned.
   */
  async get(credentialId: string): Promise<StoredDownstreamToken | null> {
    const row = await this.db
      .selectFrom("credentials")
      .selectAll()
      .where("id", "=", credentialId)
      .executeTakeFirst();
    return row ? this.decrypt(row) : null;
  }

  /** Save `data` only if the row is still the one `read` came from. */
  async replaceIfUnchanged(
    read: StoredDownstreamToken,
    data: DownstreamTokenData,
  ): Promise<boolean> {
    const columns = await encryptGrant(this.vault, data);
    const result = await this.db
      .updateTable("credentials")
      .set({ ...columns, updated_at: new Date() })
      .where("id", "=", read.connectionId)
      .where("secret", "=", read.version)
      .executeTakeFirst();
    return result.numUpdatedRows > 0n;
  }

  /** Delete the row and its links only if it is still the one `read` came from. */
  async deleteIfUnchanged(read: StoredDownstreamToken): Promise<boolean> {
    const result = await this.db
      .deleteFrom("credentials")
      .where("id", "=", read.connectionId)
      .where("secret", "=", read.version)
      .executeTakeFirst();
    return result.numDeletedRows > 0n;
  }

  private decrypt(row: CredentialTable) {
    const grant = {
      id: row.id,
      connectionId: row.id,
      accessToken: row.secret,
      refreshToken: row.refresh_token,
      scope: row.scope,
      expiresAt: row.expires_at,
      createdAt: row.created_at,
      updatedAt: row.updated_at,
      clientId: row.client_id,
      clientSecret: row.client_secret,
      tokenEndpoint: row.token_endpoint,
    };
    const warning = "[Credential] failed to decrypt credential row";
    return decryptGrant(this.vault, grant, warning, { credentialId: row.id });
  }
}

/** Runs `fn` in the transaction `db` is, or in a new one. */
export function inTransaction<T>(
  db: Kysely<Database>,
  fn: (trx: Kysely<Database>) => Promise<T>,
): Promise<T> {
  return db.isTransaction ? fn(db) : db.transaction().execute(fn);
}

/** One use of a connection, or all of them when `purpose` is left out. */
type CredentialUses = Omit<CredentialUse, "purpose"> & { purpose?: string };

/**
 * Removes the links, and the credentials that no other connection uses, in the
 * caller's transaction. False when there were none.
 */
export async function unlinkCredentials(
  trx: Kysely<Database>,
  uses: CredentialUses,
): Promise<boolean> {
  const linked = await lockCredentials(trx, uses);
  if (!linked?.length) return false;
  let links = trx
    .deleteFrom("channels.credential_links")
    .where("connection_id", "=", uses.connectionId);
  if (uses.purpose !== undefined) {
    links = links.where("purpose", "=", uses.purpose);
  }
  await links.execute();
  const stillUsed = trx
    .selectFrom("channels.credential_links")
    .select("credential_id")
    .where("credential_id", "in", linked);
  await trx
    .deleteFrom("credentials")
    .where("id", "in", linked)
    .where("id", "not in", stillUsed)
    .execute();
  return true;
}

/**
 * Locks the connection, so its links change one at a time, and its credentials,
 * so when two connections drop the one they share, the second sees it was the
 * last. Returns their ids; null when the organization has no such connection.
 */
async function lockCredentials(
  trx: Kysely<Database>,
  uses: CredentialUses,
): Promise<string[] | null> {
  const connection = await trx
    .selectFrom("channels.connections")
    .select("id")
    .where("id", "=", uses.connectionId)
    .where("organization_id", "=", uses.organizationId)
    .forUpdate()
    .executeTakeFirst();
  if (!connection) return null;
  const linked = await linkedCredentials(trx, uses)
    .select("k.id")
    .orderBy("k.id")
    .forUpdate("k")
    .execute();
  return linked.map((credential) => credential.id);
}

function linkedCredentials(db: Kysely<Database>, uses: CredentialUses) {
  const linked = db
    .selectFrom("credentials as k")
    .innerJoin("channels.credential_links as l", "l.credential_id", "k.id")
    .where("k.organization_id", "=", uses.organizationId)
    .where("l.connection_id", "=", uses.connectionId);
  return uses.purpose === undefined
    ? linked
    : linked.where("l.purpose", "=", uses.purpose);
}
