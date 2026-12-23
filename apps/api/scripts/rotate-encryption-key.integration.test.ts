import { afterAll, beforeEach, describe, expect, it } from "bun:test";
import { sql } from "kysely";
import type { StudioDatabase } from "../src/database";
import {
  closeTestPgDatabase,
  connectTestPgDatabase,
  resetTestPgDatabase,
  seedCommonTestPgFixtures,
} from "../src/database/test-db-pg";
import { CredentialVault } from "../src/encryption/credential-vault";
import { TARGETS } from "./rotate-encryption-key";

const OLD_KEY = "old-key-example";
const NEW_KEY = "new-key-example";

describe("rotate-encryption-key", () => {
  let database: StudioDatabase;

  beforeEach(async () => {
    database ??= await connectTestPgDatabase();
    await resetTestPgDatabase(database);
    await seedCommonTestPgFixtures(database);
  });

  afterAll(async () => {
    await closeTestPgDatabase(database);
  });

  it("covers every encrypted column and names none that is gone", async () => {
    const { rows } = await sql<{ name: string }>`
      SELECT concat_ws('.', nullif(table_schema, 'public'), table_name, column_name) AS name
      FROM information_schema.columns
      WHERE table_schema IN ('public', 'channels')
    `.execute(database.db);
    const columns = rows.map((row) => row.name);
    const rotated = TARGETS.flatMap((t) =>
      [t.pk, ...t.columns].map((column) => `${t.table}.${column}`),
    );
    expect(rotated.filter((name) => !columns.includes(name))).toEqual([]);
    const left = columns.filter(
      (name) => /\.encrypted_|_enc$/.test(name) && !rotated.includes(name),
    );
    // Nothing reads this one any more.
    expect(left).toEqual(["subsidized_gateway_keys.encrypted_key"]);
  });

  it("rewrites each value with the new key, once, and leaves plain JSON alone", async () => {
    const before = new CredentialVault(OLD_KEY);
    const after = new CredentialVault(NEW_KEY);
    const plain = JSON.stringify({ clientId: "client-example" });
    const connection = (id: string, oauthConfig: string) => sql`
      INSERT INTO connections (id, organization_id, created_by, title, connection_type, connection_url, oauth_config)
      VALUES (${id}, 'org_1', 'user_1', ${id}, 'HTTP', 'https://mcp.example.com', ${oauthConfig})
    `;
    await connection("conn_old", await before.encrypt(plain)).execute(
      database.db,
    );
    await connection("conn_plain", plain).execute(database.db);
    await sql`
      INSERT INTO channels.connections (id, organization_id, source, external_id, token_hash, virtual_key)
      VALUES ('chan_key', 'org_1', 'example', 'account-1', 'hash', ${await before.encrypt("share-key")})
    `.execute(database.db);

    const stored = async () => {
      const { rows } = await sql<{ id: string; value: string }>`
        SELECT id, oauth_config AS value FROM connections
        UNION ALL
        SELECT id, virtual_key FROM channels.connections
      `.execute(database.db);
      return Object.fromEntries(rows.map((row) => [row.id, row.value]));
    };
    const rotate = async () => {
      const run = Bun.spawn(
        [
          process.execPath,
          `${import.meta.dir}/rotate-encryption-key.ts`,
          "--apply",
        ],
        {
          env: {
            ...process.env,
            OLD_ENCRYPTION_KEY: OLD_KEY,
            NEW_ENCRYPTION_KEY: NEW_KEY,
          },
          stdout: "ignore",
          stderr: "pipe",
        },
      );
      const errors = await new Response(run.stderr).text();
      if ((await run.exited) !== 0) throw new Error(errors);
    };

    await rotate();
    const rows = await stored();
    expect(await after.decrypt(rows.conn_old ?? "")).toBe(plain);
    expect(await after.decrypt(rows.chan_key ?? "")).toBe("share-key");
    expect(rows.conn_plain).toBe(plain);

    // Run again after a stop: what is done stays as it is.
    await rotate();
    expect(await stored()).toEqual(rows);
  });
});
