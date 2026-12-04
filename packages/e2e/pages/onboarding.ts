import { type Page, expect } from "@playwright/test";

/**
 * Wraps the /onboarding screen, specifically the domain org picker shown
 * when a corporate user lands without an active org. Every listed org needs
 * an admin's approval, so each card offers "Request to join".
 */
export class OnboardingPage {
  constructor(private readonly page: Page) {}

  async goto(): Promise<void> {
    await this.page.goto("/onboarding");
  }

  /**
   * Assert the picker lists the named orgs: each needs admin approval, none
   * can be joined directly, and the user can still create their own org.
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
