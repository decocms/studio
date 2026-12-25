/**
 * A project's drafts. The version switcher reads them a page at a time, the
 * newest first, and a write changes one of them. To another organization the
 * project doesn't exist.
 *
 * The repo comes from the local Git Data stub and the site from
 * `startPreviewSite`.
 */

import {
  createFastPreviewProject,
  seedStubRepo,
  uniqueOwner,
} from "../fixtures/fast-preview";
import { signUpViaApi } from "../fixtures/auth-api";
import { callSelfMcpTool } from "../fixtures/mcp-tools";
import { startPreviewSite } from "../fixtures/preview-site";
import { expect, newApiContext, test } from "../fixtures/test";

test("another organization can't read or change a project's drafts", async ({
  playwright,
}) => {
  const owner = await newApiContext(playwright);
  const outsider = await newApiContext(playwright);
  const { orgSlug } = await signUpViaApi(owner);
  const { orgSlug: outsiderSlug } = await signUpViaApi(outsider);
  const { item } = await callSelfMcpTool<{ item: { id: string } }>(
    owner,
    orgSlug,
    "COLLECTION_VIRTUAL_MCP_CREATE",
    { data: { title: "Store", connections: [] } },
  );
  const projectId = item.id;
  await callSelfMcpTool(owner, orgSlug, "PROJECT_DRAFT_ADD", {
    projectId,
    branch: "a",
    name: "Summer sale",
  });

  for (const [tool, input] of [
    ["PROJECT_DRAFT_LIST", {}],
    ["PROJECT_DRAFT_ADD", { branch: "b", name: "Theirs" }],
    ["PROJECT_DRAFT_UPDATE", { branch: "a", name: "Theirs" }],
    ["PROJECT_DRAFT_REMOVE", { branch: "a" }],
  ] as const) {
    await expect(
      callSelfMcpTool(outsider, outsiderSlug, tool, { projectId, ...input }),
      tool,
    ).rejects.toThrow("not found");
  }

  const { drafts } = await callSelfMcpTool<{ drafts: { name: string }[] }>(
    owner,
    orgSlug,
    "PROJECT_DRAFT_LIST",
    { projectId },
  );
  expect(drafts.map((draft) => draft.name)).toEqual(["Summer sale"]);
  await owner.dispose();
  await outsider.dispose();
});

test("the version switcher loads drafts as it scrolls, edits them one by one and searches them", async ({
  authedPage: { page, orgSlug },
}) => {
  test.setTimeout(120_000);
  page.setDefaultTimeout(15_000);
  await page.setViewportSize({ width: 1440, height: 900 });
  const site = await startPreviewSite();
  try {
    const api = page.request;
    const owner = uniqueOwner();
    const { vmcpId: projectId } = await createFastPreviewProject(api, orgSlug, {
      owner,
      repo: "many-drafts",
      connectionUrl: "http://127.0.0.1:1/unused",
      previewServerUrl: site.url,
    });
    const home = {
      __resolveType: "website/pages/Page.tsx",
      name: "Home",
      path: "/",
      sections: [],
    };
    await seedStubRepo(api, {
      owner,
      repo: "many-drafts",
      defaultBranch: "main",
      branches: {
        main: { files: { ".deco/blocks/home.json": JSON.stringify(home) } },
        draft: null,
      },
    });

    // The session is on the oldest of 61 drafts, past the first page of 50.
    const addDraft = (branch: string, name: string) =>
      callSelfMcpTool(api, orgSlug, "PROJECT_DRAFT_ADD", {
        projectId,
        branch,
        name,
      });
    await addDraft("draft", "Oldest");
    for (let n = 1; n <= 60; n++) {
      await addDraft(`seed-${n}`, `Seed ${String(n).padStart(2, "0")}`);
    }
    const { item: thread } = await callSelfMcpTool<{ item: { id: string } }>(
      api,
      orgSlug,
      "COLLECTION_THREADS_CREATE",
      { data: { virtual_mcp_id: projectId, branch: "draft" } },
    );
    await page.goto(
      `/${orgSlug}/projects/${projectId}/site-editor?thread=${thread.id}&sidepanel=false`,
    );

    const switcher = page.locator('[data-tour="tour-layout-branch-picker"]');
    const rows = page.locator("div.group", {
      has: page.locator("button[aria-pressed]"),
    });
    const row = (name: string) => rows.filter({ hasText: name });
    const choose = async (name: string, action: "Rename" | "Delete") => {
      await row(name).getByRole("button", { name: "More actions" }).click();
      await page.getByRole("menuitem", { name: action }).click();
    };

    // Closed, it names the draft the session is on.
    await expect(switcher).toContainText("Oldest", { timeout: 60_000 });

    // Open, it has the newest 50, and the current one above them.
    await switcher.click();
    await expect(row("Seed 60")).toBeVisible();
    await expect(rows.first()).toContainText("Oldest");
    await expect(row("Seed 10")).toHaveCount(0);

    // Scrolling brings the rest, and doesn't list the current one twice.
    await row("Seed 11").scrollIntoViewIfNeeded();
    await expect(row("Seed 01")).toHaveCount(1);
    await expect(row("Oldest")).toHaveCount(1);

    await choose("Seed 60", "Rename");
    await page.getByRole("textbox", { name: "Rename" }).fill("Summer sale");
    await page.keyboard.press("Enter");
    await expect(row("Summer sale")).toBeVisible();
    await expect(row("Seed 60")).toHaveCount(0);

    await choose("Seed 59", "Delete");
    const confirm = page.getByRole("alertdialog");
    await confirm.getByRole("button", { name: "Delete" }).click();
    await expect(confirm).toHaveCount(0);

    // A new draft is numbered by the server, and the session moves to it.
    await switcher.click();
    await expect(row("Seed 58")).toBeVisible();
    await expect(row("Seed 59")).toHaveCount(0);
    await page.getByRole("button", { name: "New draft" }).click();
    await expect(switcher).toContainText("Draft 1");

    // All of it is still there after a reload.
    await page.reload();
    await expect(switcher).toContainText("Draft 1", { timeout: 60_000 });
    await switcher.click();
    await expect(rows.first()).toContainText("Draft 1");
    await expect(row("Summer sale")).toBeVisible();
    await expect(row("Seed 59")).toHaveCount(0);

    // A search finds one that isn't loaded yet, and shows nothing else.
    const search = page.getByPlaceholder("Search by name or person");
    await expect(search).toBeFocused();
    await page.keyboard.type("oldest");
    await expect(rows).toHaveCount(1);
    await row("Oldest").locator("button[aria-pressed]").click();
    await expect(switcher).toContainText("Oldest");

    // It ended with the popover. The current draft can go while it is all a
    // search shows: the session moves to the newest of the others.
    await switcher.click();
    await expect(row("Summer sale")).toBeVisible();
    await expect(search).toHaveValue("");
    await search.fill("oldest");
    await expect(rows).toHaveCount(1);
    await choose("Oldest", "Delete");
    await confirm.getByRole("button", { name: "Delete" }).click();
    await expect(switcher).toContainText("Draft 1");
    await switcher.click();
    await search.fill("oldest");
    await expect(page.getByText("No drafts found.")).toBeVisible();
  } finally {
    await site.close();
  }
});
