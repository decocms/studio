import { type Page, expect } from "@playwright/test";

/**
 * Wraps the /onboarding screen, specifically the domain org picker shown
 * when a corporate user lands without an active org. Auto-join orgs offer
 * "Join"; request-mode orgs (the default for a creator-claimed domain) offer
 * "Request to join".
 */
export class OnboardingPage {
  constructor(private readonly page: Page) {}

  async goto(): Promise<void> {
    await this.page.goto("/onboarding");
  }

  /**
   * Assert the multi-org variant of the picker (distinct copy from the
   * single-org "You have access to an organization" screen) is showing
   * the named orgs.
   */
  async expectMultiOrgPicker(orgNames: string[]): Promise<void> {
    await expect(
      this.page.getByRole("heading", {
        name: "You have access to multiple organizations",
      }),
    ).toBeVisible({ timeout: 15_000 });
    for (const name of orgNames) {
      await expect(this.page.getByText(name)).toBeVisible();
    }
    const joinButtons = this.page.getByRole("button", { name: /^Join$/ });
    await expect(joinButtons).toHaveCount(orgNames.length);
  }

  /**
   * Click the Join button inside the org-card matching `orgName`. The
   * card filter is the only reliable way to disambiguate multiple Join
   * buttons on the same screen.
   */
  async joinOrg(orgName: string): Promise<void> {
    const card = this.page.locator(".surface").filter({ hasText: orgName });
    await card.getByRole("button", { name: /^Join$/ }).click();
  }

  /**
   * Assert the request-only variant of the picker: every listed org needs
   * admin approval, none can be joined directly, and the user can still
   * create their own org.
   */
  async expectRequestPicker(orgNames: string[]): Promise<void> {
    await expect(
      this.page.getByRole("heading", {
        name: "Request access to an organization",
      }),
    ).toBeVisible({ timeout: 15_000 });
    for (const name of orgNames) {
      await expect(this.page.getByText(name)).toBeVisible();
    }
    await expect(
      this.page.getByRole("button", { name: "Request to join" }),
    ).toHaveCount(orgNames.length);
    await expect(this.page.getByRole("button", { name: /^Join$/ })).toHaveCount(
      0,
    );
    await expect(
      this.page.getByRole("button", {
        name: "Create a new organization instead",
      }),
    ).toBeVisible();
  }

  /** Click "Request to join" on the card matching `orgName`. */
  async requestToJoinOrg(orgName: string): Promise<void> {
    const card = this.page.locator(".surface").filter({ hasText: orgName });
    await card.getByRole("button", { name: "Request to join" }).click();
    await expect(card.getByText("Request sent")).toBeVisible();
  }
}
