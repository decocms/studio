/** Direct access to the same configured Postgres used by the API. */
import type { APIRequestContext } from "@playwright/test";
import { Client } from "pg";

export async function connectDevDb(): Promise<Client> {
  const connectionString = process.env.DATABASE_URL;
  if (!connectionString) {
    throw new Error(
      "Set DATABASE_URL to the Postgres used by the API before running E2E tests.",
    );
  }
  const client = new Client({ connectionString });
  await client.connect();
  return client;
}

/**
 * Makes `orgId` the active org of the session `request` holds, as creating or
 * joining an org does. A session that only signed up has none.
 */
export async function setActiveOrg(
  db: Client,
  request: APIRequestContext,
  orgId: string,
): Promise<void> {
  const res = await request.get("/api/auth/get-session");
  const body = (await res.json()) as { session?: { id?: string } } | null;
  const { rowCount } = await db.query(
    `UPDATE "session" SET "activeOrganizationId" = $1 WHERE id = $2`,
    [orgId, body?.session?.id],
  );
  if (rowCount !== 1) throw new Error("setActiveOrg: no session to update");
}
