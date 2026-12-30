import { expect, type FrameLocator, type Page } from "@playwright/test";

/**
 * What an open card does while others change it, on the web's board and in the
 * board app: it shows their changes, and saves only the person's own.
 *
 * `board` is where the card `id` was opened, with "As it was" for description.
 */
export async function checkOpenCard(
  page: Page,
  board: Page | FrameLocator,
  id: string,
  call: <T>(tool: string, input: unknown) => Promise<T>,
): Promise<void> {
  const soon = { timeout: 20_000 };
  const change = (fields: object) =>
    call("TASK_BOARD_ITEM_UPDATE", { id, ...fields });
  const saved = async () => {
    const { items } = await call<{ items: unknown[] }>("TASK_BOARD_ITEM_LIST", {
      ids: [id],
    });
    return items[0];
  };

  const detail = board.getByTestId("task-detail");
  await detail.getByRole("button", { name: "Edit", exact: true }).click(soon);
  const title = detail.getByPlaceholder("Task title...");
  const description = detail
    .getByTestId("task-description")
    .locator(".ProseMirror");
  const inspector = detail.getByTestId("task-inspector");
  await expect(description).toHaveText("As it was", soon);

  await change({ title: "Renamed", description: "As it is", status: "qa" });
  // Pushed. A push that the page missed as it opened is read within a minute.
  await expect(title).toHaveValue("Renamed", { timeout: 90_000 });
  await expect(description).toHaveText("As it is", soon);
  await expect(
    inspector.getByRole("button", { name: "QA", exact: true }),
  ).toBeVisible();

  await inspector.getByRole("button", { name: "Medium", exact: true }).click();
  await board.getByRole("menuitem", { name: "High", exact: true }).click();
  await expect.poll(saved, soon).toMatchObject({
    priority: "high",
    title: "Renamed",
    description: "As it is",
    status: "qa",
  });
  // The closed menu gives the focus back to its button: type only after that.
  await expect(
    inspector.getByRole("button", { name: "High", exact: true }),
  ).toBeFocused(soon);

  await description.click();
  await page.keyboard.press("End");
  await page.keyboard.type(" and ", { delay: 15 });
  // A pause saves the text without its last space, which stays on the page.
  await expect.poll(saved, soon).toMatchObject({ description: "As it is and" });
  await change({ title: "Renamed again", description: "Something else" });
  await expect(title).toHaveValue("Renamed again", soon);
  await page.keyboard.type("more", { delay: 15 });
  await title.click();
  await expect.poll(saved, soon).toMatchObject({
    title: "Renamed again",
    description: "As it is and more",
  });
}
