/**
 * KV Storage
 *
 * Org-scoped key-value store backed by PostgreSQL.
 * Used by external MCPs for lightweight persistence (e.g., trigger state).
 */

import { type Kysely, sql } from "kysely";
import type { Database } from "./types";

export interface KVStorage {
  get(
    organizationId: string,
    key: string,
  ): Promise<Record<string, unknown> | null>;
  set(
    organizationId: string,
    key: string,
    value: Record<string, unknown>,
  ): Promise<void>;
  /**
   * Adds `item` to the end of the array at `value[field]`, creating either. One
   * statement, so concurrent appends all stay; a `get` then `set` loses some.
   */
  append(
    organizationId: string,
    key: string,
    field: string,
    item: Record<string, unknown>,
  ): Promise<void>;
  delete(organizationId: string, key: string): Promise<void>;
}

export class KyselyKVStorage implements KVStorage {
  constructor(private db: Kysely<Database>) {}

  async get(
    organizationId: string,
    key: string,
  ): Promise<Record<string, unknown> | null> {
    const row = await this.db
      .selectFrom("kv")
      .select("value")
      .where("organization_id", "=", organizationId)
      .where("key", "=", key)
      .executeTakeFirst();

    if (!row) return null;
    return row.value as Record<string, unknown>;
  }

  async set(
    organizationId: string,
    key: string,
    value: Record<string, unknown>,
  ): Promise<void> {
    await this.db
      .insertInto("kv")
      .values({
        organization_id: organizationId,
        key,
        value: JSON.stringify(value),
        updated_at: new Date().toISOString(),
      })
      .onConflict((oc) =>
        oc.columns(["organization_id", "key"]).doUpdateSet({
          value: JSON.stringify(value),
          updated_at: new Date().toISOString(),
        }),
      )
      .execute();
  }

  async append(
    organizationId: string,
    key: string,
    field: string,
    item: Record<string, unknown>,
  ): Promise<void> {
    const items = JSON.stringify([item]);
    await sql`
      INSERT INTO kv (organization_id, key, value, updated_at)
      VALUES (
        ${organizationId}, ${key},
        jsonb_build_object(${field}::text, ${items}::jsonb), now()
      )
      ON CONFLICT (organization_id, key) DO UPDATE SET
        value = jsonb_set(
          kv.value,
          ARRAY[${field}::text],
          coalesce(kv.value -> ${field}::text, '[]'::jsonb) || ${items}::jsonb
        ),
        updated_at = now()
    `.execute(this.db);
  }

  async delete(organizationId: string, key: string): Promise<void> {
    await this.db
      .deleteFrom("kv")
      .where("organization_id", "=", organizationId)
      .where("key", "=", key)
      .execute();
  }
}
