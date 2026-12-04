/**
 * Request-to-join onboarding flow.
 *
 * An email domain never makes anyone a member. A corporate user who lands
 * on /onboarding sees every org that claims their domain, asks to join one,
 * and stays out until an admin approves. They can also create their own org.
 *
 * The domain claims can't be set up purely via UI — claiming a domain
 * requires `emailVerified: true`, which needs an OTP/magic-link flow we
 * can't easily drive headlessly. So this spec connects to the API's
 * configured Postgres (see e2e/fixtures/db.ts) and seeds the claiming orgs
 * directly. The user under test still signs up through the real UI, and the
 * picker + request action are exercised through the real DOM.
 */

import type { Page } from "@playwright/test";
import { type Client } from "pg";
import { connectDevDb } from "../fixtures/db";
import { signUp } from "../fixtures/auth";
import { OnboardingPage } from "../pages/onboarding";
import { expect, test } from "../fixtures/test";

/** Unique per-spec-run names. The Playwright config runs fully parallel, so
 *  the suffix keeps this domain-keyed state from colliding across parallel
 *  workers/files and re-runs. Email domain is the one global namespace the
 *  suite shares; every other assertion is tenant-scoped. */
const RUN_ID = `${Date.now()}-${Math.floor(Math.random() * 100000)}`;
const MULTI_DOMAIN = `acme-e2e-multi-${RUN_ID}.test`;
const SINGLE_DOMAIN = `acme-e2e-single-${RUN_ID}.test`;
const ORG_A = {
  id: `e2e_org_a_${RUN_ID}`,
  name: "Acme E2E A",
  slug: `e2e-acme-a-${RUN_ID}`,
  domain: MULTI_DOMAIN,
};
const ORG_B = {
  id: `e2e_org_b_${RUN_ID}`,
  name: "Acme E2E B",
  slug: `e2e-acme-b-${RUN_ID}`,
  domain: MULTI_DOMAIN,
};
const ORG_SINGLE = {
  id: `e2e_org_single_${RUN_ID}`,
  name: "Acme E2E Single",
  slug: `e2e-acme-single-${RUN_ID}`,
  domain: SINGLE_DOMAIN,
};
const ORGS = [ORG_A, ORG_B, ORG_SINGLE];
const ORG_IDS = ORGS.map((org) => org.id);

test.describe("Onboarding: request to join a domain org", () => {
  let db: Client;

  test.beforeAll(async () => {
    db = await connectDevDb();
    const now = new Date().toISOString();

    // No member rows: the test user is intentionally not a member of any.
    for (const org of ORGS) {
      await db.query(
        `INSERT INTO "organization" (id, name, slug, "createdAt")
         VALUES ($1, $2, $3, $4)
         ON CONFLICT (id) DO NOTHING`,
        [org.id, org.name, org.slug, now],
      );
      await db.query(
        `INSERT INTO organization_domains
           (id, organization_id, domain, join_mode, verification_status,
            verification_method, verified_at, created_at, updated_at)
         VALUES
           (gen_random_uuid()::text, $1, $2, 'request', 'verified', 'email', $3, $3, $3)
         ON CONFLICT (organization_id, domain) DO UPDATE
           SET join_mode = EXCLUDED.join_mode,
               verification_status = EXCLUDED.verification_status,
               updated_at = EXCLUDED.updated_at`,
        [org.id, org.domain, now],
      );
    }
  });

  test.afterAll(async () => {
    if (!db) return;
    // These rows cascade with the organization, but be explicit so a partial
    // failure mid-seed doesn't leave orphans.
    await db.query(
      `DELETE FROM organization_join_requests
       WHERE organization_id = ANY($1::text[])`,
      [ORG_IDS],
    );
    await db.query(
      `DELETE FROM organization_domains
       WHERE organization_id = ANY($1::text[])`,
      [ORG_IDS],
    );
    await db.query(
      `DELETE FROM "member" WHERE "organizationId" = ANY($1::text[])`,
      [ORG_IDS],
    );
    await db.query(`DELETE FROM "organization" WHERE id = ANY($1::text[])`, [
      ORG_IDS,
    ]);
    await db.end();
  });

  /**
   * Sign up a fresh user via the real UI with an email on `domain`, then
   * SQL-tweak them into the state /onboarding requires:
   *   - emailVerified=true (so /domain-lookup will resolve their domain)
   *   - no org memberships (so the home route redirects to /onboarding
   *     instead of into their auto-created org)
   */
  async function signUpCorporateUser(
    page: Page,
    domain: string,
  ): Promise<string> {
    const suffix = Date.now() + Math.floor(Math.random() * 100000);
    const email = `corp-${suffix}@${domain}`;
    await signUp(page, { email });

    // signUp waits for redirect off /login; under the email/password
    // path the user has emailVerified=false and the signup hook
    // auto-creates an org. Both need undoing for /onboarding to work.
    const userRow = await db.query<{ id: string }>(
      `SELECT id FROM "user" WHERE email = $1`,
      [email],
    );
    const userId = userRow.rows[0]?.id;
    if (!userId) {
      throw new Error(`Test user ${email} not found in DB after signup`);
    }

    await db.query(`UPDATE "user" SET "emailVerified" = true WHERE id = $1`, [
      userId,
    ]);

    // Strip the user's memberships so /home → /onboarding. We don't
    // delete the auto-created org itself — `authClient.organization.list()`
    // only returns orgs the caller is a member of, and the org has
    // RESTRICT-FK children (seeded connections, etc.) that would block
    // a naive DELETE. The orphaned org is acceptable scratch state.
    await db.query(`DELETE FROM "member" WHERE "userId" = $1`, [userId]);

    return userId;
  }

  async function pendingRequestCount(
    userId: string,
    orgId: string,
  ): Promise<string> {
    const result = await db.query<{ count: string }>(
      `SELECT COUNT(*)::text AS count FROM organization_join_requests
       WHERE user_id = $1 AND organization_id = $2 AND status = 'pending'`,
      [userId, orgId],
    );
    return result.rows[0]!.count;
  }

  async function membershipCount(userId: string): Promise<string> {
    const result = await db.query<{ count: string }>(
      `SELECT COUNT(*)::text AS count FROM "member"
       WHERE "userId" = $1 AND "organizationId" = ANY($2::text[])`,
      [userId, ORG_IDS],
    );
    return result.rows[0]!.count;
  }

  test("a single matching org offers request-to-join and adds no member", async ({
    page,
  }) => {
    const userId = await signUpCorporateUser(page, SINGLE_DOMAIN);

    const onboarding = new OnboardingPage(page);
    await onboarding.goto();
    await onboarding.expectRequestPicker([ORG_SINGLE.name]);
    await onboarding.requestToJoinOrg(ORG_SINGLE.name);

    // Requesting does not let the user in.
    expect(new URL(page.url()).pathname).toBe("/onboarding");
    expect(await pendingRequestCount(userId, ORG_SINGLE.id)).toBe("1");
    expect(await membershipCount(userId)).toBe("0");
  });

  test("lists every matching org and requests only the one picked", async ({
    page,
  }) => {
    const userId = await signUpCorporateUser(page, MULTI_DOMAIN);

    const onboarding = new OnboardingPage(page);
    await onboarding.goto();
    await onboarding.expectRequestPicker([ORG_A.name, ORG_B.name]);
    await onboarding.requestToJoinOrg(ORG_A.name);

    expect(await pendingRequestCount(userId, ORG_A.id)).toBe("1");
    // Requesting one must not bleed into the other.
    expect(await pendingRequestCount(userId, ORG_B.id)).toBe("0");
    expect(await membershipCount(userId)).toBe("0");
  });
});
