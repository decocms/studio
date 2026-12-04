/**
 * Multi-org auto-join onboarding flow.
 *
 * Validates that when two organizations claim the same corporate email
 * domain with auto-join enabled, a new corporate user landing on
 * /onboarding sees a picker listing both orgs and can join the one they
 * choose. This is the user-visible payoff of migration
 * 091-organization-domains-allow-multi (which dropped the UNIQUE
 * constraint on `organization_domains.domain`).
 *
 * The picker UI / domain-lookup flow can't be set up purely via UI —
 * claiming a domain in an org requires `emailVerified: true`, which
 * needs an OTP/magic-link verification flow we can't easily drive
 * headlessly. So this spec connects to the API's configured
 * Postgres (see e2e/fixtures/db.ts) and seeds the two pre-claiming orgs
 * directly. The user under test still signs up through the real UI,
 * and the picker + join action are exercised through the real DOM.
 */

import { type Client } from "pg";
import { connectDevDb } from "../fixtures/db";
import { signUp } from "../fixtures/auth";
import { OnboardingPage } from "../pages/onboarding";
import { expect, test } from "../fixtures/test";

/** Unique per-spec-run domain. The Playwright config runs fully parallel
 *  (workers: CI ? 4 : undefined — NOT pinned to 1), so the `Date.now()` suffix
 *  is what keeps this domain-keyed state from colliding across parallel
 *  workers/files and re-runs. Email domain is the one global namespace the
 *  suite shares; every other assertion is tenant-scoped. */
const TEST_DOMAIN = `acme-e2e-${Date.now()}.test`;
const ORG_A_SLUG = `e2e-acme-a-${Date.now()}`;
const ORG_B_SLUG = `e2e-acme-b-${Date.now()}`;
const ORG_A_ID = `e2e_org_a_${Date.now()}`;
const ORG_B_ID = `e2e_org_b_${Date.now()}`;

test.describe("Onboarding: multi-org auto-join picker", () => {
  let db: Client;

  test.beforeAll(async () => {
    db = await connectDevDb();

    const now = new Date().toISOString();

    // Two orgs that both claim TEST_DOMAIN with auto-join enabled. No
    // member rows — these are "siblings" in the picker, and the test
    // user is intentionally not a member of either.
    await db.query(
      `INSERT INTO "organization" (id, name, slug, "createdAt")
       VALUES ($1, $2, $3, $4), ($5, $6, $7, $4)
       ON CONFLICT (id) DO NOTHING`,
      [
        ORG_A_ID,
        "Acme E2E A",
        ORG_A_SLUG,
        now,
        ORG_B_ID,
        "Acme E2E B",
        ORG_B_SLUG,
      ],
    );

    await db.query(
      `INSERT INTO organization_domains
         (id, organization_id, domain, join_mode, verification_status,
          verification_method, verified_at, created_at, updated_at)
       VALUES
         (gen_random_uuid()::text, $1, $3, 'auto', 'verified', 'email', $4, $4, $4),
         (gen_random_uuid()::text, $2, $3, 'auto', 'verified', 'email', $4, $4, $4)
       ON CONFLICT (organization_id, domain) DO UPDATE
         SET join_mode = EXCLUDED.join_mode,
             verification_status = EXCLUDED.verification_status,
             updated_at = EXCLUDED.updated_at`,
      [ORG_A_ID, ORG_B_ID, TEST_DOMAIN, now],
    );
  });

  test.afterAll(async () => {
    if (!db) return;
    // organization_domains rows cascade with the organization, but be
    // explicit so a partial failure mid-seed doesn't leave orphans.
    await db.query(`DELETE FROM organization_domains WHERE domain = $1`, [
      TEST_DOMAIN,
    ]);
    await db.query(`DELETE FROM "member" WHERE "organizationId" IN ($1, $2)`, [
      ORG_A_ID,
      ORG_B_ID,
    ]);
    await db.query(`DELETE FROM "organization" WHERE id IN ($1, $2)`, [
      ORG_A_ID,
      ORG_B_ID,
    ]);
    await db.end();
  });

  /**
   * Sign up a fresh user via the real UI with an email on TEST_DOMAIN,
   * then SQL-tweak them into the state /onboarding requires:
   *   - emailVerified=true (so /domain-lookup will resolve their domain)
   *   - no org memberships (so the home route redirects to /onboarding
   *     instead of into their auto-created org)
   *
   * Returns the user's id + email so the test can assert membership
   * end-state.
   */
  async function signUpCorporateUserOnTestDomain(
    page: import("@playwright/test").Page,
  ): Promise<{ userId: string; email: string }> {
    const suffix = Date.now() + Math.floor(Math.random() * 100000);
    const email = `corp-${suffix}@${TEST_DOMAIN}`;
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

    return { userId, email };
  }

  test("renders a picker with both orgs and joins the one the user picks", async ({
    page,
  }, testInfo) => {
    const { userId } = await signUpCorporateUserOnTestDomain(page);

    // After undoing the auto-created org, hitting "/" runs the home
    // route's beforeLoad → no active orgs → redirects to /onboarding.
    // Going there directly skips an intermediate hop.
    const onboarding = new OnboardingPage(page);
    await onboarding.goto();
    await onboarding.expectMultiOrgPicker(["Acme E2E A", "Acme E2E B"]);
    await onboarding.joinOrg("Acme E2E A");

    // Successful join → redirect to /<slug>.
    await page.waitForURL(new RegExp(`/${ORG_A_SLUG}(/|$)`), {
      timeout: 15_000,
    });

    // Membership is now persisted in the DB. Assert directly — the URL
    // alone could be fooled by a client-side redirect.
    const memberCheck = await db.query<{ count: string }>(
      `SELECT COUNT(*)::text AS count FROM "member"
       WHERE "userId" = $1 AND "organizationId" = $2`,
      [userId, ORG_A_ID],
    );
    expect(memberCheck.rows[0]!.count).toBe("1");

    // And the user is NOT in the other org — joining one must not
    // bleed into the other.
    const otherCheck = await db.query<{ count: string }>(
      `SELECT COUNT(*)::text AS count FROM "member"
       WHERE "userId" = $1 AND "organizationId" = $2`,
      [userId, ORG_B_ID],
    );
    expect(otherCheck.rows[0]!.count).toBe("0");

    await page.screenshot({
      path: testInfo.outputPath("auto-domain-join-multi-org.png"),
      fullPage: true,
    });
  });
});

/**
 * A creator-claimed domain defaults to "request" join mode, so the common
 * case for a second same-domain signup is one org that needs admin approval.
 */
test.describe("Onboarding: single request-mode org", () => {
  const REQUEST_DOMAIN = `acme-e2e-request-${Date.now()}.test`;
  const REQUEST_ORG_ID = `e2e_org_request_${Date.now()}`;
  const REQUEST_ORG_SLUG = `e2e-acme-request-${Date.now()}`;
  const REQUEST_ORG_NAME = "Acme E2E Request";
  let db: Client;

  test.beforeAll(async () => {
    db = await connectDevDb();
    const now = new Date().toISOString();
    await db.query(
      `INSERT INTO "organization" (id, name, slug, "createdAt")
       VALUES ($1, $2, $3, $4)
       ON CONFLICT (id) DO NOTHING`,
      [REQUEST_ORG_ID, REQUEST_ORG_NAME, REQUEST_ORG_SLUG, now],
    );
    await db.query(
      `INSERT INTO organization_domains
         (id, organization_id, domain, join_mode, verification_status,
          verification_method, verified_at, created_at, updated_at)
       VALUES
         (gen_random_uuid()::text, $1, $2, 'request', 'verified', 'email', $3, $3, $3)`,
      [REQUEST_ORG_ID, REQUEST_DOMAIN, now],
    );
  });

  test.afterAll(async () => {
    if (!db) return;
    await db.query(
      `DELETE FROM organization_join_requests WHERE organization_id = $1`,
      [REQUEST_ORG_ID],
    );
    await db.query(`DELETE FROM organization_domains WHERE domain = $1`, [
      REQUEST_DOMAIN,
    ]);
    await db.query(`DELETE FROM "member" WHERE "organizationId" = $1`, [
      REQUEST_ORG_ID,
    ]);
    await db.query(`DELETE FROM "organization" WHERE id = $1`, [
      REQUEST_ORG_ID,
    ]);
    await db.end();
  });

  test("offers request-to-join without adding the user as a member", async ({
    page,
  }) => {
    const email = `corp-${Date.now()}-${Math.floor(Math.random() * 100000)}@${REQUEST_DOMAIN}`;
    await signUp(page, { email });
    const userRow = await db.query<{ id: string }>(
      `SELECT id FROM "user" WHERE email = $1`,
      [email],
    );
    const userId = userRow.rows[0]?.id;
    if (!userId) {
      throw new Error("Test user not found in DB after signup");
    }
    // Same setup as the multi-org spec: verify the email and drop the org
    // the unverified signup created so the user lands on /onboarding.
    await db.query(`UPDATE "user" SET "emailVerified" = true WHERE id = $1`, [
      userId,
    ]);
    await db.query(`DELETE FROM "member" WHERE "userId" = $1`, [userId]);

    const onboarding = new OnboardingPage(page);
    await onboarding.goto();
    await onboarding.expectRequestPicker([REQUEST_ORG_NAME]);
    await onboarding.requestToJoinOrg(REQUEST_ORG_NAME);

    expect(new URL(page.url()).pathname).toBe("/onboarding");

    const requests = await db.query<{ status: string }>(
      `SELECT status FROM organization_join_requests
       WHERE organization_id = $1 AND user_id = $2`,
      [REQUEST_ORG_ID, userId],
    );
    expect(requests.rows).toEqual([{ status: "pending" }]);

    const members = await db.query<{ id: string }>(
      `SELECT id FROM "member" WHERE "userId" = $1 AND "organizationId" = $2`,
      [userId, REQUEST_ORG_ID],
    );
    expect(members.rows).toHaveLength(0);
  });
});
