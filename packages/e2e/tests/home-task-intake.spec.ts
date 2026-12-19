import { callSelfMcpTool } from "../fixtures/mcp-tools";
import { expect, test } from "../fixtures/test";

test.setTimeout(120_000);

/** A project's Overview, the page that carries the task composer. */
async function projectOverviewPath(
  api: Parameters<typeof callSelfMcpTool>[0],
  orgSlug: string,
) {
  const { item } = await callSelfMcpTool<{ item: { id: string } }>(
    api,
    orgSlug,
    "COLLECTION_VIRTUAL_MCP_CREATE",
    { data: { title: "Task intake", status: "active", connections: [] } },
  );
  return `/${orgSlug}/projects/${item.id}?sidepanel=false`;
}

test("Task mode is the Overview's default and the report survives toggling it off", async ({
  authedPage,
}) => {
  const { page, orgSlug } = authedPage;
  await page.goto(await projectOverviewPath(page.context().request, orgSlug));

  const input = page.locator('[data-chat-input="true"]');
  await expect(input).toBeVisible({ timeout: 90_000 });
  const task = page.getByRole("button", { name: "Task", exact: true });
  await expect(task).toHaveAttribute("aria-pressed", "true");
  await expect(
    page.getByRole("button", { name: "Start task", exact: true }),
  ).toBeVisible();

  const report = "The command palette does not filter results when I type.";
  await input.fill(report);
  await task.click();
  await expect(task).toHaveAttribute("aria-pressed", "false");
  await expect(input).toHaveText(report);
  await page.reload();
  await expect(task).toHaveAttribute("aria-pressed", "false");
  await expect(input).toHaveText(report);
});

test("Start task sends the report and the start-task guide in one message", async ({
  authedPage,
}) => {
  const { page, orgSlug } = authedPage;
  await page.goto(await projectOverviewPath(page.context().request, orgSlug));

  const input = page.locator('[data-chat-input="true"]');
  await expect(input).toBeVisible({ timeout: 90_000 });
  const report = "Please fix keyboard navigation in the report app.";
  await input.fill(report);

  const sent = page.waitForRequest(
    (request) =>
      request.method() === "POST" && request.url().endsWith("/messages"),
    { timeout: 60_000 },
  );
  await page.getByRole("button", { name: "Start task", exact: true }).click();

  // The wire payload is the contract: the user's words, verbatim, behind the
  // guide that tells the agent to find a repo and delegate.
  const payload = JSON.stringify((await sent).postDataJSON());
  expect(payload).toContain(report);
  expect(payload).toContain("TASK_BOARD_ITEM_LIST");
  expect(payload).toContain("TASK_BOARD_ITEM_CREATE");
  expect(payload).toContain("super-agent");

  // `sidepanel` is retained across navigation: submitting from a collapsed
  // Overview used to land on the new thread with the chat closed, so the report
  // was invisible behind "Show chat". The hand-off must force it open.
  await page.waitForURL((url) => url.searchParams.get("sidepanel") === "true", {
    timeout: 30_000,
  });
  await expect(page.getByText(report)).toBeVisible({ timeout: 30_000 });
});
