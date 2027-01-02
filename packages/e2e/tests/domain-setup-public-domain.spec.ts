/**
 * /domain-lookup tells onboarding whether the email domain is a company
 * domain, and /domain-setup refuses only the domain claim for a public
 * domain, so those users can still create an org. Disposable domains cannot
 * sign up at all.
 */

import type { Client } from "pg";
import { connectDevDb } from "../fixtures/db";
import { signUpViaApi } from "../fixtures/auth-api";
import { expect, newApiContext, test } from "../fixtures/test";

const RUN_ID = `${Date.now()}-${Math.floor(Math.random() * 100000)}`;

test.describe("domain setup for public and disposable email domains", () => {
  let db: Client;

  test.beforeAll(async () => {
    db = await connectDevDb();
  });

  test.afterAll(async () => {
    await db?.end();
  });

  async function verifyEmail(userId: string) {
    await db.query(`UPDATE "user" SET "emailVerified" = true WHERE id = $1`, [
      userId,
    ]);
  }

  test("sign-up refuses a disposable email domain", async ({ playwright }) => {
    const ctx = await newApiContext(playwright);
    const res = await ctx.post("/api/auth/sign-up/email", {
      data: {
        email: `pub-${RUN_ID}@yopmail.com`,
        password: `Pw-${RUN_ID}-e2e!`,
        name: "Disposable",
      },
    });
    expect(res.status()).toBe(400);
    expect(await res.text()).toContain("Disposable email addresses");
    await ctx.dispose();
  });

  test("a public-domain user creates an org without a domain claim", async ({
    playwright,
  }) => {
    const ctx = await newApiContext(playwright);
    const user = await signUpViaApi(ctx, {
      email: `pub-${RUN_ID}@gmail.com`,
    });
    await verifyEmail(user.userId);

    const lookup = await ctx.get("/api/auth/custom/domain-lookup");
    expect(lookup.status()).toBe(200);
    expect(await lookup.json()).toMatchObject({
      found: false,
      corporate: false,
    });

    const name = `Pub ${RUN_ID}`;
    const claimed = await ctx.post("/api/auth/custom/domain-setup", {
      data: { name },
    });
    expect(claimed.status()).toBe(403);

    const res = await ctx.post("/api/auth/custom/domain-setup", {
      data: { name, claimDomain: false },
    });
    expect(res.status()).toBe(200);
    const body = (await res.json()) as { success: boolean; slug?: string };
    expect(body.success).toBe(true);
    expect(body.slug).toBeTruthy();

    const claims = await db.query(
      `SELECT d.id FROM organization_domains d
       JOIN organization o ON o.id = d.organization_id
       WHERE o.slug = $1`,
      [body.slug],
    );
    expect(claims.rows).toHaveLength(0);

    await ctx.dispose();
  });

  test("domain lookup flags a company domain as corporate", async ({
    playwright,
  }) => {
    const ctx = await newApiContext(playwright);
    const user = await signUpViaApi(ctx, {
      email: `corp-${RUN_ID}@acme-e2e-setup-${RUN_ID}.test`,
    });
    await verifyEmail(user.userId);

    const lookup = await ctx.get("/api/auth/custom/domain-lookup");
    expect(lookup.status()).toBe(200);
    expect(await lookup.json()).toMatchObject({ corporate: true });

    await ctx.dispose();
  });
});
