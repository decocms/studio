/**
 * The board's project filter — the control that used to say "Repo".
 *
 * The board offers one list: projects, named as you know them, one row each
 * even when several share a repository. This pins the three things a unit
 * test cannot reach — what the picker RENDERS, what the URL carries, and that
 * a link written before the merge still narrows the board it lands on.
 *
 * No run is dispatched and no GitHub connection is created: buckets come from
 * each project's `metadata.repository`, so this depends on no model tier, no
 * provider, and no installation.
 */

import type { APIRequestContext, Page } from "@playwright/test";
import { callSelfMcpTool } from "../fixtures/mcp-tools";
import { expect, test } from "../fixtures/test";

/** Black-box wire-contract shapes (owned by this test, per e2e isolation rules). */
interface CreatedItem {
  id: string;
  title: string;
  repo: string | null;
}

/** Unique per run so two workers' orgs never name the same repository. */
function repoNames(seed: string) {
  return { mono: `acme-${seed}/mono`, solo: `acme-${seed}/solo` };
}

async function seedProject(
  request: APIRequestContext,
  orgSlug: string,
  title: string,
  repo: string,
) {
  const [owner, name] = repo.split("/");
  return callSelfMcpTool<{ item: { id: string } }>(
    request,
    orgSlug,
    "COLLECTION_VIRTUAL_MCP_CREATE",
    {
      data: {
        title,
        description: null,
        status: "active",
        pinned: false,
        connections: [],
        metadata: {
          repository: { url: `https://github.com/${repo}`, owner, name },
        },
      },
    },
  );
}

async function seedCard(
  request: APIRequestContext,
  orgSlug: string,
  title: string,
  repo: string | null,
  virtualMcpId?: string,
  hierarchy: { isEpic?: boolean; parentId?: string } = {},
) {
  const { item } = await callSelfMcpTool<{ item: CreatedItem }>(
    request,
    orgSlug,
    "TASK_BOARD_ITEM_CREATE",
    {
      title,
      ...(repo && { repo }),
      ...(virtualMcpId && { virtualMcpId }),
      ...hierarchy,
    },
  );
  return item;
}

async function openBoard(page: Page, orgSlug: string, search = "") {
  await page.setViewportSize({ width: 1400, height: 900 });
  await page.goto(`/${orgSlug}/tasks${search}`);
}

const card = (page: Page, title: string) =>
  page.locator(`button:has-text("${title}")`);

/**
 * The board's filter chip, named by the label it wears rather than a test id —
 * what it SAYS is half of what this suite is about.
 *
 * Scoped to the main panel because the sidebar's org/project picker is also a
 * button whose accessible name contains "project"; the two controls answer
 * different questions and this suite is only about the board's.
 */
const chip = (page: Page, label: string) =>
  page.getByTestId("main-panel").getByRole("button", { name: label });

/** The open picker's rows. Scoped for the same reason the chip is: the sidebar
 *  lists the org's projects by name too, and this suite is about the board's
 *  control, not that one. */
const option = (page: Page, label: string) =>
  page
    .locator('[data-slot="popover-content"]')
    .getByText(label, { exact: true });

async function openProjectFilter(page: Page) {
  // The button's whole name: with a chip on, "Remove Project filter" and "Add
  // another filter" stand beside it.
  await page
    .getByTestId("main-panel")
    .getByRole("button", { name: "Filter", exact: true })
    .click();
  await page.getByRole("option", { name: "Project", exact: true }).hover();
}

test.describe("task board project filter", () => {
  test("offers projects by name, splits a shared repository, and narrows the board", async ({
    authedPage,
  }) => {
    const { page, orgSlug } = authedPage;
    const request = page.context().request;
    const { mono, solo } = repoNames(orgSlug);

    await seedProject(request, orgSlug, "Storefront", mono);
    await seedProject(request, orgSlug, "Checkout", mono);
    await seedProject(request, orgSlug, "Marketing Site", solo);
    await seedCard(request, orgSlug, "Monorepo work", mono);
    await seedCard(request, orgSlug, "Site work", solo);
    await seedCard(request, orgSlug, "Unfiled work", null);

    await openBoard(page, orgSlug);
    await expect(card(page, "Site work")).toBeVisible({ timeout: 30_000 });

    await openProjectFilter(page);

    /** A single-project repository uses the project name. */
    await expect(option(page, "Marketing Site")).toBeVisible();

    /** Projects sharing a repository are a row each, not one repository row. */
    await expect(option(page, "Storefront")).toBeVisible();
    await expect(option(page, "Checkout")).toBeVisible();
    await expect(option(page, mono)).toHaveCount(0);

    /** A card naming only the shared repository belongs to neither project. */
    await option(page, "Storefront").click();
    await expect(card(page, "Monorepo work")).toBeHidden();
    await expect(card(page, "Site work")).toBeHidden();

    await openBoard(page, orgSlug);
    await expect(card(page, "Site work")).toBeVisible({ timeout: 30_000 });
    await openProjectFilter(page);
    await option(page, "Marketing Site").click();

    await expect(card(page, "Site work")).toBeVisible();
    await expect(card(page, "Monorepo work")).toBeHidden();
    await expect(card(page, "Unfiled work")).toBeHidden();
    /** The board's filter and the ambient app-wide scope stay two questions:
     *  picking a project here must never write `?virtualmcpid=`, which would
     *  re-couple them and hide every unclassified card app-wide.
     *
     *  Read as parsed params rather than matched against a pattern built from
     *  `solo`: a repository name is not regex- or percent-escaped by anything
     *  here, and `searchParams` decodes it for us. */
    await expect
      .poll(() => new URL(page.url()).searchParams.get("repo"))
      .toBe(solo);
    expect(new URL(page.url()).searchParams.get("virtualmcpid")).toBeNull();
    /** The chip reads the PROJECT, not the repository it pins. */
    await expect(chip(page, "Marketing Site")).toBeVisible();
  });

  test("a second project beside the board's own reads the two as one", async ({
    authedPage,
  }) => {
    const { page, orgSlug } = authedPage;
    const request = page.context().request;
    const { mono, solo } = repoNames(orgSlug);

    const { item: store } = await seedProject(
      request,
      orgSlug,
      "Storefront",
      mono,
    );
    const { item: checkout } = await seedProject(
      request,
      orgSlug,
      "Checkout",
      mono,
    );
    await seedProject(request, orgSlug, "Marketing Site", solo);
    await seedCard(request, orgSlug, "Store work", mono, store.id);
    await seedCard(request, orgSlug, "Checkout work", mono, checkout.id);
    await seedCard(request, orgSlug, "Site work", solo);

    await page.setViewportSize({ width: 1400, height: 900 });
    await page.goto(`/${orgSlug}/projects/${store.id}/tasks`);
    await expect(card(page, "Store work")).toBeVisible({ timeout: 30_000 });
    await expect(card(page, "Checkout work")).toBeHidden();

    await openProjectFilter(page);
    await option(page, "Checkout").click();

    await expect(card(page, "Checkout work")).toBeVisible();
    await expect(card(page, "Store work")).toBeVisible();
    await expect(card(page, "Site work")).toBeHidden();
    await expect
      .poll(() => {
        const { pathname, searchParams } = new URL(page.url());
        return [pathname, searchParams.get("repo")];
      })
      .toEqual([`/${orgSlug}/tasks`, `${store.id},${checkout.id}`]);

    /** The address is the view: opening it again shows the same two. */
    await page.reload();
    await expect(chip(page, "2 projects")).toBeVisible({ timeout: 30_000 });
    await expect(card(page, "Checkout work")).toBeVisible();
    await expect(card(page, "Store work")).toBeVisible();
    await expect(card(page, "Site work")).toBeHidden();
  });

  test("the Epics tab follows the project, and no other filter", async ({
    authedPage,
  }) => {
    const { page, orgSlug } = authedPage;
    const request = page.context().request;
    const { mono } = repoNames(orgSlug);
    const epic = { isEpic: true };

    const { item: store } = await seedProject(
      request,
      orgSlug,
      "Storefront",
      mono,
    );
    const { item: checkout } = await seedProject(
      request,
      orgSlug,
      "Checkout",
      mono,
    );
    await seedCard(request, orgSlug, "Store epic", mono, store.id, epic);
    const { id: parentId } = await seedCard(
      request,
      orgSlug,
      "Checkout epic",
      mono,
      checkout.id,
      epic,
    );
    await seedCard(request, orgSlug, "Loose epic", null, undefined, epic);
    /** A Storefront card under Checkout's epic does not bring the epic along. */
    await seedCard(request, orgSlug, "Store work", mono, store.id, {
      parentId,
    });

    /** Nothing is urgent, which empties the lanes but not this tab: it has no
     *  priority filter, so it shows no chip for one either. */
    await openBoard(page, orgSlug, "?view=epics&priority=urgent");
    await expect(card(page, "Loose epic")).toBeVisible({ timeout: 30_000 });
    await expect(card(page, "Store epic")).toBeVisible();
    await expect(card(page, "Checkout epic")).toBeVisible();
    await expect(chip(page, "Remove Priority filter")).toHaveCount(0);

    /** The picker counts epics here: Storefront has one, and a card besides. */
    await openProjectFilter(page);
    await expect(option(page, "1 epic")).toHaveCount(3);
    await option(page, "Storefront").click();
    await expect(card(page, "Store epic")).toBeVisible();
    await expect(card(page, "Checkout epic")).toBeHidden();
    await expect(card(page, "Loose epic")).toBeHidden();

    await option(page, "Checkout").click();
    await expect(card(page, "Checkout epic")).toBeVisible();
    await expect(card(page, "Store epic")).toBeVisible();
    await expect(card(page, "Loose epic")).toBeHidden();

    /** The address keeps the two projects, and the board's own filter. */
    await page.reload();
    await expect(chip(page, "2 projects")).toBeVisible({ timeout: 30_000 });
    expect(new URL(page.url()).searchParams.get("priority")).toBe("urgent");

    /** A new epic is filed under the first project picked, as a card is. */
    await page
      .getByTestId("main-panel")
      .getByRole("button", { name: "New epic" })
      .click();
    await expect(page).toHaveURL(/\/tasks\/[^/?]+/);
    await page.goto(`/${orgSlug}/projects/${store.id}/tasks?view=epics`);
    await expect(card(page, "Untitled epic")).toBeVisible({ timeout: 30_000 });
    await expect(card(page, "Store epic")).toBeVisible();
    await expect(card(page, "Checkout epic")).toBeHidden();
  });

  test("the no-project bucket holds exactly the cards nothing claims", async ({
    authedPage,
  }) => {
    const { page, orgSlug } = authedPage;
    const request = page.context().request;
    const { solo } = repoNames(orgSlug);

    await seedProject(request, orgSlug, "Marketing Site", solo);
    await seedCard(request, orgSlug, "Site work", solo);
    await seedCard(request, orgSlug, "Unfiled work", null);

    await openBoard(page, orgSlug);
    await expect(card(page, "Site work")).toBeVisible({ timeout: 30_000 });

    await openProjectFilter(page);
    await option(page, "No project").click();

    await expect(card(page, "Unfiled work")).toBeVisible();
    await expect(card(page, "Site work")).toBeHidden();
    /** The sentinel's WIRE VALUE is unchanged from the repo filter's, so a
     *  link written before the merge still selects this control. */
    await expect
      .poll(() => new URL(page.url()).searchParams.get("repo"))
      .toBe("__no_repo__");
  });

  /** A `?repo=` link anyone shared before the merge. The key did not change,
   *  and GitHub reads `owner/repo` case-insensitively, so both still hold. */
  test("a link written against the old repo filter still narrows", async ({
    authedPage,
  }) => {
    const { page, orgSlug } = authedPage;
    const request = page.context().request;
    const { solo } = repoNames(orgSlug);

    await seedProject(request, orgSlug, "Marketing Site", solo);
    await seedCard(request, orgSlug, "Site work", solo);
    await seedCard(request, orgSlug, "Unfiled work", null);

    const shouted = solo.toUpperCase();
    await openBoard(page, orgSlug, `?repo=${encodeURIComponent(shouted)}`);

    await expect(card(page, "Site work")).toBeVisible({ timeout: 30_000 });
    await expect(card(page, "Unfiled work")).toBeHidden();
  });
});
