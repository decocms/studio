/**
 * The task board as an MCP app: another product shows it, with the person's
 * OAuth token and no session of Studio, and it is the board of the web app.
 */

import type { Locator, Page, PlaywrightWorkerArgs } from "@playwright/test";
import { signUpViaApi } from "../fixtures/auth-api";
import { openMcpApp } from "../fixtures/mcp-app-host";
import { mintMcpAccessToken } from "../fixtures/mcp-oauth";
import { callSelfMcpTool } from "../fixtures/mcp-tools";
import { expect, getE2EAppOrigin, newApiContext, test } from "../fixtures/test";

// Black-box wire-contract shape (owned by this test, per e2e isolation rules).
interface Card {
  id: string;
  title: string;
  status: string;
  virtualMcpId: string | null;
}

/** An organization, and its board in a host. `address` follows `/mcp/board`. */
async function newBoard(playwright: PlaywrightWorkerArgs["playwright"]) {
  const studio = await newApiContext(playwright);
  const { orgSlug } = await signUpViaApi(studio);
  const { accessToken } = await mintMcpAccessToken(studio);
  const call = <T>(name: string, args: unknown) =>
    callSelfMcpTool<T>(studio, orgSlug, name, args);
  return {
    orgSlug,
    call,
    find: async (title: string) => {
      const { items } = await call<{ items: Card[] }>(
        "TASK_BOARD_ITEM_LIST",
        {},
      );
      return items.find((card) => card.title === title);
    },
    open: (page: Page, address = "") =>
      openMcpApp(page, {
        endpoint: `${getE2EAppOrigin()}/api/${orgSlug}/mcp/board${address}`,
        token: accessToken,
        uri: "ui://studio/task-board",
      }),
  };
}

/** dnd-kit's PointerSensor ignores Playwright's `dragTo`. */
async function drag(page: Page, source: Locator, target: Locator) {
  const from = await source.boundingBox();
  const to = await target.boundingBox();
  if (!from || !to) throw new Error("drag: element not visible");
  await page.mouse.move(from.x + from.width / 2, from.y + 20);
  await page.mouse.down();
  await page.mouse.move(from.x + from.width / 2, from.y + 30, { steps: 5 });
  await page.mouse.move(to.x + to.width / 2, to.y + 60, { steps: 15 });
  await page.mouse.up();
}

test.describe("the task board in an MCP host", () => {
  test.beforeEach(async ({ page }) => {
    test.setTimeout(120_000);
    await page.setViewportSize({ width: 1400, height: 900 });
  });

  test("shows, moves, creates and opens cards", async ({
    page,
    playwright,
  }) => {
    const board = await newBoard(playwright);
    const image = `/api/${board.orgSlug}/fs/home/read?path=shot.png`;
    await board.call("TASK_BOARD_ITEM_CREATE", {
      title: "Fix the checkout",
      description: `See [the guide](https://example.com/guide).\n\n![shot.png](${image})`,
    });

    const { app, opened, close } = await board.open(page);
    const card = app.locator('button:has-text("Fix the checkout")');
    await expect(card).toBeVisible({ timeout: 30_000 });

    // Nothing runs on QA.
    await drag(page, card, app.locator('[data-lane="qa"]'));
    await expect
      .poll(async () => (await board.find("Fix the checkout"))?.status, {
        timeout: 20_000,
      })
      .toBe("qa");

    await app.getByRole("button", { name: "New task", exact: true }).click();
    const dialog = app.getByRole("dialog");
    await dialog.getByPlaceholder("Task title...").fill("Write the notes");
    await dialog.getByRole("button", { name: "Create task" }).click();
    await expect(
      app.locator('button:has-text("Write the notes")'),
    ).toBeVisible();
    await expect
      .poll(() => board.find("Write the notes"), { timeout: 20_000 })
      .toBeTruthy();

    await card.click();
    const description = app.getByTestId("task-description");
    await expect(description).toContainText("See the guide", {
      timeout: 20_000,
    });
    // An image needs Studio's session: it is a link, not a broken picture.
    await expect(description.locator("img")).toHaveCount(0);
    await description.getByRole("link", { name: "shot.png" }).click();
    await description.getByRole("link", { name: "the guide" }).click();
    await expect
      .poll(() => opened)
      .toEqual([`${getE2EAppOrigin()}${image}`, "https://example.com/guide"]);

    const composer = app.getByTestId("new-comment-composer");
    await composer.click();
    await page.keyboard.type("Looking at it", { delay: 15 });
    await composer.getByRole("button", { name: "Send" }).click();
    const { id } = (await board.find("Fix the checkout")) as Card;
    await expect
      .poll(
        async () =>
          (
            await board.call<{ comments: { body: string }[] }>(
              "TASK_BOARD_COMMENT_LIST",
              { taskBoardItemId: id },
            )
          ).comments.map((comment) => comment.body),
        { timeout: 20_000 },
      )
      .toEqual(["Looking at it"]);
    await close();
  });

  test("is one project's board at that project's address", async ({
    page,
    playwright,
  }) => {
    const board = await newBoard(playwright);
    const { item: project } = await board.call<{ item: { id: string } }>(
      "COLLECTION_VIRTUAL_MCP_CREATE",
      { data: { title: "Storefront", connections: [] } },
    );
    await board.call("TASK_BOARD_ITEM_CREATE", { title: "Unfiled work" });
    await board.call("TASK_BOARD_ITEM_CREATE", {
      title: "Store work",
      virtualMcpId: project.id,
    });

    const { app, close } = await board.open(page, `/${project.id}`);
    await expect(app.locator('button:has-text("Store work")')).toBeVisible({
      timeout: 30_000,
    });
    await expect(app.getByTestId("page-header")).toContainText("Storefront");
    await expect(app.locator('button:has-text("Unfiled work")')).toHaveCount(0);

    await app.getByRole("button", { name: "New task", exact: true }).click();
    const dialog = app.getByRole("dialog");
    await dialog.getByPlaceholder("Task title...").fill("New store work");
    await dialog.getByRole("button", { name: "Create task" }).click();
    await expect
      .poll(async () => (await board.find("New store work"))?.virtualMcpId, {
        timeout: 20_000,
      })
      .toBe(project.id);
    await close();
  });
});
