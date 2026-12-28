import { afterAll, beforeAll, describe, expect, it } from "bun:test";
import type { StudioDatabase } from "../database";
import {
  closeTestPgDatabase,
  connectTestPgDatabase,
  resetTestPgDatabase,
} from "../database/test-db-pg";
import { auth } from "./index";

/**
 * Better Auth's role routes under Studio's own auth config, against real
 * Postgres: an admin can't reach owner through a role entry that holds a
 * comma or padding, and a new role name can't hold one either.
 */

/** Typed loosely: the test sends role entries the typed API wouldn't allow. */
type RoleApi = {
  updateMemberRole(input: {
    headers: Headers;
    body: { organizationId: string; memberId: string; role: string[] };
  }): Promise<unknown>;
  createInvitation(input: {
    headers: Headers;
    body: { organizationId: string; email: string; role: string | string[] };
  }): Promise<unknown>;
  createOrgRole(input: {
    headers: Headers;
    body: { organizationId: string; role: string; permission: object };
  }): Promise<unknown>;
  updateOrgRole(input: {
    headers: Headers;
    body: { organizationId: string; roleName: string; data: object };
  }): Promise<unknown>;
};

describe("role entries on Better Auth's role routes", () => {
  const api = auth.api as unknown as RoleApi;
  let database: StudioDatabase;
  let ownerHeaders: Headers;
  let adminHeaders: Headers;
  let organizationId: string;
  let adminMemberId: string;

  const signUp = async (name: string) => {
    const signedUp = await auth.api.signUpEmail({
      body: {
        email: `${name}-${crypto.randomUUID()}@example.com`,
        password: "password-123456",
        name,
      },
      returnHeaders: true,
    });
    return {
      userId: signedUp.response.user.id,
      headers: new Headers({
        cookie: signedUp.headers.get("set-cookie")?.split(";")[0] ?? "",
      }),
    };
  };

  const adminRole = async () =>
    (
      await database.db
        .selectFrom("member")
        .select("role")
        .where("id", "=", adminMemberId)
        .executeTakeFirstOrThrow()
    ).role;

  beforeAll(async () => {
    database = await connectTestPgDatabase();
    await resetTestPgDatabase(database);
    const owner = await signUp("owner");
    ownerHeaders = owner.headers;
    const org = await auth.api.createOrganization({
      headers: ownerHeaders,
      body: {
        name: "Example",
        slug: `example-${crypto.randomUUID().slice(0, 8)}`,
      },
    });
    if (!org) throw new Error("expected an organization");
    organizationId = org.id;

    const admin = await signUp("admin");
    adminHeaders = admin.headers;
    const member = await auth.api.addMember({
      body: { organizationId, userId: admin.userId, role: "admin" },
    });
    if (!member) throw new Error("expected a member");
    adminMemberId = member.id;
  });

  afterAll(async () => {
    await closeTestPgDatabase(database);
  });

  it("refuses an admin's comma-joined or padded owner entry", async () => {
    for (const role of [
      ["user,owner"],
      ["admin,owner"],
      ["support, owner"],
      [" owner"],
      [""],
    ]) {
      await expect(
        api.updateMemberRole({
          headers: adminHeaders,
          body: { organizationId, memberId: adminMemberId, role },
        }),
      ).rejects.toThrow("single role name");
    }
    expect(await adminRole()).toBe("admin");
  });

  it("still sets several single roles", async () => {
    await api.updateMemberRole({
      headers: ownerHeaders,
      body: {
        organizationId,
        memberId: adminMemberId,
        role: ["admin", "user"],
      },
    });
    expect(await adminRole()).toBe("admin,user");
  });

  it("refuses an admin's comma-joined or padded invitation role", async () => {
    for (const role of ["support, owner", "user,owner", ["user,owner"]]) {
      await expect(
        api.createInvitation({
          headers: adminHeaders,
          body: {
            organizationId,
            email: `invitee-${crypto.randomUUID()}@example.com`,
            role,
          },
        }),
      ).rejects.toThrow("single role name");
    }
  });

  it("refuses a new or renamed role whose name isn't a role name", async () => {
    for (const role of ["support,owner", "support, owner", " owner"]) {
      await expect(
        api.createOrgRole({
          headers: ownerHeaders,
          body: { organizationId, role, permission: {} },
        }),
      ).rejects.toThrow("Role names use");
    }
    await api.createOrgRole({
      headers: ownerHeaders,
      body: { organizationId, role: "support", permission: {} },
    });
    await expect(
      api.updateOrgRole({
        headers: ownerHeaders,
        body: {
          organizationId,
          roleName: "support",
          data: { roleName: "support,owner" },
        },
      }),
    ).rejects.toThrow("Role names use");
  });
});
