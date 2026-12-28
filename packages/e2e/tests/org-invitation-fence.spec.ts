/**
 * E2E: pending invitations (invitees' emails) on the raw Better Auth
 * organization routes need the same capability the MCP surface does — not
 * just membership. `get-full-organization` stays readable by every member
 * (the app shell loads it), without the invitations.
 */

import type { Client } from "pg";
import { connectDevDb } from "../fixtures/db";
import { signUpViaApi } from "../fixtures/auth-api";
import { expect, newApiContext, test } from "../fixtures/test";

type ApiContext = Awaited<ReturnType<typeof newApiContext>>;

async function invite(
  ownerCtx: ApiContext,
  orgId: string,
  email: string,
): Promise<string> {
  const res = await ownerCtx.post("/api/auth/organization/invite-member", {
    data: { organizationId: orgId, email, role: "user" },
  });
  expect(res.ok(), `invite failed: ${await res.text()}`).toBe(true);
  const json = (await res.json()) as {
    id?: string;
    invitation?: { id?: string };
  };
  const id = json.id ?? json.invitation?.id;
  if (!id) throw new Error("invite returned no id");
  return id;
}

async function joinAs(
  playwright: Parameters<typeof newApiContext>[0],
  db: Client,
  ownerCtx: ApiContext,
  orgId: string,
  roles: string[],
): Promise<ApiContext> {
  const ctx = await newApiContext(playwright);
  const user = await signUpViaApi(ctx);
  const invitationId = await invite(ownerCtx, orgId, user.email);
  const accept = await ctx.post("/api/auth/organization/accept-invitation", {
    data: { invitationId },
  });
  expect(accept.ok()).toBe(true);
  if (roles.length > 0) {
    const row = await db.query<{ id: string }>(
      `SELECT id FROM "member" WHERE "userId" = $1 AND "organizationId" = $2`,
      [user.userId, orgId],
    );
    const assign = await ownerCtx.post(
      "/api/auth/organization/update-member-role",
      {
        data: { organizationId: orgId, memberId: row.rows[0]?.id, role: roles },
      },
    );
    expect(assign.ok(), await assign.text()).toBe(true);
  }
  return ctx;
}

test.describe("org invitation fence on raw Better Auth routes", () => {
  let db: Client;

  test.beforeAll(async () => {
    db = await connectDevDb();
  });

  test.afterAll(async () => {
    await db?.end();
  });

  test("only members who may manage members read pending invitations", async ({
    playwright,
  }) => {
    const ownerCtx = await newApiContext(playwright);
    const owner = await signUpViaApi(ownerCtx);
    const orgRow = await db.query<{ id: string }>(
      `SELECT id FROM "organization" WHERE slug = $1`,
      [owner.orgSlug],
    );
    const orgId = orgRow.rows[0]?.id;
    if (!orgId) throw new Error("org not found after signup");

    const roleSlug = `members-mgr-${Date.now()}-${Math.floor(Math.random() * 1e6)}`;
    const createRole = await ownerCtx.post(
      "/api/auth/organization/create-role",
      {
        data: {
          organizationId: orgId,
          role: roleSlug,
          permission: { self: ["ORGANIZATION_MEMBER_LIST"] },
        },
      },
    );
    expect(createRole.ok(), await createRole.text()).toBe(true);

    const plainCtx = await joinAs(playwright, db, ownerCtx, orgId, []);
    const managerCtx = await joinAs(playwright, db, ownerCtx, orgId, [
      roleSlug,
    ]);

    const pendingEmail = `pending-${Date.now()}-${Math.floor(Math.random() * 1e6)}@playwright.local`;
    await invite(ownerCtx, orgId, pendingEmail);

    const listInvitations = (ctx: ApiContext) =>
      ctx.get(
        `/api/auth/organization/list-invitations?organizationId=${orgId}`,
      );
    const fullOrg = async (ctx: ApiContext) => {
      const res = await ctx.get(
        `/api/auth/organization/get-full-organization?organizationSlug=${owner.orgSlug}`,
      );
      expect(res.status()).toBe(200);
      return (await res.json()) as {
        id: string;
        slug: string;
        invitations: { email: string }[];
        members: unknown[];
      };
    };

    // Plain member: no invitations, but the shell's org read still works.
    expect((await listInvitations(plainCtx)).status()).toBe(403);
    const plainOrg = await fullOrg(plainCtx);
    expect(plainOrg.id).toBe(orgId);
    expect(plainOrg.slug).toBe(owner.orgSlug);
    expect(plainOrg.invitations).toEqual([]);
    expect(plainOrg.members.length).toBeGreaterThanOrEqual(3);
    const plainMembers = await plainCtx.get(
      `/api/auth/organization/list-members?organizationId=${orgId}`,
    );
    expect(plainMembers.status()).toBe(200);

    // Owner (admin bypass) and a custom role granted members:manage's tool.
    for (const ctx of [ownerCtx, managerCtx]) {
      const res = await listInvitations(ctx);
      expect(res.status()).toBe(200);
      const emails = ((await res.json()) as { email: string }[]).map(
        (i) => i.email,
      );
      expect(emails).toContain(pendingEmail);
      const org = await fullOrg(ctx);
      expect(org.invitations.map((i) => i.email)).toContain(pendingEmail);
    }
  });
});
