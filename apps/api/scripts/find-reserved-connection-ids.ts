/**
 * List stored connections whose id is reserved for a connection Studio builds
 * in memory (`editor_<org>`, `decopilot_<org>`, `dev_<agent>`, `<org>_self`).
 * Such a row could pose as the built-in connection; since the app-token change
 * the storage refuses to create one, but rows made before stay until ops
 * delete them. Read only: it prints the rows and the DELETE to run after a
 * human reviewed them.
 *
 *   DATABASE_URL=... bun run --cwd apps/api scripts/find-reserved-connection-ids.ts
 */
import pg from "pg";

const RESERVED = `(id LIKE 'editor\\_%' OR id LIKE 'decopilot\\_%' OR id LIKE 'dev\\_%' OR id LIKE '%\\_self')`;

async function main() {
  const dbUrl = process.env.DATABASE_URL;
  if (!dbUrl) throw new Error("DATABASE_URL is required");
  const client = new pg.Client({ connectionString: dbUrl });
  await client.connect();
  try {
    await client.query("SET TRANSACTION READ ONLY").catch(() => {});
    const { rows } = await client.query<{
      id: string;
      organization_id: string;
      connection_type: string;
      connection_url: string | null;
      created_by: string;
      created_at: string;
    }>(
      `SELECT id, organization_id, connection_type, connection_url, created_by, created_at
         FROM connections WHERE ${RESERVED} ORDER BY created_at`,
    );
    if (rows.length === 0) {
      console.log("No stored connection has a reserved id.");
      return;
    }
    console.table(rows);
    const ids = rows.map((r) => `'${r.id.replace(/'/g, "''")}'`).join(", ");
    console.log(
      `\nReview the rows above, then (not run by this script):\n  DELETE FROM connections WHERE id IN (${ids});`,
    );
  } finally {
    await client.end();
  }
}

await main();
