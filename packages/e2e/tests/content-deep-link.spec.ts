/**
 * Content links: a URL that opens the Content tab on a page, one of its
 * sections and a field nested inside it (here inside an array item and an
 * object group), scrolled into view and outlined; and the editor's "copy link"
 * that produces it.
 *
 * The repo (manifest + blocks) comes from the local Git Data stub and the site
 * from `startPreviewSite`.
 */

import type { APIRequestContext, Page } from "@playwright/test";
import {
  createFastPreviewProject,
  seedStubRepo,
  uniqueOwner,
} from "../fixtures/fast-preview";
import { startPreviewSite } from "../fixtures/preview-site";
import { expect, test } from "../fixtures/test";

const FIELD = "slides.2.cta.label";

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
