/**
 * Migration 326 gives the two policy tools to custom roles holding every
 * `channels:manage` tool, once, and leaves any other role as it is. Run
 * again over the migrated schema, it changes nothing.
 */
import { afterAll, beforeEach, describe, expect, it } from "bun:test";
import { type Kysely, sql } from "kysely";
import type { StudioDatabase } from "../src/database";
import {
  closeTestPgDatabase,
  connectTestPgDatabase,
  resetTestPgDatabase,
  seedCommonTestPgFixtures,
} from "../src/database/test-db-pg";
import { up as up326 } from "./326-channel-connection-policy";

const ORG = "org_1";
const MANAGE = [
  "CHANNELS_CONNECTION_CREATE",
  "CHANNELS_CONNECTION_ADD",
  "CHANNELS_CONNECTION_ROTATE_TOKEN",
  "CHANNELS_CONNECTION_DELETE",
  "CHANNELS_ACTION_CALL",
  "CHANNELS_LABEL_CREATE",
  "CHANNELS_LABEL_DELETE",
  "CHANNELS_CONVERSATION_DISPATCHER_SET",
];
const GET = "CHANNELS_CONNECTION_POLICY_GET";
const SET = "CHANNELS_CONNECTION_POLICY_SET";

describe("migration 326 — the policy tools in custom roles", () => {
  let database: StudioDatabase;

  beforeEach(async () => {
    database ??= await connectTestPgDatabase();
    await resetTestPgDatabase(database);
    await seedCommonTestPgFixtures(database);
  });

  afterAll(async () => {
    await closeTestPgDatabase(database);
  });

  const migrate = () => up326(database.db as unknown as Kysely<unknown>);

  const role = async (id: string, permission: unknown) => {
    await sql`
      INSERT INTO "organizationRole" (id, "organizationId", role, permission, "createdAt")
      VALUES (${id}, ${ORG}, ${id},
        ${typeof permission === "string" ? permission : JSON.stringify(permission)}, now())
    `.execute(database.db);
  };
  const selfOf = async (id: string) => {
    const { rows } = await sql<{ permission: string }>`
      SELECT permission FROM "organizationRole" WHERE id = ${id}
    `.execute(database.db);
    return (JSON.parse(rows[0]?.permission ?? "{}") as { self?: unknown }).self;
  };

  it("adds them to a role holding every channels:manage tool, once", async () => {
    await role("role-manage", { self: MANAGE, other: ["x"] });
    await role("role-half", { self: [...MANAGE, GET] });
    await role("role-some", { self: MANAGE.slice(1) });
    await role("role-all", { self: ["*", ...MANAGE] });
    await role("role-bad", "not json CHANNELS_CONVERSATION_DISPATCHER_SET");

    await migrate();
    await migrate();

    expect(await selfOf("role-manage")).toEqual([...MANAGE, GET, SET]);
    expect(await selfOf("role-half")).toEqual([...MANAGE, GET, SET]);
    expect(await selfOf("role-some")).toEqual(MANAGE.slice(1));
    expect(await selfOf("role-all")).toEqual(["*", ...MANAGE]);
    const { rows } = await sql<{ permission: string }>`
      SELECT permission FROM "organizationRole" WHERE id = 'role-bad'
    `.execute(database.db);
    expect(rows[0]?.permission).toBe(
      "not json CHANNELS_CONVERSATION_DISPATCHER_SET",
    );
  });
});
