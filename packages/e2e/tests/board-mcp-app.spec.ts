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
import { checkOpenCard } from "../pages/open-card";

// Black-box wire-contract shape (owned by this test, per e2e isolation rules).
interface Card {
  id: string;
  title: string;
  status: string;
  description: string | null;
  virtualMcpId: string | null;
}

/** 1x1, so `naturalWidth === 1` proves that it loaded. */
const PNG = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8AAAAMBAQDJ/pLvAAAAAElFTkSuQmCC",
  "base64",
);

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
    newProject: async (title: string) => {
      const { item } = await call<{ item: { id: string } }>(
        "COLLECTION_VIRTUAL_MCP_CREATE",
        { data: { title, connections: [] } },
      );
      return item.id;
    },
    find: async (title: string) => {
      const { items } = await call<{ items: Card[] }>(
        "TASK_BOARD_ITEM_LIST",
        {},
      );
      return items.find((card) => card.title === title);
    },
    comments: async (taskBoardItemId: string) => {
      const { comments } = await call<{ comments: { body: string }[] }>(
        "TASK_BOARD_COMMENT_LIST",
        { taskBoardItemId },
      );
      return comments.map((comment) => comment.body);
    },
    open: (page: Page, address = "", failing?: Set<string>) =>
      openMcpApp(page, {
        failing,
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
      description: [
        "See [the guide](https://example.com/guide).",
        "Don't [click here](javascript:document.body.id='ran').",
        `![shot.png](${image})`,
      ].join("\n\n"),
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
    // No such file: it is a link, not a broken picture.
    await expect(description.locator("img")).toHaveCount(0);
    await description.getByText("click here").click();
    await description.getByRole("link", { name: "shot.png" }).click();
    await description.getByRole("link", { name: "the guide" }).click();
    await expect
      .poll(() => opened)
      .toEqual([`${getE2EAppOrigin()}${image}`, "https://example.com/guide"]);
    await expect(app.locator("#ran")).toHaveCount(0);

    const composer = app.getByTestId("new-comment-composer");
    const comment = composer.locator('[contenteditable="true"]');
    await comment.click();
    await expect(comment).toBeFocused();
    await page.keyboard.type("Looking at it", { delay: 15 });
    await composer.getByRole("button", { name: "Send" }).click();
    const { id } = (await board.find("Fix the checkout")) as Card;
    await expect
      .poll(() => board.comments(id), { timeout: 20_000 })
      .toEqual(["Looking at it"]);
    await close();
  });

  test("follows what others do, and takes and shows files", async ({
    page,
    playwright,
  }) => {
    const board = await newBoard(playwright);
    const { item } = await board.call<{ item: Card }>(
      "TASK_BOARD_ITEM_CREATE",
      { title: "Fix the checkout" },
    );
    const { app, close } = await board.open(page);
    const card = app.locator('button:has-text("Fix the checkout")');
    await expect(card).toBeVisible({ timeout: 30_000 });

    // The page reads the whole board again only once a minute.
    await board.call("TASK_BOARD_ITEM_UPDATE", { id: item.id, status: "qa" });
    await expect(
      app.locator('[data-lane="qa"] button:has-text("Fix the checkout")'),
    ).toBeVisible({ timeout: 20_000 });

    await card.click();
    const detail = app.getByTestId("task-detail");
    await expect(detail).toBeVisible({ timeout: 20_000 });
    await board.call("TASK_BOARD_COMMENT_CREATE", {
      taskBoardItemId: item.id,
      body: "Written in Studio",
    });
    await expect(detail.getByText("Written in Studio")).toBeVisible({
      timeout: 20_000,
    });

    await detail.getByRole("button", { name: "Edit", exact: true }).click();
    const description = app.getByTestId("task-description");
    await description.locator('input[type="file"]').setInputFiles({
      name: "shot.png",
      mimeType: "image/png",
      buffer: PNG,
    });
    const image = description.locator("img[src]");
    await expect(image).toBeVisible({ timeout: 30_000 });
    await expect
      .poll(() => image.evaluate((el: HTMLImageElement) => el.naturalWidth), {
        timeout: 20_000,
      })
      .toBe(1);
    // Saved as the web saves it.
    const stored = String.raw`/api/[^/]+/fs/uploads/read\?path=editor-images%2F[\w-]+\.png`;
    await expect
      .poll(async () => (await board.find("Fix the checkout"))?.description, {
        timeout: 20_000,
      })
      .toMatch(new RegExp(String.raw`^!\[shot\.png\]\(${stored}\)$`));

    const composer = app.getByTestId("new-comment-composer");
    const comment = composer.locator('[contenteditable="true"]');
    await comment.click();
    await expect(comment).toBeFocused();
    await page.keyboard.type("Same here", { delay: 15 });
    // A change of the card leaves alone what the person is writing.
    await board.call("TASK_BOARD_ITEM_UPDATE", {
      id: item.id,
      priority: "high",
    });
    await expect(detail.getByText("changed priority from")).toBeVisible({
      timeout: 20_000,
    });
    // A copied image brings the address it shows from, which expires.
    await comment.evaluate(
      (editor, src) => {
        const clipboardData = new DataTransfer();
        clipboardData.setData("text/html", `<img src="${src}" alt="copy">`);
        editor.dispatchEvent(
          new ClipboardEvent("paste", {
            clipboardData,
            bubbles: true,
            cancelable: true,
          }),
        );
      },
      await image.getAttribute("src"),
    );
    await expect(composer.locator("img[src]")).toBeVisible();
    await composer.getByRole("button", { name: "Send" }).click();
    await expect
      .poll(() => board.comments(item.id), { timeout: 20_000 })
      .toEqual([
        "Written in Studio",
        expect.stringMatching(
          new RegExp(String.raw`^Same here\s+!\[copy\]\(${stored}\)$`),
        ),
      ]);
    await close();
  });

  test("an open card shows what others change and saves only the person's changes", async ({
    page,
    playwright,
  }) => {
    const board = await newBoard(playwright);
    const { item } = await board.call<{ item: Card }>(
      "TASK_BOARD_ITEM_CREATE",
      { title: "Open card", description: "As it was" },
    );
    const { app, close } = await board.open(page);
    await app
      .locator('button:has-text("Open card")')
      .click({ timeout: 30_000 });
    await checkOpenCard(page, app, item.id, board.call);
    await close();
  });

  test("is one project's board at that project's address", async ({
    page,
    playwright,
  }) => {
    const board = await newBoard(playwright);
    const project = await board.newProject("Storefront");
    await board.call("TASK_BOARD_ITEM_CREATE", { title: "Unfiled work" });
    await board.call("TASK_BOARD_ITEM_CREATE", {
      title: "Store work",
      virtualMcpId: project,
    });

    const { app, close } = await board.open(page, `/${project}`);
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
      .toBe(project);
    await close();
  });

  test("keeps what people wrote when a call fails", async ({
    page,
    playwright,
  }) => {
    const board = await newBoard(playwright);
    const store = await board.newProject("Storefront");
    const blog = await board.newProject("Blog");
    // A host that connected to the board before it had this tool: the page
    // reads the whole board now and then.
    const failing = new Set(["TASK_BOARD_APP_CHANGES"]);
    const { app, close } = await board.open(page, `/${blog},${store}`, failing);
    // The page spaces its calls out once it has made a few.
    const soon = { timeout: 20_000 };
    const dialog = app.getByRole("dialog");
    const create = async (title: string) => {
      await app.getByRole("button", { name: "New task", exact: true }).click();
      // The address's first project.
      await expect(dialog.getByRole("button", { name: "Blog" })).toBeVisible(
        soon,
      );
      await dialog.getByPlaceholder("Task title...").fill(title);
      await dialog.getByRole("button", { name: "Create task" }).click();
    };
    const card = app.locator('button:has-text("Write a post")');

    failing.add("TASK_BOARD_APP_WRITE");
    await create("Write a post");
    await expect(
      app.getByText("Couldn't do that. Please try again."),
    ).toBeVisible(soon);
    failing.delete("TASK_BOARD_APP_WRITE");
    await expect(dialog.getByPlaceholder("Task title...")).toHaveValue(
      "Write a post",
    );
    await dialog.getByRole("button", { name: "Create task" }).click();
    await expect(card).toBeVisible(soon);
    const { id, virtualMcpId } = (await board.find("Write a post")) as Card;
    expect(virtualMcpId).toBe(blog);

    await card.click();
    await expect(app.getByTestId("new-comment-composer")).toBeVisible(soon);
    await page.keyboard.press("Escape");
    await board.call("TASK_BOARD_ITEM_UPDATE", { id, description: "Newer" });
    // Reads the board again, and with it that the card changed.
    await create("Another post");
    await expect(app.locator('button:has-text("Another post")')).toBeVisible(
      soon,
    );
    failing.add("TASK_BOARD_APP_READ");
    await card.click();
    const retry = app.getByRole("button", { name: "Try again" });
    await expect(retry).toBeVisible(soon);
    failing.delete("TASK_BOARD_APP_READ");
    await retry.click();
    await expect(app.getByTestId("task-description")).toContainText(
      "Newer",
      soon,
    );
    await close();
  });
});
