import { afterAll, beforeAll, describe, expect, it } from "bun:test";
import type { StudioDatabase } from "../database";
import {
  closeTestPgDatabase,
  connectTestPgDatabase,
  resetTestPgDatabase,
} from "../database/test-db-pg";
import { auth } from "./index";

/**
 * Better Auth's role endpoints under Studio's own auth config, against real
 * Postgres: `bot` is a static role there, so no org can make a custom one.
 */

type RoleApi = {
  createOrgRole(input: {
    headers: Headers;
    body: { organizationId: string; role: string; permission: object };
  }): Promise<unknown>;
  updateOrgRole(input: {
    headers: Headers;
    body: { organizationId: string; roleName: string; data: object };
  }): Promise<unknown>;
};

describe("custom role names", () => {
  const api = auth.api as unknown as RoleApi;
  let headers: Headers;
  let organizationId: string;

  let database: StudioDatabase;

  beforeAll(async () => {
    // No Dex user, so org creation adds no bot-extras of its own.
    database = await connectTestPgDatabase();
    await resetTestPgDatabase(database);
    const signedUp = await auth.api.signUpEmail({
      body: {
        email: `owner-${crypto.randomUUID()}@example.com`,
        password: "password-123456",
        name: "Owner",
      },
      returnHeaders: true,
    });
    const cookie = signedUp.headers.get("set-cookie")?.split(";")[0] ?? "";
    headers = new Headers({ cookie });
    const org = await auth.api.createOrganization({
      headers,
      body: {
        name: "Example",
        slug: `example-${crypto.randomUUID().slice(0, 8)}`,
      },
    });
    if (!org) throw new Error("expected an organization");
    organizationId = org.id;
  });

  afterAll(async () => {
    await closeTestPgDatabase(database);
  });

  it("refuses a custom role named bot, in any case", async () => {
    for (const role of ["bot", "Bot"]) {
      await expect(
        api.createOrgRole({
          headers,
          body: { organizationId, role, permission: {} },
        }),
      ).rejects.toThrow("already taken");
    }
  });

  it("creates bot-extras like any custom role, but never renames it to bot", async () => {
    await api.createOrgRole({
      headers,
      body: { organizationId, role: "bot-extras", permission: {} },
    });
    await expect(
      api.updateOrgRole({
        headers,
        body: {
          organizationId,
          roleName: "bot-extras",
          data: { roleName: "bot" },
        },
      }),
    ).rejects.toThrow("already taken");
  });
});
