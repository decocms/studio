/**
 * A bot's link to connect a repository (`/connect-repo/:org/github`): the
 * same GitHub App flow as Settings → Repositories, in this tab and back to
 * the link, then a repository picked from the new account. GitHub is the
 * local fixture; its authorize page is skipped by answering Studio's starter
 * with the callback, as `github-connect.spec.ts` does.
 */
import { randomUUID } from "node:crypto";
import { callSelfMcpTool } from "../fixtures/mcp-tools";
import { expect, test } from "../fixtures/test";

const fixtureOrigin = `http://localhost:${process.env.GITHUB_STUB_PORT ?? "4102"}`;

test("a repository link connects GitHub in the same tab and links the picked repository", async ({
  authedPage: { page, orgSlug },
}) => {
  const request = page.context().request;
  const token = `synthetic-${randomUUID()}`;
  const owner = `connect-link-${randomUUID().slice(0, 8)}`;
  const installationId = Math.floor(Math.random() * 1_000_000_000) + 1;
  const repoId = Math.floor(Math.random() * 1_000_000_000) + 1;
  expect(
    (
      await request.post(`${fixtureOrigin}/__admin/github-users`, {
        data: {
          token,
          user: { id: 1001, login: "connecting-user" },
          installations: [
            {
              id: installationId,
              account: { id: 2002, login: owner, type: "Organization" },
              repositories: [
                {
                  id: repoId,
                  full_name: `${owner}/site`,
                  permissions: { admin: true },
                },
              ],
            },
          ],
        },
      })
    ).ok(),
  ).toBe(true);
  expect(
    (
      await request.post(`${fixtureOrigin}/__admin/repos`, {
        data: {
          owner,
          repo: "site",
          id: repoId,
          branches: { main: { files: { "README.md": "site" } } },
        },
      })
    ).ok(),
  ).toBe(true);

  // A redirect's next hop is not routed, so answer Studio's starter itself.
  await page.route("**/git-providers/github/connect**", async (route) => {
    const started = await route.fetch({ maxRedirects: 0 });
    const authorize = new URL(started.headers().location ?? "");
    expect(`${authorize.origin}${authorize.pathname}`).toBe(
      "https://github.com/login/oauth/authorize",
    );
    const code = randomUUID();
    await request.post(`${fixtureOrigin}/__admin/github-codes`, {
      data: { code, token },
    });
    await route.fulfill({
      status: 302,
      headers: {
        Location: `/api/_git/github/callback?state=${authorize.searchParams.get("state")}&code=${code}`,
      },
    });
  });

  const link = `/connect-repo/${orgSlug}/github`;
  await page.goto(link);
  await page.getByRole("button", { name: "Connect GitHub" }).click();

  const dialog = page.getByRole("dialog");
  await dialog.getByRole("button", { name: owner, exact: true }).click();
  await dialog.getByRole("checkbox").first().check();
  await dialog
    .getByRole("button", { name: "Authorize 1 repository", exact: true })
    .click();
  await expect(dialog).toHaveCount(0);
  await expect(page).toHaveURL((url) => url.pathname === link);

  await expect(
    page.getByRole("heading", { name: "Choose a GitHub repository" }),
  ).toBeVisible();
  await page
    .getByRole("button", { name: new RegExp(`^${owner}/site`) })
    .click();
  await expect(
    page.getByRole("heading", { name: `${owner}/site connected` }),
  ).toBeVisible();

  const { repositories } = await callSelfMcpTool<{
    repositories: Array<{ path: string; accountId: string | null }>;
  }>(request, orgSlug, "REPOSITORY_LIST", {});
  expect(repositories).toMatchObject([
    { path: `${owner}/site`, accountId: expect.any(String) },
  ]);
});
