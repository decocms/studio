/**
 * Content links: a URL that opens the Content tab on a page, one of its
 * sections and a field nested inside it (here inside an array item and an
 * object group), scrolled into view and outlined; and the editor's "copy link"
 * that produces it. The repo (manifest + blocks) comes from the local Git
 * Data stub and the site from `startPreviewSite`.
 *
 * On a hosted v8 site, the same for a saved block its content type opens in
 * the block's own form (a singleton): `?contentItem=<key>&contentField=`.
 * Wire-contract strings are inlined on purpose (see ban-e2e-app-imports).
 */

import type { APIRequestContext, Page } from "@playwright/test";
import {
  createFastPreviewProject,
  seedStubRepo,
  setBlocksV8Site,
  uniqueOwner,
} from "../fixtures/fast-preview";
import { callSelfMcpTool } from "../fixtures/mcp-tools";
import { startPreviewSite } from "../fixtures/preview-site";
import { expect, test } from "../fixtures/test";

const FIELD = "slides.2.cta.label";
const SINGLETON = "account-settings";
const SINGLETON_FIELD = "wishlist.share.hint";

async function createProject(
  api: APIRequestContext,
  orgSlug: string,
  previewServerUrl: string,
) {
  const owner = uniqueOwner();
  const repo = "content-links";
  const project = await createFastPreviewProject(api, orgSlug, {
    owner,
    repo,
    connectionUrl: "http://127.0.0.1:1/unused",
    previewServerUrl,
  });
  const slide = (n: number) => ({
    title: `Slide ${n}`,
    description: `What slide ${n} says`,
    cta: { label: `Shop ${n}`, href: `/shop/${n}` },
  });
  await seedStubRepo(api, {
    owner,
    repo,
    defaultBranch: "main",
    branches: {
      draft: null,
      main: {
        files: {
          ".deco/meta.gen.json": JSON.stringify({
            manifest: {
              blocks: {
                pages: {
                  "website/pages/Page.tsx": { $ref: "#/definitions/Page" },
                },
                sections: {
                  "site/sections/Header.tsx": { $ref: "#/definitions/Header" },
                  "site/sections/HeroSlideShow.tsx": {
                    $ref: "#/definitions/HeroSlideShow",
                  },
                },
              },
            },
            schema: {
              definitions: {
                Page: { type: "object", properties: {} },
                Header: {
                  type: "object",
                  title: "Header",
                  properties: { logo: { type: "string", title: "Logo" } },
                },
                HeroSlideShow: {
                  type: "object",
                  title: "HeroSlideShow",
                  properties: {
                    headline: { type: "string", title: "Headline" },
                    slides: {
                      type: "array",
                      title: "Slides",
                      items: {
                        type: "object",
                        titleBy: "title",
                        properties: {
                          title: { type: "string", title: "Title" },
                          description: {
                            type: "string",
                            title: "Description",
                          },
                          cta: {
                            type: "object",
                            title: "Call to action",
                            properties: {
                              label: { type: "string", title: "Label" },
                              href: { type: "string", title: "Link" },
                            },
                          },
                        },
                      },
                    },
                  },
                },
              },
            },
          }),
          ".deco/blocks/home.json": JSON.stringify({
            __resolveType: "website/pages/Page.tsx",
            name: "Home",
            path: "/",
            sections: [
              { __resolveType: "site/sections/Header.tsx", logo: "Forma" },
              {
                __resolveType: "site/sections/HeroSlideShow.tsx",
                headline: "Summer collection",
                slides: [slide(1), slide(2), slide(3)],
              },
            ],
          }),
        },
      },
    },
  });
  return `/${orgSlug}/projects/${project.vmcpId}/site-editor/content`;
}

/** Headless clipboard is not reliable: keep what the page copies. */
async function captureClipboard(page: Page) {
  await page.addInitScript(() => {
    const copied: string[] = [];
    Object.assign(window, { __copied: copied });
    Object.defineProperty(navigator, "clipboard", {
      configurable: true,
      value: {
        writeText: async (text: string) => {
          copied.push(text);
        },
      },
    });
  });
  return async () =>
    page.evaluate(() => (window as unknown as { __copied: string[] }).__copied);
}

test.describe("Content links", () => {
  test.setTimeout(120_000);

  test("a link opens the page, the section and the nested field, outlined", async ({
    authedPage: { page, orgSlug },
  }, testInfo) => {
    page.setDefaultTimeout(15_000);
    await page.setViewportSize({ width: 1440, height: 720 });
    const site = await startPreviewSite();
    try {
      const contentPath = await createProject(page.request, orgSlug, site.url);
      await page.goto(
        `${contentPath}?contentPageId=home&contentSection=1&contentField=${FIELD}`,
      );

      const field = page.locator(`[data-field-path="${FIELD}"]`);
      await expect(field).toBeVisible({ timeout: 60_000 });
      await expect(page.locator(`[id="${FIELD}"]`)).toHaveValue("Shop 3");
      await expect(field).toHaveClass(/ring-4/);
      await expect(field).toBeInViewport();
      await page.screenshot({
        path: testInfo.outputPath("content-link-opened.png"),
      });
      // The outline is a moment's pointer, not a lasting state.
      await expect(field).not.toHaveClass(/ring-4/, { timeout: 5_000 });
    } finally {
      await site.close();
    }
  });

  test("a link that names a missing field still opens its section", async ({
    authedPage: { page, orgSlug },
  }) => {
    page.setDefaultTimeout(15_000);
    const site = await startPreviewSite();
    try {
      const contentPath = await createProject(page.request, orgSlug, site.url);
      await page.goto(
        `${contentPath}?contentPageId=home&contentSection=1&contentField=slides.9.cta.label`,
      );
      await expect(page.locator('[id="headline"]')).toHaveValue(
        "Summer collection",
        { timeout: 60_000 },
      );
    } finally {
      await site.close();
    }
  });

  test("copies links to a section and to a field", async ({
    authedPage: { page, orgSlug },
  }, testInfo) => {
    page.setDefaultTimeout(15_000);
    await page.setViewportSize({ width: 1440, height: 900 });
    const copied = await captureClipboard(page);
    const site = await startPreviewSite();
    try {
      const contentPath = await createProject(page.request, orgSlug, site.url);
      await page.goto(contentPath);
      await page
        .getByRole("button", { name: /^Home/ })
        .first()
        .click({ timeout: 60_000 });

      // A row's actions show on hover.
      const heroRow = page.getByRole("button", { name: /^HeroSlideShow/ });
      await heroRow.hover();
      await heroRow
        .getByRole("button", { name: "Section actions", exact: true })
        .click();
      const copySection = page.getByRole("menuitem", { name: "Copy link" });
      await expect(copySection).toBeVisible();
      await page.screenshot({
        path: testInfo.outputPath("content-link-menu.png"),
      });
      await copySection.click();
      await expect(page.getByText("Link copied")).toBeVisible();

      await heroRow.click();
      const headline = page.locator('[data-field-path="headline"]');
      await headline.hover();
      const copyField = headline.getByRole("button", {
        name: "Copy link to this field",
      });
      await expect(copyField).toBeVisible();
      await page.screenshot({
        path: testInfo.outputPath("content-link-copy.png"),
      });
      await copyField.click();

      const [sectionLink, fieldLink] = (await copied()).map((href) => {
        const url = new URL(href);
        return {
          path: url.pathname,
          search: Object.fromEntries(url.searchParams),
        };
      });
      expect(sectionLink).toEqual({
        path: contentPath,
        search: { contentPageId: "home", contentSection: "1" },
      });
      expect(fieldLink).toEqual({
        path: contentPath,
        search: {
          contentPageId: "home",
          contentSection: "1",
          contentField: "headline",
        },
      });
    } finally {
      await site.close();
    }
  });
});

const SINGLETON_TYPE = "site/content/AccountSettings.ts";
const PAGE_TYPE = "page";

/** A v8 schema: definitions keyed by the base64 of their manifest key. */
const hostedSchema = {
  blocksMajor: 8,
  manifest: {
    blocks: {
      pages: { [PAGE_TYPE]: { $ref: `#/definitions/${btoa(PAGE_TYPE)}` } },
      content: {
        [SINGLETON_TYPE]: { $ref: `#/definitions/${btoa(SINGLETON_TYPE)}` },
      },
    },
  },
  schema: {
    definitions: {
      [btoa(PAGE_TYPE)]: {
        type: "object",
        properties: {
          __resolveType: { type: "string", enum: [PAGE_TYPE] },
          path: { type: "string" },
          name: { type: "string" },
          sections: { type: "array", items: {} },
        },
      },
      [btoa(SINGLETON_TYPE)]: {
        type: "object",
        title: "Account Settings",
        properties: {
          greeting: { type: "string", title: "Greeting" },
          orders: {
            type: "object",
            title: "Orders",
            properties: {
              title: { type: "string", title: "Title" },
              empty: { type: "string", title: "Empty state" },
            },
          },
          wishlist: {
            type: "object",
            title: "Wishlist",
            properties: {
              title: { type: "string", title: "Title" },
              empty: { type: "string", title: "Empty state" },
              share: {
                type: "object",
                title: "Share",
                properties: {
                  label: { type: "string", title: "Label" },
                  hint: { type: "string", title: "Hint" },
                },
              },
            },
          },
        },
      },
    },
  },
};

/** A hosted v8 site with a page and one singleton, and a chat on its draft. */
async function createHostedProject(api: APIRequestContext, orgSlug: string) {
  const site = uniqueOwner();
  const project = await createFastPreviewProject(api, orgSlug, {
    owner: site,
    repo: "site",
    siteSlug: site,
    connectionUrl: "http://127.0.0.1:1/unused",
  });
  await setBlocksV8Site(api, orgSlug, project.vmcpId, true);
  expect(
    (await api.put(`/api/cms/${site}/schema`, { data: hostedSchema })).ok(),
  ).toBe(true);
  expect(
    (
      await api.post(`/api/cms/${site}/drafts`, { data: { name: "draft" } })
    ).ok(),
  ).toBe(true);
  const applied = await api.post(`/api/cms/${site}/drafts/draft/rpc`, {
    data: {
      jsonrpc: "2.0",
      id: 1,
      method: "blocks.apply",
      params: {
        set: {
          home: {
            __resolveType: PAGE_TYPE,
            path: "/",
            name: "Home",
            sections: [],
          },
          [SINGLETON]: {
            __resolveType: SINGLETON_TYPE,
            greeting: "Hello again",
            orders: { title: "Your orders", empty: "No orders yet" },
            wishlist: {
              title: "Your wishlist",
              empty: "Nothing saved yet",
              share: { label: "Share", hint: "Send your list to a friend" },
            },
          },
        },
        ifMatch: { home: null, [SINGLETON]: null },
      },
    },
  });
  expect(applied.ok()).toBe(true);
  expect((await applied.json()).error).toBeUndefined();
  const { item: thread } = await callSelfMcpTool<{
    item: { id: string; branch: string };
  }>(api, orgSlug, "COLLECTION_THREADS_CREATE", {
    data: { virtual_mcp_id: project.vmcpId, branch: "draft" },
  });
  return {
    contentPath: `/${orgSlug}/projects/${project.vmcpId}/site-editor/content`,
    // The chat on the seeded draft (a link names none; the test picks one).
    session: `thread=${thread.id}&sidepanel=false`,
  };
}

test.describe("Content links to a saved block (hosted v8)", () => {
  test.setTimeout(120_000);

  test("a link opens a singleton's form on a nested group field, outlined", async ({
    authedPage: { page, orgSlug },
  }, testInfo) => {
    page.setDefaultTimeout(15_000);
    await page.setViewportSize({ width: 1440, height: 720 });
    const { contentPath, session } = await createHostedProject(
      page.request,
      orgSlug,
    );
    await page.goto(
      `${contentPath}?contentItem=${SINGLETON}&contentField=${SINGLETON_FIELD}&${session}`,
    );

    const field = page.locator(`[data-field-path="${SINGLETON_FIELD}"]`);
    await expect(field).toBeVisible({ timeout: 60_000 });
    await expect(page.locator(`[id="${SINGLETON_FIELD}"]`)).toHaveValue(
      "Send your list to a friend",
    );
    await expect(field).toHaveClass(/ring-4/);
    await expect(field).toBeInViewport();
    await page.screenshot({
      path: testInfo.outputPath("content-link-singleton-opened.png"),
    });
    await expect(field).not.toHaveClass(/ring-4/, { timeout: 5_000 });
  });

  test("a link to a block key no type holds stays on the content list", async ({
    authedPage: { page, orgSlug },
  }) => {
    page.setDefaultTimeout(15_000);
    const { contentPath, session } = await createHostedProject(
      page.request,
      orgSlug,
    );
    await page.goto(
      `${contentPath}?contentItem=missing-block&contentField=greeting&${session}`,
    );
    const panel = page.getByTestId("main-panel");
    await expect(
      panel.getByRole("button", { name: /Account Settings/ }).first(),
    ).toBeVisible({ timeout: 60_000 });
    await expect(page.locator('[data-field-path="greeting"]')).toHaveCount(0);
  });

  test("copies links to a singleton and to one of its fields", async ({
    authedPage: { page, orgSlug },
  }, testInfo) => {
    page.setDefaultTimeout(15_000);
    await page.setViewportSize({ width: 1440, height: 900 });
    const copied = await captureClipboard(page);
    const { contentPath, session } = await createHostedProject(
      page.request,
      orgSlug,
    );
    await page.goto(`${contentPath}?${session}`);
    await page
      .getByTestId("main-panel")
      .getByRole("button", { name: /Account Settings/ })
      .first()
      .click({ timeout: 60_000 });

    const greeting = page.locator('[data-field-path="greeting"]');
    await greeting.hover();
    const copyField = greeting.getByRole("button", {
      name: "Copy link to this field",
    });
    await expect(copyField).toBeVisible();
    await page.screenshot({
      path: testInfo.outputPath("content-link-singleton-copy.png"),
    });
    await copyField.click();
    await expect(page.getByText("Link copied")).toBeVisible();
    await page.getByRole("button", { name: "Copy link", exact: true }).click();

    const [fieldLink, blockLink] = (await copied()).map((href) => {
      const url = new URL(href);
      return {
        path: url.pathname,
        search: Object.fromEntries(url.searchParams),
      };
    });
    // No thread: whoever opens the link gets their own draft session.
    expect(fieldLink).toEqual({
      path: contentPath,
      search: { contentItem: SINGLETON, contentField: "greeting" },
    });
    expect(blockLink).toEqual({
      path: contentPath,
      search: { contentItem: SINGLETON },
    });
  });
});
