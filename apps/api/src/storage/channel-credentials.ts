/**
 * A native channel connection's own credential (`channels.connection_credentials`):
 * named secrets such as a webhook signing secret, a bot token or an
 * installer's OAuth token, kept as one JSON object the credential vault
 * encrypts. Its provider reads the names it needs. Written by Studio code
 * only (a provider's setup action, such as deco.chat's `save_bot`); no tool
 * or route shows it.
 */
import type { Kysely } from "kysely";
import { sql } from "kysely";
import { z } from "zod";
import type { CredentialVault } from "@/encryption/credential-vault";
import type { Database } from "./types";

export type NativeCredential = Readonly<Record<string, string>>;

/** The shortest `webhook_secret` a connection may sign deliveries with. */
const MIN_WEBHOOK_SECRET_LENGTH = 32;

const NativeCredentialSchema = z
  .record(
    z.string().regex(/^[a-z][a-z0-9_]{0,63}$/),
    z.string().min(1).max(8192),
  )
  .refine(
    (credential) =>
      credential.webhook_secret === undefined ||
      credential.webhook_secret.length >= MIN_WEBHOOK_SECRET_LENGTH,
    {
      message: `webhook_secret must be at least ${MIN_WEBHOOK_SECRET_LENGTH} characters`,
    },
  );

/** The credential as the vault encrypts it; throws on one of the wrong shape. */
export async function sealCredential(
  vault: CredentialVault,
  credential: NativeCredential,
): Promise<string> {
  const parsed = NativeCredentialSchema.parse(credential);
  return vault.encrypt(JSON.stringify(parsed));
}

/**
 * The credential back from what `sealCredential` wrote. Throws when it
 * doesn't decrypt or isn't a credential: never read as none.
 */
export async function openCredential(
  vault: CredentialVault,
  sealed: string,
): Promise<NativeCredential> {
  let value: unknown;
  try {
    value = JSON.parse(await vault.decrypt(sealed));
  } catch {
    throw new Error("The channel's credential could not be decrypted.");
  }
  const parsed = NativeCredentialSchema.safeParse(value);
  if (!parsed.success) {
    throw new Error("The channel's stored credential is malformed.");
  }
  return parsed.data;
}

export class ChannelCredentialStorage {
  constructor(
    private readonly db: Kysely<Database>,
    private readonly vault: CredentialVault,
  ) {}

  /** The connection's credential; null when it has none. */
  async get(
    organizationId: string,
    connectionId: string,
  ): Promise<NativeCredential | null> {
    const row = await this.db
      .selectFrom("channels.connection_credentials")
      .select("encrypted_value")
      .where("organization_id", "=", organizationId)
      .where("connection_id", "=", connectionId)
      .executeTakeFirst();
    return row ? openCredential(this.vault, row.encrypted_value) : null;
  }

  /**
   * Saves the connection's credential, replacing the one it had (a
   * rotation). False when the organization has no such connection.
   */
  async set(
    organizationId: string,
    connectionId: string,
    credential: NativeCredential,
  ): Promise<boolean> {
    const sealed = await sealCredential(this.vault, credential);
    const result = await this.db
      .insertInto("channels.connection_credentials")
      .columns(["connection_id", "organization_id", "encrypted_value"])
      .expression((eb) =>
        eb
          .selectFrom("channels.connections")
          .select((s) => [
            "id",
            "organization_id",
            s.val(sealed).as("encrypted_value"),
          ])
          .where("id", "=", connectionId)
          .where("organization_id", "=", organizationId),
      )
      .onConflict((oc) =>
        oc.column("connection_id").doUpdateSet({
          encrypted_value: (eb) => eb.ref("excluded.encrypted_value"),
          updated_at: sql`now()`,
        }),
      )
      .executeTakeFirst();
    return Number(result.numInsertedOrUpdatedRows ?? 0) > 0;
  }

  /** Forgets the connection's credential; false when it had none. */
  async delete(organizationId: string, connectionId: string): Promise<boolean> {
    const result = await this.db
      .deleteFrom("channels.connection_credentials")
      .where("organization_id", "=", organizationId)
      .where("connection_id", "=", connectionId)
      .executeTakeFirst();
    return Number(result.numDeletedRows) > 0;
  }
}
