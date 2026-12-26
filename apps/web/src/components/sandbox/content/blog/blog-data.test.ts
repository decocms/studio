import { describe, expect, test } from "bun:test";
import {
  blockComponentName,
  blockPropChoices,
  blocksPostStatus,
  buildBlogBlock,
  DEFAULT_SCHEDULE_HOUR,
  defaultScheduledDatetime,
  blogBlockTypeFor,
  customBlogSectionPaths,
  blocksForFormat,
  discoverBlogBlockTypes,
  BLOG_KINDS,
  emptyBlogPayload,
  POST_STATUSES,
  isBlogPostBlockResolveType,
  KNOWN_BLOG_BLOCK_EXAMPLES,
  listPostsWithMeta,
  missingPostFields,
  canDeletePost,
  postStatus,
  relationPickerState,
  removeCategoryFromPost,
  duplicateTitleKeys,
  hasDuplicateName,
  missingCategoryFields,
  renameCategoryOnPost,
  reparentCategory,
  extractBlockProse,
  filledBrandRules,
  normalizeBrandRules,
  normalizeTerms,
  filledTerms,
  selectBrandEvidence,
  setPostStatus,
  preparePostWrite,
  scanCampaigns,
  buildCampaignBlock,
  emptyCampaign,
  newCampaignKey,
  CAMPAIGN_KEY_PREFIX,
  CAMPAIGN_SEED_KEY_PREFIX,
  buildCampaignSeedBlock,
  scanCampaignSeeds,
  PLANNING_POST_KEY_PREFIX,
  emptyDraftPostPayload,
  blockExample,
  planningMeta,
  productSlotOf,
  rawBlockSchema,
  reconciledSchema,
  buildPlanningPostBlock,
  listAuthorRefs,
  listPlanningPosts,
  listAllPostPayloads,
  listAllPostsWithMeta,
  movePostToStatus,
  planningPostKey,
  livePostKey,
  postIdOfKey,
  buildGeneratedPostPayload,
  buildPostSections,
  citedSections,
  defaultFormatSections,
  missingBrandForGeneration,
  splitBlogContext,
  applyExtractResult,
  normalizeVoiceExamples,
  filledVoiceExamples,
  asBlock,
  brandBlockToSave,
  pickBlogFields,
  BRAND_FIELDS,
  CONTEXT_FIELDS,
  readBlogContext,
  contextForTools,
  BRAND_BLOCK_KEY,
  CONTEXT_BLOCK_KEY,
  postStructures,
  sectionResolveTypes,
  maskSlugInput,
  scanBlogEntries,
  slugifyTitle,
  uniqueCategorySlug,
  uniqueSlug,
  uniquePostSlug,
  unknownCitations,
  linkifyCitations,
} from "./blog-data";
import { BRAND_EVIDENCE_MAX_BLOCKS } from "@decocms/shared/blog-brand-evidence";
import type { LiveMeta } from "@/components/sections-editor/resolve-schema";

/** Build a decofile keyed by post block id, from `{ slug → payload }`. */
function decofileWithPosts(
  posts: Record<string, Record<string, unknown>>,
): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const [key, payload] of Object.entries(posts)) {
    out[key] = buildBlogBlock(key, "posts", payload);
  }
  return out;
}

function metaWith(resolveTypes: string[]): LiveMeta {
  const group: Record<string, { $ref?: string }> = {};
  for (const rt of resolveTypes) group[rt] = {};
  return {
    manifest: { blocks: { sections: group } },
    schema: {},
  };
}

/** Build a LiveMeta where each resolveType points at a $ref with explicit
 *  schema metadata (title/description/icon). Mirrors how `@title` / `@icon`
 *  JSDoc on a section flows through the manifest in production. */
function metaWithSchemas(
  entries: Array<{
    resolveType: string;
    title?: string;
    description?: string;
    icon?: string;
  }>,
): LiveMeta {
  const group: Record<string, { $ref?: string }> = {};
  const definitions: Record<string, Record<string, unknown>> = {};
  for (const { resolveType, ...md } of entries) {
    const refKey = `Def_${Object.keys(definitions).length}`;
    group[resolveType] = { $ref: `#/definitions/${refKey}` };
    definitions[refKey] = md;
  }
  return {
    manifest: { blocks: { sections: group } },
    schema: { definitions },
  };
}

describe("blockComponentName", () => {
  test("extracts from standard blog block paths", () => {
    expect(blockComponentName("blog/sections/blocks/Paragraph.tsx")).toBe(
      "Paragraph",
    );
  });

  test("extracts from site-specific blog block paths", () => {
    expect(blockComponentName("site/sections/Blog/Post/Paragraph.tsx")).toBe(
      "Paragraph",
    );
    expect(blockComponentName("site/sections/Blog/Post/ProductCard.tsx")).toBe(
      "ProductCard",
    );
  });

  test("strips .ts and .jsx extensions", () => {
    expect(blockComponentName("blog/sections/blocks/Code.ts")).toBe("Code");
    expect(blockComponentName("blog/sections/blocks/Video.jsx")).toBe("Video");
  });
});

describe("discoverBlogBlockTypes", () => {
  test("picks up site/sections/Blog/Post/* blocks (Deno site convention)", () => {
    const out = discoverBlogBlockTypes(
      metaWith([
        "site/sections/Blog/Post/CustomParagraph.tsx",
        "site/sections/Header.tsx",
      ]),
    );
    expect(out.map((b) => b.resolveType)).toEqual([
      "site/sections/Blog/Post/CustomParagraph.tsx",
    ]);
  });

  test("picks up deco-cms/blog app blocks", () => {
    const out = discoverBlogBlockTypes(
      metaWith(["blog/sections/blocks/Paragraph.tsx"]),
    );
    expect(out.map((b) => b.resolveType)).toEqual([
      "blog/sections/blocks/Paragraph.tsx",
    ]);
  });

  test("dedupes and sorts by title", () => {
    const out = discoverBlogBlockTypes(
      metaWith([
        "site/sections/Blog/Post/Zeta.tsx",
        "blog/sections/blocks/Alpha.tsx",
        "site/sections/Blog/Post/Zeta.tsx",
      ]),
    );
    expect(out.map((b) => b.title)).toEqual(["Alpha", "Zeta"]);
  });

  test("hideDefaults drops the app built-ins and keeps the site's own", () => {
    const out = discoverBlogBlockTypes(
      metaWith([
        "blog/sections/blocks/Paragraph.tsx",
        "site/sections/Blog/Post/Paragraph.tsx",
        "blog/sections/blocks/Quote.tsx",
      ]),
      { hideDefaults: true },
    );
    expect(out.map((b) => b.resolveType)).toEqual([
      "site/sections/Blog/Post/Paragraph.tsx",
    ]);
  });

  test("hideDefaults can leave no block eligible at all", () => {
    expect(
      discoverBlogBlockTypes(metaWith(["blog/sections/blocks/Paragraph.tsx"]), {
        hideDefaults: true,
      }),
    ).toEqual([]);
  });

  test("tags source as 'app' for blog/sections/blocks and 'site' otherwise", () => {
    const out = discoverBlogBlockTypes(
      metaWith([
        "blog/sections/blocks/Paragraph.tsx",
        "site/sections/Blog/Post/Paragraph.tsx",
      ]),
    );
    const bySource = Object.fromEntries(
      out.map((b) => [b.resolveType, b.source]),
    );
    expect(bySource["blog/sections/blocks/Paragraph.tsx"]).toBe("app");
    expect(bySource["site/sections/Blog/Post/Paragraph.tsx"]).toBe("site");
  });

  test("known component names get catalog defaults (title, description, icon)", () => {
    const paragraph = discoverBlogBlockTypes(
      metaWith(["site/sections/Blog/Post/Paragraph.tsx"]),
    )[0]!;
    expect(paragraph.title).toBe("Paragraph");
    expect(paragraph.description).toBe("Rich text content");
    expect(paragraph.iconName).toBe("Pilcrow01");
  });

  test("unknown component names are humanized, with a fallback icon and no description", () => {
    const custom = discoverBlogBlockTypes(
      metaWith(["site/sections/Blog/Post/MyWeirdBlock.tsx"]),
    )[0]!;
    // The picker shows this to a person, so the class name is not the label.
    expect(custom.title).toBe("My weird block");
    expect(custom.description).toBeUndefined();
    expect(custom.iconName).toBe("Box");
  });

  test("app blocks: catalog wins over schema title/description/icon", () => {
    const block = discoverBlogBlockTypes(
      metaWithSchemas([
        {
          resolveType: "blog/sections/blocks/BlockImage.tsx",
          title: "BlockImage",
          description: "raw schema description",
          icon: "SomeOtherIcon",
        },
      ]),
    )[0]!;
    expect(block.title).toBe("Image");
    expect(block.description).toBe("Image with optional caption");
    expect(block.iconName).toBe("Image01");
  });

  test("site blocks: @title and @description from schema win over catalog", () => {
    const block = discoverBlogBlockTypes(
      metaWithSchemas([
        {
          resolveType: "site/sections/Blog/Post/Paragraph.tsx",
          title: "My fancy paragraph",
          description: "Custom description from the site",
        },
      ]),
    )[0]!;
    expect(block.title).toBe("My fancy paragraph");
    expect(block.description).toBe("Custom description from the site");
  });

  test("site blocks: @icon as URL is exposed as iconUrl, not iconName", () => {
    const out = discoverBlogBlockTypes(
      metaWithSchemas([
        {
          resolveType: "site/sections/Blog/Post/CustomA.tsx",
          icon: "https://example.com/icon.svg",
        },
        {
          resolveType: "site/sections/Blog/Post/CustomB.tsx",
          icon: "data:image/svg+xml;base64,PHN2Zy8+",
        },
        {
          resolveType: "site/sections/Blog/Post/CustomC.tsx",
          icon: "/static/icon.png",
        },
      ]),
    );
    expect(out.map((b) => b.iconUrl)).toEqual([
      "https://example.com/icon.svg",
      "data:image/svg+xml;base64,PHN2Zy8+",
      "/static/icon.png",
    ]);
  });

  test("customPaths opens another app's sections under those folders", () => {
    const out = discoverBlogBlockTypes(
      metaWith([
        "acme-ui/sections/Blog/Hero.tsx",
        "acme-ui/sections/Blog/Post/Gallery.tsx",
        "acme-ui/sections/Blogger/Card.tsx",
        "acme-ui/sections/Header.tsx",
        "site/sections/Blog/Post/Paragraph.tsx",
      ]),
      { customPaths: ["acme-ui/sections/blog"] },
    );
    expect(out.map((b) => b.resolveType).sort()).toEqual([
      "acme-ui/sections/Blog/Hero.tsx",
      "acme-ui/sections/Blog/Post/Gallery.tsx",
      "site/sections/Blog/Post/Paragraph.tsx",
    ]);
  });

  test("customPaths as the blog app stores them, any case, or one section's own path", () => {
    const decofile = {
      "deco-blog": {
        __resolveType: "site/apps/deco/blog.ts",
        customSectionPaths: [
          "ACME-UI/Sections/BLOG/",
          "acme-ui/sections/Cta.tsx",
        ],
      },
    };
    const out = discoverBlogBlockTypes(
      metaWith(["acme-ui/sections/Blog/Hero.tsx", "acme-ui/sections/Cta.tsx"]),
      { customPaths: customBlogSectionPaths(decofile) },
    );
    expect(out.map((b) => b.resolveType).sort()).toEqual([
      "acme-ui/sections/Blog/Hero.tsx",
      "acme-ui/sections/Cta.tsx",
    ]);
  });

  test("customPaths skips the sections every picker hides", () => {
    const out = discoverBlogBlockTypes(
      metaWith([
        "website/sections/Rendering/Lazy.tsx",
        "website/sections/Rendering/SingleDeferred.tsx",
        "site/sections/Theme/Theme.tsx",
        "site/sections/Blog/HeroPreview.tsx",
        "site/sections/Blog/Hero.tsx",
      ]),
      { customPaths: ["website", "site"] },
    );
    expect(out.map((b) => b.resolveType)).toEqual([
      "site/sections/Blog/Hero.tsx",
    ]);
  });

  test("customPaths only opens sections, never the app's loaders or actions", () => {
    const out = discoverBlogBlockTypes(
      {
        manifest: {
          blocks: {
            sections: { "acme-ui/sections/Hero.tsx": {} },
            loaders: { "acme-ui/loaders/products.ts": {} },
            actions: { "acme-ui/actions/subscribe.ts": {} },
          },
        },
        schema: {},
      },
      { customPaths: ["acme-ui"] },
    );
    expect(out.map((b) => b.resolveType)).toEqual([
      "acme-ui/sections/Hero.tsx",
    ]);
  });

  test("customPaths blocks are custom: kept by hideDefaults, labelled by their schema", () => {
    const out = discoverBlogBlockTypes(
      metaWithSchemas([
        { resolveType: "blog/sections/blocks/Heading.tsx" },
        {
          resolveType: "acme-ui/sections/Blog/Heading.tsx",
          title: "Acme heading",
          description: "Heading in the brand's type scale",
        },
      ]),
      { hideDefaults: true, customPaths: ["acme-ui/sections/blog"] },
    );
    expect(out).toEqual([
      {
        resolveType: "acme-ui/sections/Blog/Heading.tsx",
        title: "Acme heading",
        description: "Heading in the brand's type scale",
        iconName: "HeadingSquare",
        iconUrl: undefined,
        source: "site",
      },
    ]);
  });

  test("a custom-path block named like a built-in looks like it when its schema says nothing", () => {
    const block = discoverBlogBlockTypes(
      metaWith(["acme-ui/sections/Blog/Paragraph.tsx"]),
      {
        customPaths: ["acme-ui/sections/blog"],
      },
    )[0]!;
    expect(block).toMatchObject({
      title: "Paragraph",
      description: "Rich text content",
      iconName: "Pilcrow01",
      source: "site",
    });
  });

  test("hideDefaults hides every blog app block, even one a custom path covers", () => {
    const out = discoverBlogBlockTypes(
      metaWith([
        "blog/sections/Template.tsx",
        "blog/sections/blocks/Paragraph.tsx",
        "acme-ui/sections/Blog/Hero.tsx",
      ]),
      { hideDefaults: true, customPaths: ["blog", "acme-ui/sections/blog"] },
    );
    expect(out.map((b) => b.resolveType)).toEqual([
      "acme-ui/sections/Blog/Hero.tsx",
    ]);
  });

  test("a block under both a built-in prefix and a custom path is listed once", () => {
    const out = discoverBlogBlockTypes(
      metaWith(["site/sections/Blog/Post/Paragraph.tsx"]),
      {
        customPaths: ["site/sections/blog"],
      },
    );
    expect(out.map((b) => b.resolveType)).toEqual([
      "site/sections/Blog/Post/Paragraph.tsx",
    ]);
  });

  test("site blocks: @icon as plain string is treated as untitled icon name", () => {
    const block = discoverBlogBlockTypes(
      metaWithSchemas([
        {
          resolveType: "site/sections/Blog/Post/CustomD.tsx",
          icon: "Star01",
        },
      ]),
    )[0]!;
    expect(block.iconName).toBe("Star01");
    expect(block.iconUrl).toBeUndefined();
  });
});

describe("isBlogPostBlockResolveType", () => {
  test("custom-path sections get the built-in editors by file name", () => {
    const paragraph = "acme-ui/sections/Blog/Paragraph.tsx";
    expect(isBlogPostBlockResolveType(paragraph)).toBe(false);
    expect(
      isBlogPostBlockResolveType(paragraph, ["acme-ui/sections/blog"]),
    ).toBe(true);
    expect(
      isBlogPostBlockResolveType("acme-ui/sections/Blogger/Paragraph.tsx", [
        "acme-ui/sections/blog",
      ]),
    ).toBe(false);
  });

  test("the built-in prefixes need no custom path", () => {
    expect(
      isBlogPostBlockResolveType("blog/sections/blocks/Paragraph.tsx"),
    ).toBe(true);
    expect(
      isBlogPostBlockResolveType("site/sections/Blog/Post/Paragraph.tsx"),
    ).toBe(true);
  });
});

describe("blogBlockTypeFor", () => {
  test("names a block from its resolveType alone (the generic editor's header)", () => {
    const block = blogBlockTypeFor(
      "site/sections/Blog/Post/Promo.tsx",
      metaWithSchemas([
        {
          resolveType: "site/sections/Blog/Post/Promo.tsx",
          title: "Promo banner",
          description: "A banner with a call to action",
          icon: "Star01",
        },
      ]),
    );
    expect(block).toEqual({
      resolveType: "site/sections/Blog/Post/Promo.tsx",
      title: "Promo banner",
      description: "A banner with a call to action",
      iconName: "Star01",
      iconUrl: undefined,
      source: "site",
    });
  });

  test("falls back to the humanized component name when the schema says nothing", () => {
    const block = blogBlockTypeFor(
      "site/sections/Blog/Post/MyWeirdBlock.tsx",
      metaWith(["site/sections/Blog/Post/MyWeirdBlock.tsx"]),
    );
    expect(block.title).toBe("My weird block");
    expect(block.iconName).toBe("Box");
  });

  test("agrees with the inserter for the same block", () => {
    const meta = metaWithSchemas([
      {
        resolveType: "site/sections/Blog/Post/Promo.tsx",
        title: "Promo banner",
      },
    ]);
    expect(blogBlockTypeFor("site/sections/Blog/Post/Promo.tsx", meta)).toEqual(
      discoverBlogBlockTypes(meta)[0]!,
    );
  });

  test("only the blog app's own blocks are 'app'; a stored block from any other app is 'site'", () => {
    const meta = metaWith([]);
    expect(
      blogBlockTypeFor("blog/sections/blocks/Quote.tsx", meta).source,
    ).toBe("app");
    expect(blogBlockTypeFor("blog/sections/Template.tsx", meta).source).toBe(
      "app",
    );
    expect(
      blogBlockTypeFor("acme-ui/sections/ProductShelf.tsx", meta).source,
    ).toBe("site");
  });
});

describe("customBlogSectionPaths", () => {
  const blogApp = (customSectionPaths: unknown) => ({
    "deco-blog": {
      __resolveType: "site/apps/deco/blog.ts",
      customSectionPaths,
    },
  });

  test("reads the blog app block's folders, lowercased", () => {
    expect(
      customBlogSectionPaths(
        blogApp(["acme-ui/sections/Blog", "shared-ui/sections/Post"]),
      ),
    ).toEqual(["acme-ui/sections/blog", "shared-ui/sections/post"]);
  });

  test("is empty without a blog app block or with the prop unset", () => {
    expect(customBlogSectionPaths({})).toEqual([]);
    expect(customBlogSectionPaths(blogApp(undefined))).toEqual([]);
    expect(
      customBlogSectionPaths({
        "deco-blog": { __resolveType: "site/apps/deco/blog.ts" },
      }),
    ).toEqual([]);
  });

  test("ignores a value that is not a list of strings", () => {
    expect(customBlogSectionPaths(blogApp("acme-ui/sections/Blog"))).toEqual(
      [],
    );
    expect(
      customBlogSectionPaths(blogApp({ 0: "acme-ui/sections/Blog" })),
    ).toEqual([]);
    expect(
      customBlogSectionPaths(blogApp(["acme-ui/sections/Blog", 42])),
    ).toEqual([]);
  });

  test("drops blank entries, trims slashes and dedupes regardless of case", () => {
    expect(
      customBlogSectionPaths(
        blogApp([
          "",
          "   ",
          "/",
          " acme-ui/sections/Blog/ ",
          "/acme-ui/sections/blog",
          "ACME-UI/sections/Blog//",
        ]),
      ),
    ).toEqual(["acme-ui/sections/blog"]);
  });

  test("keeps a relative path as written, so it matches nothing", () => {
    expect(customBlogSectionPaths(blogApp(["./sections/Blog"]))).toEqual([
      "./sections/blog",
    ]);
  });

  test("ignores the same prop on blocks that are not the blog app", () => {
    expect(
      customBlogSectionPaths({
        "other-app": {
          __resolveType: "site/apps/deco/website.ts",
          customSectionPaths: ["acme-ui/sections/Blog"],
        },
        "collections/blog/posts/a": {
          __resolveType: "site/apps/deco/blog.ts",
          customSectionPaths: ["acme-ui/sections/Blog"],
        },
      }),
    ).toEqual([]);
  });
});

describe("listAuthorRefs", () => {
  const decofile = {
    "collections/blog/authors/ana": {
      __resolveType: "blog/loaders/Author.ts",
      author: {
        name: "Ana",
        email: "ana@marca.com",
        jobTitle: "Editora",
        url: "https://ana.example.com",
      },
    },
    "collections/blog/authors/sem-email": {
      __resolveType: "blog/loaders/Author.ts",
      author: { name: "Sem email", email: "" },
    },
  };

  test("carries the whole record, not just the identity", () => {
    expect(listAuthorRefs(decofile)).toEqual([
      {
        name: "Ana",
        email: "ana@marca.com",
        jobTitle: "Editora",
        url: "https://ana.example.com",
      },
    ]);
  });
});

describe("listPostsWithMeta", () => {
  test("reports each post's status for the list filter", () => {
    const decofile = decofileWithPosts({
      "collections/blog/posts/a": { title: "Live", status: "published" },
      "collections/blog/posts/b": { title: "Draft", status: "draft" },
      "collections/blog/posts/c": { title: "Legacy" },
      "collections/blog/posts/d": { title: "Planned", status: "scheduled" },
    });
    // Keyed by title so the assertion doesn't encode the list's own ordering.
    expect(
      Object.fromEntries(
        listPostsWithMeta(decofile).map((p) => [p.title, p.status]),
      ),
    ).toEqual({
      Live: "published",
      Draft: "draft",
      Legacy: "published",
      Planned: "scheduled",
    });
  });

  test("extracts title, slug, date, category slugs and author emails", () => {
    const decofile = decofileWithPosts({
      "collections/blog/posts/a": {
        title: "Hello",
        slug: "hello",
        date: "2024-01-02",
        categories: [{ name: "News", slug: "news" }],
        authors: [{ name: "Ada", email: "ada@x.com" }],
      },
    });
    expect(listPostsWithMeta(decofile)).toEqual([
      {
        key: "collections/blog/posts/a",
        duplicateTitle: false,
        title: "Hello",
        slug: "hello",
        date: "2024-01-02",
        // no `scheduledDatetime` on this fixture — the post isn't scheduled
        scheduledDatetime: "",
        categorySlugs: ["news"],
        authorEmails: ["ada@x.com"],
        // no excerpt or cover image on this fixture
        missing: ["excerpt", "image"],
        // no `status` on this fixture — posts predating the field are published
        status: "published",
        form: "live",
      },
    ]);
  });

  test("tolerates plain-string categories/authors and falls back to Untitled", () => {
    const decofile = decofileWithPosts({
      "collections/blog/posts/a": {
        categories: ["news", "tips"],
        authors: ["ada@x.com"],
      },
    });
    const [meta] = listPostsWithMeta(decofile);
    expect(meta!.title).toBe("Untitled post");
    expect(meta!.categorySlugs).toEqual(["news", "tips"]);
    expect(meta!.authorEmails).toEqual(["ada@x.com"]);
  });

  test("drops malformed refs without slug/email", () => {
    const decofile = decofileWithPosts({
      "collections/blog/posts/a": {
        title: "P",
        categories: [{ name: "No slug" }, { name: "News", slug: "news" }],
        authors: [{ name: "No email" }],
      },
    });
    const [meta] = listPostsWithMeta(decofile);
    expect(meta!.categorySlugs).toEqual(["news"]);
    expect(meta!.authorEmails).toEqual([]);
  });

  test("ignores non-post blocks", () => {
    const decofile = {
      ...decofileWithPosts({
        "collections/blog/posts/a": { title: "P", slug: "p" },
      }),
      "collections/blog/categories/c": buildBlogBlock(
        "collections/blog/categories/c",
        "categories",
        { name: "News", slug: "news" },
      ),
    };
    expect(listPostsWithMeta(decofile).map((p) => p.key)).toEqual([
      "collections/blog/posts/a",
    ]);
  });
});

describe("missingPostFields", () => {
  test("returns empty for a complete post", () => {
    expect(
      missingPostFields({
        title: "Hello",
        slug: "hello",
        categories: [{ name: "News", slug: "news" }],
        excerpt: "A short summary.",
        image: "https://cdn/cover.jpg",
      }),
    ).toEqual([]);
  });

  test("lists every missing required field in order", () => {
    expect(missingPostFields({})).toEqual([
      "title",
      "slug",
      "category",
      "excerpt",
      "image",
    ]);
  });

  test("treats whitespace-only strings as missing", () => {
    expect(
      missingPostFields({
        title: "   ",
        slug: "hello",
        categories: [{ slug: "news" }],
        excerpt: "\n\t ",
        image: "https://cdn/cover.jpg",
      }),
    ).toEqual(["title", "excerpt"]);
  });

  test("needs at least one category with a slug", () => {
    expect(
      missingPostFields({
        title: "T",
        slug: "s",
        categories: [{ name: "No slug" }],
        excerpt: "e",
        image: "https://cdn/cover.jpg",
      }),
    ).toEqual(["category"]);
  });

  test("requires a cover image", () => {
    expect(
      missingPostFields({
        title: "T",
        slug: "s",
        categories: ["news"],
        excerpt: "e",
      }),
    ).toEqual(["image"]);
  });

  test("accepts plain-string categories", () => {
    expect(
      missingPostFields({
        title: "T",
        slug: "s",
        categories: ["news"],
        excerpt: "e",
        image: "https://cdn/cover.jpg",
      }),
    ).toEqual([]);
  });
});

const COMPLETE_POST = {
  title: "Hello",
  slug: "hello",
  categories: ["news"],
  excerpt: "A short summary.",
  image: "https://cdn/cover.jpg",
};

describe("blocksPostStatus", () => {
  test("blocks an incomplete post from being published", () => {
    expect(blocksPostStatus({ status: "draft" }, "published")).toBe(true);
  });

  test("blocks scheduling an incomplete post — a live date needs a live post", () => {
    expect(blocksPostStatus({ status: "awaiting_review" }, "scheduled")).toBe(
      true,
    );
    expect(blocksPostStatus({ status: "published" }, "scheduled")).toBe(true);
  });

  test("lets a complete post be scheduled", () => {
    expect(blocksPostStatus({ ...COMPLETE_POST }, "scheduled")).toBe(false);
  });

  test("never blocks pulling a post back to review", () => {
    expect(blocksPostStatus({ status: "published" }, "awaiting_review")).toBe(
      false,
    );
    expect(blocksPostStatus({ status: "scheduled" }, "awaiting_review")).toBe(
      false,
    );
  });

  test("never blocks archiving — archived is not a live state", () => {
    expect(blocksPostStatus({ status: "published" }, "archived")).toBe(false);
    expect(blocksPostStatus({ status: "draft" }, "archived")).toBe(false);
  });

  test("does not block the state the post is already in", () => {
    expect(blocksPostStatus({ status: "published" }, "published")).toBe(false);
  });

  test("allows a complete post to be published", () => {
    expect(
      blocksPostStatus({ status: "draft", ...COMPLETE_POST }, "published"),
    ).toBe(false);
  });
});

describe("postStatus", () => {
  test("reads an unset, empty or non-string status as published", () => {
    expect(postStatus({})).toBe("published");
    expect(postStatus({ status: "" })).toBe("published");
    expect(postStatus({ status: null })).toBe("published");
    expect(postStatus({ status: 1 })).toBe("published");
  });

  test("is case- and whitespace-sensitive: an inexact value is unrecognized", () => {
    expect(postStatus({ status: "Published" })).toBe("awaiting_review");
    expect(postStatus({ status: " published " })).toBe("awaiting_review");
    expect(postStatus({ status: " scheduled " })).toBe("awaiting_review");
  });

  // Every value must round-trip: this is the blog app's own PostStatus union.
  test("reads the six lifecycle states", () => {
    expect(postStatus({ status: "draft" })).toBe("draft");
    expect(postStatus({ status: "generating" })).toBe("generating");
    expect(postStatus({ status: "awaiting_review" })).toBe("awaiting_review");
    expect(postStatus({ status: "scheduled" })).toBe("scheduled");
    expect(postStatus({ status: "published" })).toBe("published");
    expect(postStatus({ status: "archived" })).toBe("archived");
  });

  test("reads the legacy Studio-only names as their app equivalents", () => {
    expect(postStatus({ status: "idea" })).toBe("draft");
    expect(postStatus({ status: "in_review" })).toBe("awaiting_review");
  });

  test("reads an unrecognized status as awaiting_review, never live", () => {
    expect(postStatus({ status: "nonsense" })).toBe("awaiting_review");
  });

  test("reads scheduled from the status alone, with no datetime", () => {
    expect(postStatus({ status: "scheduled" })).toBe("scheduled");
  });
});

describe("defaultScheduledDatetime", () => {
  test("offers the configured hour tomorrow, local time", () => {
    const iso = defaultScheduledDatetime(new Date(2026, 7, 21, 15, 30));
    const parsed = new Date(iso);
    expect(parsed.getDate()).toBe(22);
    expect(parsed.getMonth()).toBe(7);
    expect(parsed.getHours()).toBe(DEFAULT_SCHEDULE_HOUR);
  });

  test("rolls over month and year boundaries", () => {
    const parsed = new Date(defaultScheduledDatetime(new Date(2026, 11, 31)));
    expect(parsed.getFullYear()).toBe(2027);
    expect(parsed.getMonth()).toBe(0);
    expect(parsed.getDate()).toBe(1);
  });
});

describe("setPostStatus", () => {
  const now = new Date(2026, 7, 21, 15, 30);

  test("seeds a go-live instant when scheduling without one", () => {
    const next = setPostStatus({ ...COMPLETE_POST }, "scheduled", now);
    expect(next.status).toBe("scheduled");
    expect(new Date(next.scheduledDatetime as string).getDate()).toBe(22);
  });

  test("keeps an instant the post already carries", () => {
    const existing = new Date(2026, 8, 2, 10).toISOString();
    const next = setPostStatus(
      { ...COMPLETE_POST, scheduledDatetime: existing },
      "scheduled",
      now,
    );
    expect(next.scheduledDatetime).toBe(existing);
  });

  test("replaces an unparseable instant instead of keeping it", () => {
    const next = setPostStatus(
      { scheduledDatetime: "whenever" },
      "scheduled",
      now,
    );
    expect(new Date(next.scheduledDatetime as string).getDate()).toBe(22);
  });

  test("clears the instant when leaving scheduled for review", () => {
    const next = setPostStatus(
      { status: "scheduled", scheduledDatetime: new Date().toISOString() },
      "awaiting_review",
      now,
    );
    expect(next.status).toBe("awaiting_review");
    expect(next.scheduledDatetime).toBe("");
  });

  test("clears the instant when leaving scheduled for published", () => {
    const next = setPostStatus(
      { status: "scheduled", scheduledDatetime: new Date().toISOString() },
      "published",
      now,
    );
    expect(next.status).toBe("published");
    expect(next.scheduledDatetime).toBe("");
  });

  test("never mutates the payload it is given", () => {
    const payload = { status: "draft", title: "Hello" };
    setPostStatus(payload, "scheduled", now);
    expect(payload).toEqual({ status: "draft", title: "Hello" });
  });
});

describe("scanCampaigns", () => {
  const key = `${CAMPAIGN_KEY_PREFIX}a`;

  test("reads a full campaign back", () => {
    const [campaign] = scanCampaigns({
      [key]: buildCampaignBlock(key, {
        name: "Black Friday 2026",
        seedKey: "blog-manager/campaign-seeds/s1",
        status: "active",
        period: { start: "2026-11-20", end: "2026-11-30" },
        trigger: { type: "seasonal", note: "A semana inteira, não o dia." },
        intent: {
          objective: "conversion",
          targets: [
            {
              kind: "category",
              id: "climatizacao/ar-condicionado",
              name: "Ar condicionado",
              url: "https://loja.com/ar",
              description: "Split e janela",
            },
          ],
          products: [
            {
              id: "1234",
              name: "Split 12000 BTUs",
              url: "https://loja.com/ar/split-12000",
              images: ["https://loja.com/img/split.jpg"],
              category: "Ar condicionado",
              description: "Inverter, quente e frio.",
            },
          ],
          keywords: ["ar condicionado"],
        },
        guardrails: {
          avoidComplements: [{ name: "Preço", value: "Nunca no título" }],
          toneOverrides: "Mais urgência",
        },
        createdAt: "2026-01-01",
        updatedAt: "2026-01-02",
      }),
    });
    expect(campaign).toEqual({
      key,
      name: "Black Friday 2026",
      seedKey: "blog-manager/campaign-seeds/s1",
      status: "active",
      period: { start: "2026-11-20", end: "2026-11-30" },
      trigger: { type: "seasonal", note: "A semana inteira, não o dia." },
      intent: {
        objective: "conversion",
        targets: [
          {
            kind: "category",
            id: "climatizacao/ar-condicionado",
            name: "Ar condicionado",
            url: "https://loja.com/ar",
            description: "Split e janela",
          },
        ],
        products: [
          {
            id: "1234",
            name: "Split 12000 BTUs",
            url: "https://loja.com/ar/split-12000",
            images: ["https://loja.com/img/split.jpg"],
            category: "Ar condicionado",
            description: "Inverter, quente e frio.",
          },
        ],
        keywords: ["ar condicionado"],
      },
      guardrails: {
        avoidComplements: [{ name: "Preço", value: "Nunca no título" }],
        toneOverrides: "Mais urgência",
      },
      createdAt: "2026-01-01",
      updatedAt: "2026-01-02",
    });
  });

  test("a half-written campaign reads, because that is the normal case", () => {
    const [campaign] = scanCampaigns({ [key]: { campaignName: "Rascunho" } });
    expect(campaign?.name).toBe("Rascunho");
    expect(campaign?.status).toBe("draft");
    expect(campaign?.trigger.type).toBe("seasonal");
    expect(campaign?.intent.objective).toBe("awareness");
    expect(campaign?.period).toEqual({ start: null, end: null });
  });

  test("an unknown enum value reads as the default, never breaking the board", () => {
    const [campaign] = scanCampaigns({
      [key]: {
        status: "cancelled",
        trigger: { type: "vibes" },
        intent: { objective: "virality", targets: [{ kind: "sku", url: "u" }] },
      },
    });
    expect(campaign?.status).toBe("draft");
    expect(campaign?.trigger.type).toBe("seasonal");
    expect(campaign?.intent.objective).toBe("awareness");
    // A target left over from when "product" was a kind reads as a category.
    expect(campaign?.intent.targets[0]?.kind).toBe("category");
  });

  test("a campaign with no products reads as an empty list", () => {
    const [campaign] = scanCampaigns({
      [key]: { campaignName: "Sem produtos", intent: { targets: [] } },
    });
    expect(campaign?.intent.products).toEqual([]);
  });

  test("a blank image slot survives, so the editor can add an empty row", () => {
    const [campaign] = scanCampaigns({
      [key]: { intent: { products: [{ name: "P", images: ["a", ""] }] } },
    });
    expect(campaign?.intent.products[0]?.images).toEqual(["a", ""]);
  });

  test("images are capped, and the older single `image` still reads", () => {
    const [capped] = scanCampaigns({
      [key]: { intent: { products: [{ images: ["1", "2", "3", "4"] }] } },
    });
    expect(capped?.intent.products[0]?.images).toEqual(["1", "2", "3"]);
    const [legacy] = scanCampaigns({
      [key]: { intent: { products: [{ image: "only" }] } },
    });
    expect(legacy?.intent.products[0]?.images).toEqual(["only"]);
  });

  test("a hand-typed product keeps its blank id", () => {
    const [campaign] = scanCampaigns({
      [key]: { intent: { products: [{ name: "Digitado", url: "/p" }] } },
    });
    expect(campaign?.intent.products).toEqual([
      {
        id: "",
        name: "Digitado",
        url: "/p",
        images: [],
        category: "",
        description: "",
      },
    ]);
  });

  test("a blank date is null, not an empty string", () => {
    const [campaign] = scanCampaigns({
      [key]: { period: { start: "2026-01-01", end: "" } },
    });
    expect(campaign?.period).toEqual({ start: "2026-01-01", end: null });
  });

  test("newest first, falling back to the name", () => {
    const campaigns = scanCampaigns({
      [`${CAMPAIGN_KEY_PREFIX}a`]: {
        campaignName: "Antiga",
        createdAt: "2026-01-01",
      },
      [`${CAMPAIGN_KEY_PREFIX}b`]: {
        campaignName: "Nova",
        createdAt: "2026-02-01",
      },
    });
    expect(campaigns.map((c) => c.name)).toEqual(["Nova", "Antiga"]);
  });

  test("leaves every other planning block alone", () => {
    expect(
      scanCampaigns({
        "blog-manager/campaign-seeds/b": { name: "A seed" },
        "blog-manager-brand": { campaignName: "nope" },
      }),
    ).toEqual([]);
  });

  test("ignores a corrupt block rather than throwing", () => {
    expect(scanCampaigns({ [key]: "corrupt" })).toEqual([]);
  });
});

describe("campaign seeds", () => {
  const key = `${CAMPAIGN_SEED_KEY_PREFIX}a`;

  test("round-trips a seed", () => {
    const [seed] = scanCampaignSeeds({
      [key]: buildCampaignSeedBlock(key, {
        name: "Verão 2027",
        keywords: ["protetor solar", "praia"],
        prompt: "Começar a falar de verão antes dos concorrentes.",
        createdAt: "2026-01-01",
        updatedAt: "2026-01-02",
      }),
    });
    expect(seed).toEqual({
      key,
      name: "Verão 2027",
      keywords: ["protetor solar", "praia"],
      prompt: "Começar a falar de verão antes dos concorrentes.",
      createdAt: "2026-01-01",
      updatedAt: "2026-01-02",
    });
  });

  test("a half-written seed reads, because that is the normal case", () => {
    const [seed] = scanCampaignSeeds({ [key]: { seedName: "Rascunho" } });
    expect(seed?.name).toBe("Rascunho");
    expect(seed?.keywords).toEqual([]);
    expect(seed?.prompt).toBe("");
  });

  test("newest first", () => {
    const seeds = scanCampaignSeeds({
      [`${CAMPAIGN_SEED_KEY_PREFIX}a`]: {
        seedName: "Antiga",
        createdAt: "2026-01-01",
      },
      [`${CAMPAIGN_SEED_KEY_PREFIX}b`]: {
        seedName: "Nova",
        createdAt: "2026-02-01",
      },
    });
    expect(seeds.map((s) => s.name)).toEqual(["Nova", "Antiga"]);
  });

  test("ignores blocks that are not seeds", () => {
    expect(scanCampaignSeeds({ [`${CAMPAIGN_KEY_PREFIX}a`]: {} })).toEqual([]);
  });

  test("a campaign with no seedKey reads as empty, not undefined", () => {
    const [campaign] = scanCampaigns({
      [`${CAMPAIGN_KEY_PREFIX}x`]: { campaignName: "À mão" },
    });
    expect(campaign?.seedKey).toBe("");
  });
});

describe("buildCampaignBlock", () => {
  test("round-trips through scanCampaigns", () => {
    const key = newCampaignKey();
    const campaign = emptyCampaign(new Date("2026-03-04T05:06:07.000Z"));
    const [read] = scanCampaigns({
      [key]: buildCampaignBlock(key, campaign),
    });
    expect(read).toEqual({ key, ...campaign });
  });

  test("carries the block key in `name`, like every planning block", () => {
    const key = newCampaignKey();
    const block = buildCampaignBlock(key, emptyCampaign(new Date()));
    expect(block.name).toBe(key);
  });

  test("writes an absent date as an empty string, so the shape is stable", () => {
    const key = newCampaignKey();
    const block = buildCampaignBlock(key, emptyCampaign(new Date()));
    expect(block.period).toEqual({ start: "", end: "" });
  });
});

describe("newCampaignKey", () => {
  test("is under the campaigns prefix and unique", () => {
    const a = newCampaignKey();
    const b = newCampaignKey();
    expect(a.startsWith(CAMPAIGN_KEY_PREFIX)).toBe(true);
    expect(a).not.toBe(b);
  });
});

describe("emptyDraftPostPayload / planningMeta", () => {
  const now = new Date(2026, 7, 21, 15, 30);

  test("starts a post as a briefing with no body", () => {
    const payload = emptyDraftPostPayload({
      title: "How to read a label",
      planning: { campaignKey: "c1", brief: "Angle." },
      now,
    });
    expect(payload.status).toBe("draft");
    expect(payload.sections).toEqual([]);
    expect(postStatus(payload)).toBe("draft");
    expect(planningMeta(payload).brief).toBe("Angle.");
    expect(planningMeta(payload).campaignKey).toBe("c1");
  });

  test("on the legacy format, starts the body as empty HTML in content", () => {
    const payload = emptyDraftPostPayload({
      title: "How to read a label",
      now,
      legacyContent: true,
    });
    expect(payload.content).toBe("");
    expect(payload).not.toHaveProperty("sections");
  });

  test("planningMeta tolerates a missing planning object", () => {
    expect(planningMeta({})).toEqual({});
  });
});

describe("listPlanningPosts / listAllPostsWithMeta", () => {
  test("planning posts are read by prefix and excluded from the live list", () => {
    const decofile = {
      [`${PLANNING_POST_KEY_PREFIX}1`]: buildPlanningPostBlock(
        `${PLANNING_POST_KEY_PREFIX}1`,
        {
          title: "An idea",
          status: "draft",
        },
      ),
      ...decofileWithPosts({
        "collections/blog/posts/2": { title: "Live", status: "published" },
      }),
    };
    expect(listPlanningPosts(decofile).map((p) => p.payload.title)).toEqual([
      "An idea",
    ]);
    // The live-only list never sees planning posts.
    expect(listPostsWithMeta(decofile).map((p) => p.title)).toEqual(["Live"]);
    const all = listAllPostsWithMeta(decofile);
    expect(
      Object.fromEntries(all.map((p) => [p.title, [p.status, p.form]])),
    ).toEqual({
      "An idea": ["draft", "planning"],
      Live: ["published", "live"],
    });
  });
});

describe("movePostToStatus", () => {
  const now = new Date(2026, 7, 21, 15, 30);
  const complete = {
    title: "Hello",
    slug: "hello",
    categories: ["news"],
    excerpt: "A short summary.",
    image: "https://cdn/cover.jpg",
  };

  test("promotes a planning post to a live block, preserving id and slug", () => {
    const key = planningPostKey("abc123");
    const move = movePostToStatus(
      { key, payload: { ...complete, status: "awaiting_review" } },
      "scheduled",
      now,
    );
    const targetKey = livePostKey("abc123");
    expect(move.deletes).toEqual([key]);
    const block = move.writes[targetKey] as Record<string, unknown>;
    expect(block.__resolveType).toBe("blog/loaders/Blogpost.ts");
    const post = block.post as Record<string, unknown>;
    expect(post.slug).toBe("hello");
    expect(post.status).toBe("scheduled");
    expect(typeof post.scheduledDatetime).toBe("string");
  });

  test("demotes a live post back to a planning block with no resolveType", () => {
    const key = livePostKey("abc123");
    const move = movePostToStatus(
      { key, payload: { ...complete, status: "scheduled" } },
      "awaiting_review",
      now,
    );
    const targetKey = planningPostKey("abc123");
    expect(move.deletes).toEqual([key]);
    const block = move.writes[targetKey] as Record<string, unknown>;
    expect("__resolveType" in block).toBe(false);
    const post = block.post as Record<string, unknown>;
    expect(post.status).toBe("awaiting_review");
    expect(post.scheduledDatetime).toBe("");
  });

  test("a within-planning move rewrites in place with nothing to delete", () => {
    const key = planningPostKey("abc123");
    const move = movePostToStatus(
      { key, payload: { title: "T", status: "draft" } },
      "awaiting_review",
      now,
    );
    expect(move.deletes).toEqual([]);
    expect(Object.keys(move.writes)).toEqual([key]);
  });

  test("archiving a live post demotes it, so the site stops rendering it", () => {
    const key = livePostKey("abc123");
    const move = movePostToStatus(
      { key, payload: { ...complete, status: "published" } },
      "archived",
      now,
    );
    const targetKey = planningPostKey("abc123");
    expect(move.deletes).toEqual([key]);
    const block = move.writes[targetKey] as Record<string, unknown>;
    expect("__resolveType" in block).toBe(false);
    expect((block.post as Record<string, unknown>).status).toBe("archived");
  });
});

describe("postIdOfKey", () => {
  test("reads the shared id from either form's key", () => {
    expect(postIdOfKey(planningPostKey("xyz"))).toBe("xyz");
    expect(postIdOfKey(livePostKey("xyz"))).toBe("xyz");
  });
});

describe("relationPickerState", () => {
  const records = [
    {
      key: "collections/blog/authors/a",
      payload: {
        name: "Ada",
        type: "Person",
        email: "ada@x.com",
        jobTitle: "Engineer",
        company: "Acme",
        avatar: "ada.png",
      },
    },
    {
      key: "collections/blog/authors/b",
      payload: { name: "No Mail", email: "" },
    },
  ];
  const args = {
    records,
    valueField: "email",
    toRef: (payload: Record<string, unknown>) => ({ ...payload }),
  };

  test("options are keyed by record key and labeled by name", () => {
    const { options } = relationPickerState({ ...args, selected: [] });
    expect(options).toEqual([
      { value: "collections/blog/authors/a", label: "Ada" },
      { value: "collections/blog/authors/b", label: "No Mail" },
    ]);
  });

  test("resolves a selected ref by its identity field", () => {
    const { selectedValues } = relationPickerState({
      ...args,
      selected: [{ name: "Stale Name", email: "ada@x.com" }],
    });
    expect(selectedValues).toEqual(["collections/blog/authors/a"]);
  });

  test("falls back to the name when the identity field is empty", () => {
    const { selectedValues } = relationPickerState({
      ...args,
      selected: [{ name: "No Mail", email: "" }],
    });
    expect(selectedValues).toEqual(["collections/blog/authors/b"]);
  });

  test("tolerates plain-string refs (categories store bare slugs)", () => {
    const { selectedValues } = relationPickerState({
      records: [
        {
          key: "collections/blog/categories/c",
          payload: { name: "News", slug: "news" },
        },
      ],
      valueField: "slug",
      toRef: (payload: Record<string, unknown>) => ({
        name: payload.name,
        slug: payload.slug,
      }),
      selected: ["news"],
    });
    expect(selectedValues).toEqual(["collections/blog/categories/c"]);
  });

  test("maps picked keys back through toRef — full record for authors", () => {
    const { refsForValues } = relationPickerState({ ...args, selected: [] });
    expect(
      refsForValues([
        "collections/blog/authors/a",
        "collections/blog/authors/b",
      ]),
    ).toEqual([
      {
        name: "Ada",
        type: "Person",
        email: "ada@x.com",
        jobTitle: "Engineer",
        company: "Acme",
        avatar: "ada.png",
      },
      { name: "No Mail", email: "" },
    ]);
  });

  test("keeps unresolvable refs visible and round-trips them unchanged", () => {
    const ghost = { name: "Deleted Author", email: "ghost@x.com" };
    const { options, selectedValues, refsForValues } = relationPickerState({
      ...args,
      selected: [ghost],
    });
    expect(selectedValues).toEqual(["unresolved:0"]);
    expect(options).toContainEqual({
      value: "unresolved:0",
      label: "Deleted Author",
    });
    const refs = refsForValues(["unresolved:0", "collections/blog/authors/a"]);
    expect(refs[0]).toEqual(ghost);
    expect(refs[1]).toEqual(records[0]!.payload);
  });

  test("dedupes refs that resolve to the same record", () => {
    const { selectedValues } = relationPickerState({
      ...args,
      selected: [
        { name: "Ada", email: "ada@x.com" },
        { name: "Ada Again", email: "ada@x.com" },
      ],
    });
    expect(selectedValues).toEqual(["collections/blog/authors/a"]);
  });
});

describe("preparePostWrite", () => {
  test("never stamps dateModified", () => {
    expect(preparePostWrite({ title: "P", slug: "p" })).toEqual({
      title: "P",
      slug: "p",
    });
    expect(
      preparePostWrite({ date: "2026-10-21", dateModified: "2026-11-02" })
        .dateModified,
    ).toBe("2026-11-02");
  });

  test("stores ISO dates as the bare day they stand for", () => {
    const next = preparePostWrite({
      date: "2026-10-21T00:00:00.000Z",
      dateModified: "2026-10-21",
    });
    expect(next.date).toBe("2026-10-21");
  });

  test("saves an edited legacy post whose stamp is before its date", () => {
    const next = preparePostWrite({
      title: "Edited",
      date: "2026-12-20",
      dateModified: "2026-12-16T20:04:25.984Z",
    });
    expect(next.title).toBe("Edited");
    expect(next.date).toBe("2026-12-20");
    expect(typeof next.dateModified).toBe("string");
    expect(String(next.dateModified)).toMatch(/^\d{4}-\d{2}-\d{2}$/);
  });

  test("renames legacy statuses", () => {
    expect(preparePostWrite({ status: "idea" }).status).not.toBe("idea");
  });

  test("does not mutate the input payload", () => {
    const payload = { title: "P", date: "2026-10-21T00:00:00.000Z" };
    preparePostWrite(payload);
    expect(payload).toEqual({ title: "P", date: "2026-10-21T00:00:00.000Z" });
  });
});

describe("emptyBlogPayload", () => {
  test("new authors default to type Person", () => {
    expect(emptyBlogPayload("authors").type).toBe("Person");
  });

  test("a new post's body is blocks by default", () => {
    const payload = emptyBlogPayload("posts");
    expect(payload.sections).toEqual([]);
    expect(payload).not.toHaveProperty("content");
  });

  test("a new post's body is empty HTML on the legacy format", () => {
    const payload = emptyBlogPayload("posts", { legacyContent: true });
    expect(payload.content).toBe("");
    expect(payload).not.toHaveProperty("sections");
  });
});

describe("renameCategoryOnPost", () => {
  test("rewrites the matching slug and name, preserving others and order", () => {
    const payload = {
      title: "P",
      categories: [
        { name: "News", slug: "news" },
        { name: "Old", slug: "old" },
        { name: "Tips", slug: "tips" },
      ],
    };
    const next = renameCategoryOnPost(payload, "old", {
      name: "Fresh",
      slug: "fresh",
    });
    expect(next.categories).toEqual([
      { name: "News", slug: "news" },
      { name: "Fresh", slug: "fresh" },
      { name: "Tips", slug: "tips" },
    ]);
  });

  test("tolerates plain-string category references", () => {
    const payload = { categories: ["old", "tips"] };
    const next = renameCategoryOnPost(payload, "old", {
      name: "Fresh",
      slug: "fresh",
    });
    expect(next.categories).toEqual([{ name: "Fresh", slug: "fresh" }, "tips"]);
  });

  test("collapses the duplicate when the post already had the new slug", () => {
    const payload = {
      categories: [
        { name: "Old", slug: "old" },
        { name: "Fresh", slug: "fresh" },
      ],
    };
    const next = renameCategoryOnPost(payload, "old", {
      name: "Fresh",
      slug: "fresh",
    });
    expect(next.categories).toEqual([{ name: "Fresh", slug: "fresh" }]);
  });

  test("refreshes the denormalized name when the new slug precedes the old", () => {
    const payload = {
      categories: [
        { name: "Stale", slug: "fresh" },
        { name: "Old", slug: "old" },
      ],
    };
    const next = renameCategoryOnPost(payload, "old", {
      name: "Fresh",
      slug: "fresh",
    });
    expect(next.categories).toEqual([{ name: "Fresh", slug: "fresh" }]);
  });

  test("is a no-op (same reference) when the old slug is absent", () => {
    const payload = { categories: [{ name: "News", slug: "news" }] };
    expect(
      renameCategoryOnPost(payload, "old", { name: "Fresh", slug: "fresh" }),
    ).toBe(payload);
  });

  test("does not mutate the input payload", () => {
    const payload = { categories: [{ name: "Old", slug: "old" }] };
    renameCategoryOnPost(payload, "old", { name: "Fresh", slug: "fresh" });
    expect(payload.categories).toEqual([{ name: "Old", slug: "old" }]);
  });
});

describe("removeCategoryFromPost", () => {
  test("drops the matching category, keeping the rest", () => {
    const payload = {
      title: "P",
      categories: [
        { name: "News", slug: "news" },
        { name: "Old", slug: "old" },
      ],
    };
    const next = removeCategoryFromPost(payload, "old");
    expect(next.categories).toEqual([{ name: "News", slug: "news" }]);
  });

  test("tolerates plain-string category references", () => {
    const payload = { categories: ["news", "old"] };
    const next = removeCategoryFromPost(payload, "old");
    expect(next.categories).toEqual(["news"]);
  });

  test("is a no-op (same reference) when the slug is absent", () => {
    const payload = { categories: [{ name: "News", slug: "news" }] };
    expect(removeCategoryFromPost(payload, "old")).toBe(payload);
  });

  test("does not mutate the input payload", () => {
    const payload = { categories: [{ name: "Old", slug: "old" }] };
    removeCategoryFromPost(payload, "old");
    expect(payload.categories).toEqual([{ name: "Old", slug: "old" }]);
  });
});

/** A category block, as the decofile stores it. */
function categoryBlock(name: string, slug = "") {
  return {
    __resolveType: "blog/loaders/Category.ts",
    category: { name, slug },
  };
}

/** A post block, as the decofile stores it. */
function postBlock(title: string) {
  return { __resolveType: "blog/loaders/Blogpost.ts", post: { title } };
}

describe("uniqueSlug", () => {
  test("names the random fallback after the caller's collection", () => {
    expect(uniqueSlug("!!! ???", [], "category")).toMatch(
      /^category-[0-9a-f]{6}$/,
    );
  });

  test("suffixes until it stops colliding", () => {
    expect(uniqueCategorySlug("news", ["news", "news-2"])).toBe("news-3");
  });

  test("leaves a free slug alone", () => {
    expect(uniqueCategorySlug("news", ["tips"])).toBe("news");
  });

  test("normalizes before comparing, so an accented input still collides", () => {
    expect(uniqueCategorySlug("Notícias", ["noticias"])).toBe("noticias-2");
  });

  test("shortens the base so the suffix still fits the 80-char cap", () => {
    const long = "a".repeat(80);
    const result = uniqueCategorySlug(long, [long]);
    expect(result.length).toBeLessThanOrEqual(80);
    expect(result.endsWith("-2")).toBe(true);
  });
});

describe("hasDuplicateName", () => {
  const decofile = {
    "collections/blog/categories/a": categoryBlock("Receitas", "receitas"),
    "collections/blog/categories/b": categoryBlock("Dicas", "dicas"),
    "collections/blog/posts/p": postBlock("Receitas"),
  };

  test("ignores the record asking the question", () => {
    expect(
      hasDuplicateName(
        decofile,
        "categories",
        "collections/blog/categories/a",
        "Receitas",
      ),
    ).toBe(false);
  });

  test("folds casing, accents and spacing", () => {
    expect(
      hasDuplicateName(
        decofile,
        "categories",
        "collections/blog/categories/b",
        "  RECEÍTAS  ",
      ),
    ).toBe(true);
  });

  test("an empty name is never a duplicate", () => {
    expect(hasDuplicateName(decofile, "categories", "new-key", "   ")).toBe(
      false,
    );
  });

  test("does not cross kinds", () => {
    expect(hasDuplicateName(decofile, "posts", "new-key", "Dicas")).toBe(false);
  });
});

/** A planning draft: no `__resolveType`, so the site never resolves it. */
function planningPost(id: string, title: string) {
  return { [`blog-manager/posts/${id}`]: { post: { title } } };
}

describe("duplicate titles across both post forms", () => {
  const decofile = {
    ...planningPost("a", "Receitas"),
    ...planningPost("b", "receitas"),
    ...planningPost("c", "Dicas"),
    "collections/blog/posts/d": postBlock("RECEÍTAS"),
  };

  test("a planning draft counts — it carries no __resolveType", () => {
    expect(
      hasDuplicateName(decofile, "posts", "blog-manager/posts/c", "Receitas"),
    ).toBe(true);
  });

  test("flags every colliding key, planning and live alike", () => {
    expect([...duplicateTitleKeys(decofile)].sort()).toEqual([
      "blog-manager/posts/a",
      "blog-manager/posts/b",
      "collections/blog/posts/d",
    ]);
  });

  test("leaves a unique title alone", () => {
    expect(duplicateTitleKeys(decofile).has("blog-manager/posts/c")).toBe(
      false,
    );
  });

  test("does not flag two untitled drafts via the label fallback", () => {
    const untitled = { ...planningPost("x", ""), ...planningPost("y", "") };
    expect(duplicateTitleKeys(untitled).size).toBe(0);
  });

  test("listAllPostsWithMeta carries the flag onto both forms", () => {
    const flagged = listAllPostsWithMeta(decofile)
      .filter((p) => p.duplicateTitle)
      .map((p) => p.key)
      .sort();
    expect(flagged).toEqual([
      "blog-manager/posts/a",
      "blog-manager/posts/b",
      "collections/blog/posts/d",
    ]);
  });
});

describe("scanBlogEntries duplicate names", () => {
  test("marks both sides of a collision", () => {
    const entries = scanBlogEntries({
      a: categoryBlock("Receitas", "receitas"),
      b: categoryBlock("receitas", "receitas-2"),
      c: categoryBlock("Dicas", "dicas"),
    }).categories;
    const marked = entries
      .filter((e) => e.duplicateName)
      .map((e) => e.slug)
      .sort();
    expect(marked).toEqual(["receitas", "receitas-2"]);
  });

  test("does not mark two unnamed records sharing the label fallback", () => {
    const entries = scanBlogEntries({
      a: categoryBlock("", "one"),
      b: categoryBlock("", "two"),
    }).categories;
    expect(entries.every((e) => !e.duplicateName)).toBe(true);
  });

  test("does not cross kinds", () => {
    const scanned = scanBlogEntries({
      a: categoryBlock("Receitas", "receitas"),
      p: postBlock("Receitas"),
    });
    expect(scanned.categories[0]?.duplicateName).toBeUndefined();
    expect(scanned.posts[0]?.duplicateName).toBeUndefined();
  });
});

describe("the name a new record is created with is never a duplicate", () => {
  // Read off the seed itself, so the check can't drift from what is stored.
  const seeded = {
    post: String(emptyBlogPayload("posts").title),
    author: String(emptyBlogPayload("authors").name),
    category: String(emptyBlogPayload("categories").name),
  };
  const authorBlock = (name: string) => ({
    __resolveType: "blog/loaders/Author.ts",
    author: { name },
  });

  test("two new posts, live or planned, don't flag each other", () => {
    const decofile = {
      "collections/blog/posts/a": postBlock(seeded.post),
      ...planningPost("b", seeded.post),
      ...planningPost("c", "  untitled   POST "),
    };
    expect(duplicateTitleKeys(decofile).size).toBe(0);
    expect(
      hasDuplicateName(decofile, "posts", "blog-manager/posts/d", seeded.post),
    ).toBe(false);
    expect(
      listAllPostsWithMeta(decofile).some((post) => post.duplicateTitle),
    ).toBe(false);
  });

  test("the list rows don't flag new categories or authors either", () => {
    const scanned = scanBlogEntries({
      a: categoryBlock(seeded.category, "one"),
      b: categoryBlock(seeded.category, "two"),
      c: authorBlock(seeded.author),
      d: authorBlock(seeded.author),
      e: postBlock(seeded.post),
      f: postBlock(seeded.post),
    });
    for (const kind of BLOG_KINDS) {
      expect(scanned[kind].every((e) => !e.duplicateName)).toBe(true);
    }
    expect(
      hasDuplicateName(
        { a: categoryBlock(seeded.category, "one") },
        "categories",
        "new-key",
        seeded.category,
      ),
    ).toBe(false);
  });

  test("a real title shared with a new post's neighbors still clashes", () => {
    const decofile = {
      ...planningPost("a", seeded.post),
      ...planningPost("b", "Receitas"),
      "collections/blog/posts/c": postBlock("receitas"),
    };
    expect([...duplicateTitleKeys(decofile)].sort()).toEqual([
      "blog-manager/posts/b",
      "collections/blog/posts/c",
    ]);
  });
});

describe("listAllPostPayloads", () => {
  test("includes a planning draft, which carries no __resolveType", () => {
    const decofile = {
      ...planningPost("a", "Draft"),
      "collections/blog/posts/b": postBlock("Live"),
    };
    expect(
      listAllPostPayloads(decofile)
        .map(({ key }) => key)
        .sort(),
    ).toEqual(["blog-manager/posts/a", "collections/blog/posts/b"]);
  });
});

describe("renameCategoryOnPost reaches a draft", () => {
  test("a planning payload is rewritten like a live one", () => {
    const draft = { title: "D", categories: [{ name: "Old", slug: "old" }] };
    expect(
      renameCategoryOnPost(draft, "old", { name: "New", slug: "new" }),
    ).toEqual({
      title: "D",
      categories: [{ name: "New", slug: "new" }],
    });
  });
});

describe("missingCategoryFields", () => {
  test("is empty for a complete category", () => {
    expect(missingCategoryFields({ name: "News", slug: "news" })).toEqual([]);
  });

  test("names both fields when the payload is bare", () => {
    expect(missingCategoryFields({})).toEqual(["name", "slug"]);
  });

  test("treats whitespace as absent", () => {
    expect(missingCategoryFields({ name: "  ", slug: "news" })).toEqual([
      "name",
    ]);
  });

  test("ignores non-string values", () => {
    expect(missingCategoryFields({ name: 7, slug: null })).toEqual([
      "name",
      "slug",
    ]);
  });
});

describe("renameCategoryOnPost (name-only pass)", () => {
  test("refreshes a stale denormalized name", () => {
    const payload = { categories: [{ name: "Old", slug: "news" }] };
    expect(
      renameCategoryOnPost(payload, "news", { name: "New", slug: "news" }),
    ).toEqual({
      categories: [{ name: "New", slug: "news" }],
    });
  });

  test("is a no-op (same reference) when the name already matches", () => {
    const payload = { categories: [{ name: "News", slug: "news" }] };
    expect(
      renameCategoryOnPost(payload, "news", { name: "News", slug: "news" }),
    ).toBe(payload);
  });

  test("leaves sibling categories untouched", () => {
    const payload = {
      categories: [
        { name: "Old", slug: "news" },
        { name: "Tips", slug: "tips" },
      ],
    };
    const next = renameCategoryOnPost(payload, "news", {
      name: "New",
      slug: "news",
    }) as { categories: unknown[] };
    expect(next.categories).toEqual([
      { name: "New", slug: "news" },
      { name: "Tips", slug: "tips" },
    ]);
  });

  test("upgrades a plain-string reference to the full ref", () => {
    const payload = { categories: ["news"] };
    expect(
      renameCategoryOnPost(payload, "news", { name: "News", slug: "news" }),
    ).toEqual({
      categories: [{ name: "News", slug: "news" }],
    });
  });
});

describe("reparentCategory", () => {
  test("repoints a child at the parent's new slug", () => {
    const payload = { name: "Desserts", slug: "desserts", parentSlug: "food" };
    expect(reparentCategory(payload, "food", "recipes")).toEqual({
      name: "Desserts",
      slug: "desserts",
      parentSlug: "recipes",
    });
  });

  test("is a no-op (same reference) for a different parent", () => {
    const payload = { slug: "news", parentSlug: "home" };
    expect(reparentCategory(payload, "food", "recipes")).toBe(payload);
  });

  test("is a no-op (same reference) for a root category", () => {
    const payload = { slug: "news" };
    expect(reparentCategory(payload, "food", "recipes")).toBe(payload);
  });

  test("does not mutate the input payload", () => {
    const payload = { slug: "desserts", parentSlug: "food" };
    reparentCategory(payload, "food", "recipes");
    expect(payload.parentSlug).toBe("food");
  });
});

describe("normalizeBrandRules", () => {
  test("promotes a legacy flat string to a rule name", () => {
    expect(
      normalizeBrandRules(["Nunca escreva preço em bloco de texto"]),
    ).toEqual([{ name: "Nunca escreva preço em bloco de texto", value: "" }]);
  });

  test("passes a well-formed rule through", () => {
    const rule = { name: "Preços", value: "Use **ProductCard**." };
    expect(normalizeBrandRules([rule])).toEqual([rule]);
  });

  test("handles a list that mixes both shapes — a half-migrated block", () => {
    expect(
      normalizeBrandRules(["antiga", { name: "nova", value: "corpo" }]),
    ).toEqual([
      { name: "antiga", value: "" },
      { name: "nova", value: "corpo" },
    ]);
  });

  test("keeps a rule that has only a body", () => {
    expect(normalizeBrandRules([{ value: "só o corpo" }])).toEqual([
      { name: "", value: "só o corpo" },
    ]);
  });

  test("keeps a blank object — it's a row the user just added", () => {
    expect(normalizeBrandRules([{ name: "", value: "" }])).toEqual([
      { name: "", value: "" },
    ]);
    expect(normalizeBrandRules([{}])).toEqual([{ name: "", value: "" }]);
  });

  test("drops blank legacy strings and anything that isn't an object", () => {
    expect(normalizeBrandRules(["", "   ", null, 42])).toEqual([]);
  });

  test("returns empty for a non-array, including the absent field", () => {
    expect(normalizeBrandRules(undefined)).toEqual([]);
    expect(normalizeBrandRules("nao é lista")).toEqual([]);
    expect(normalizeBrandRules({ name: "solto" })).toEqual([]);
  });
});

describe("extractBlockProse", () => {
  test("drops asset urls, keeps the prose beside them", () => {
    const block = {
      video: { src: "https://player.vimeo.com/progressive_redirect/x.mp4" },
      thumbnail: "https://cdn.example.com/site/2024/banner-mobile.jpg",
      alt: "do rio pro mundo",
    };
    const out = extractBlockProse(block);

    expect(out).toContain("do rio pro mundo");
    expect(out).not.toContain("vimeo");
    expect(out).not.toContain("cdn.example.com");
  });

  test("drops identifiers and dimension labels, not phrases", () => {
    const out = extractBlockProse({
      __resolveType: "site/sections/Layout/Flex.tsx",
      gap: "20px",
      title: "encontre a loja mais próxima de você",
    });

    expect(out).not.toContain("Flex.tsx");
    expect(out).not.toContain("20px");
    expect(out).toContain("encontre a loja mais próxima de você");
  });

  test("keeps the prop name, so the model knows what kind of copy it is", () => {
    expect(extractBlockProse({ alt: "92% de funcionárias" })).toBe(
      "alt: 92% de funcionárias",
    );
  });

  test("keeps html stored as a string", () => {
    const html = "<p>verifique os detalhes direto na sua mochila</p>";
    expect(extractBlockProse({ text: html })).toContain("sua mochila");
  });

  test("drops exact duplicates — a banner repeats across a whole site", () => {
    const out = extractBlockProse([
      { text: "vem pro app e ganhe desconto" },
      { text: "vem pro app e ganhe desconto" },
    ]);
    expect(out.split("\n")).toHaveLength(1);
  });

  test("keeps casing variants — the inconsistency is a fact about the brand", () => {
    const out = extractBlockProse([
      { text: "O custo pode mudar" },
      { text: "o custo pode mudar" },
    ]);
    expect(out.split("\n")).toHaveLength(2);
  });
});

/** The sampler takes PageEntry[] now; tests name pages by key and path. */
function pagesOf(...entries: [string, string][]) {
  return entries.map(([key, path]) => ({ key, name: key, path }));
}

describe("selectBrandEvidence", () => {
  test("ranks a prose-heavy page above a url-heavy one", () => {
    const decofile = {
      "pages/plp": {
        path: "/roupas",
        sections: [{ src: "https://cdn.example.com/a-very-long-asset.jpg" }],
      },
      "pages/sobre": {
        path: "/sobre",
        sections: [{ text: "a biodiversidade brasileira acende em nós" }],
      },
    };

    expect(
      selectBrandEvidence(
        decofile,
        pagesOf(["pages/plp", "/roupas"], ["pages/sobre", "/sobre"]),
      ).blocks.map((b) => b.key),
    ).toEqual(["pages/sobre", "pages/plp"]);
  });

  test("never sends more blocks than BLOG_BRAND_EXTRACT accepts", () => {
    // Short prose stays far under the character budget, so the count is the
    // only thing that stops this — and the tool's schema rejects the call
    // outright if it arrives over the cap.
    const pages = Array.from({ length: 300 }, (_, i) => ({
      key: `pages/p${i}`,
      name: `p${i}`,
      path: `/p${i}`,
    }));
    const decofile = Object.fromEntries(
      pages.map((page, i) => [
        page.key,
        { path: page.path, sections: [{ text: `uma frase curta ${i}` }] },
      ]),
    );

    const selected = selectBrandEvidence(decofile, pages).blocks;

    expect(selected.length).toBe(BRAND_EVIDENCE_MAX_BLOCKS);
    expect(
      selected.reduce((total, block) => total + block.content.length, 0),
    ).toBeLessThan(60_000);
  });

  test("ranks posts before categories before pages", () => {
    const decofile = {
      ...decofileWithPosts({
        "collections/blog/posts/a": { content: "prose" },
      }),
      "collections/blog/categories/c": buildBlogBlock(
        "collections/blog/categories/c",
        "categories",
        { name: "News", slug: "news" },
      ),
      "pages/home": { path: "/", sections: [] },
    };

    expect(
      selectBrandEvidence(decofile, pagesOf(["pages/home", "/"])).blocks.map(
        (b) => b.key,
      ),
    ).toEqual([
      "collections/blog/posts/a",
      "collections/blog/categories/c",
      "pages/home",
    ]);
  });

  test("puts the post with the most prose first", () => {
    const decofile = decofileWithPosts({
      "collections/blog/posts/short": { content: "oi" },
      "collections/blog/posts/long": { content: "prosa da marca ".repeat(50) },
    });

    expect(selectBrandEvidence(decofile, []).blocks.map((b) => b.key)).toEqual([
      "collections/blog/posts/long",
      "collections/blog/posts/short",
    ]);
  });

  test("stops once the char budget is spent instead of sending everything", () => {
    const posts: Record<string, Record<string, unknown>> = {};
    for (let i = 0; i < 20; i++) {
      posts[`collections/blog/posts/p${i}`] = {
        content: "prosa da marca ".repeat(1_000),
      };
    }

    const selected = selectBrandEvidence(decofileWithPosts(posts), []).blocks;
    const total = selected.reduce((sum, b) => sum + b.content.length, 0);

    expect(selected.length).toBeLessThan(20);
    expect(total).toBeLessThanOrEqual(60_000);
  });

  test("returns nothing for a site with no content", () => {
    expect(selectBrandEvidence({}, []).blocks).toEqual([]);
  });

  test("skips page keys the decofile doesn't have", () => {
    expect(
      selectBrandEvidence({}, pagesOf(["pages/ghost", "/ghost"])).blocks,
    ).toEqual([]);
  });
});

describe("postStructures", () => {
  test("reads each post's section sequence as component names, in order", () => {
    const decofile = decofileWithPosts({
      "collections/blog/posts/a": {
        title: "Guia",
        sections: [
          { __resolveType: "blog/sections/blocks/Heading.tsx" },
          { __resolveType: "site/sections/Blog/Post/Paragraph.tsx" },
          { __resolveType: "blog/sections/blocks/ProductShelf.tsx" },
        ],
      },
    });
    expect(postStructures(decofile)).toEqual([
      {
        key: "collections/blog/posts/a",
        title: "Guia",
        sections: ["Heading", "Paragraph", "ProductShelf"],
      },
    ]);
  });

  test("a post with no sections still reports its title", () => {
    const decofile = decofileWithPosts({
      "collections/blog/posts/empty": { title: "Vazio" },
    });
    expect(postStructures(decofile)[0]?.sections).toEqual([]);
  });

  test("skips sections without a resolveType instead of emitting blanks", () => {
    const decofile = decofileWithPosts({
      "collections/blog/posts/a": {
        sections: [
          { __resolveType: "blog/sections/blocks/Heading.tsx" },
          { text: "orphan" },
          "not an object",
        ],
      },
    });
    expect(postStructures(decofile)[0]?.sections).toEqual(["Heading"]);
  });

  test("caps at 40 posts so the suggestion prompt stays bounded", () => {
    const posts: Record<string, Record<string, unknown>> = {};
    for (let i = 0; i < 60; i++) {
      posts[`collections/blog/posts/p${i}`] = { title: `Post ${i}` };
    }
    expect(postStructures(decofileWithPosts(posts))).toHaveLength(40);
  });
});

describe("citedSections", () => {
  test("collects distinct @mentions", () => {
    expect(
      citedSections("Abre com @Heading, depois @Paragraph e mais @Paragraph."),
    ).toEqual(["Heading", "Paragraph"]);
  });

  test("ignores an @ inside a word, so an email is not a citation", () => {
    expect(citedSections("fale com contato@marca.com.br")).toEqual([]);
  });

  test("reads a citation after a bracket or at the start of a line", () => {
    expect(citedSections("@Heading\n- (@Cta) no fim")).toEqual([
      "Heading",
      "Cta",
    ]);
  });

  test("stops at punctuation but keeps dashes inside the name", () => {
    expect(citedSections("use @Product-Card.")).toEqual(["Product-Card"]);
  });

  test("finds nothing in prose without mentions", () => {
    expect(citedSections("Um formato de guia prático.")).toEqual([]);
  });

  test("reads the linked form as the resolveType it points at", () => {
    expect(
      citedSections("Abre com [@Heading](site/sections/Blog/Post/Heading.tsx)"),
    ).toEqual(["site/sections/Blog/Post/Heading.tsx"]);
  });

  test("resolves a bare name through the site's inventory when given one", () => {
    expect(
      citedSections("@Heading", {
        Heading: "blog/sections/blocks/Heading.tsx",
      }),
    ).toEqual(["blog/sections/blocks/Heading.tsx"]);
  });

  test("a link label is never also read as a bare citation", () => {
    expect(
      citedSections("[@Heading](blog/sections/blocks/Heading.tsx)"),
    ).toEqual(["blog/sections/blocks/Heading.tsx"]);
  });
});

describe("unknownCitations", () => {
  const BY_NAME = {
    Heading: "blog/sections/blocks/Heading.tsx",
    Paragraph: "blog/sections/blocks/Paragraph.tsx",
  };
  const AVAILABLE = Object.values(BY_NAME);

  test("reports only the citations the site does not have", () => {
    expect(
      unknownCitations("@Heading e @Removida", AVAILABLE, BY_NAME),
    ).toEqual(["Removida"]);
  });

  test("nothing to report when every citation resolves", () => {
    expect(unknownCitations("@Heading", AVAILABLE, BY_NAME)).toEqual([]);
  });

  test("a linked citation is checked by its resolveType, not its label", () => {
    expect(
      unknownCitations(
        "[@Heading](blog/sections/blocks/Heading.tsx)",
        AVAILABLE,
        BY_NAME,
      ),
    ).toEqual([]);
    expect(
      unknownCitations(
        "[@Heading](site/sections/Blog/Post/Heading.tsx)",
        AVAILABLE,
        BY_NAME,
      ),
    ).toEqual(["site/sections/Blog/Post/Heading.tsx"]);
  });

  test("every citation is unknown on a site with no blog sections", () => {
    expect(unknownCitations("@Heading e @Cta", [])).toEqual(["Heading", "Cta"]);
  });
});

describe("linkifyCitations", () => {
  const BY_NAME = {
    Heading: "blog/sections/blocks/Heading.tsx",
    Cta: "site/sections/Blog/Post/Cta.tsx",
  };

  test("turns a bare citation into a link to the block it names", () => {
    expect(linkifyCitations("Abre com @Heading.", BY_NAME)).toBe(
      "Abre com [@Heading](blog/sections/blocks/Heading.tsx).",
    );
  });

  test("leaves a name this site has no block for alone, so it stays reportable", () => {
    expect(linkifyCitations("usa @Removida", BY_NAME)).toBe("usa @Removida");
  });

  test("never re-wraps a citation that is already linked", () => {
    const already = "[@Heading](blog/sections/blocks/Heading.tsx) e @Cta";
    expect(linkifyCitations(already, BY_NAME)).toBe(
      "[@Heading](blog/sections/blocks/Heading.tsx) e [@Cta](site/sections/Blog/Post/Cta.tsx)",
    );
  });

  test("an email is not a citation", () => {
    expect(linkifyCitations("fale com contato@marca.com.br", BY_NAME)).toBe(
      "fale com contato@marca.com.br",
    );
  });
});

describe("defaultFormatSections", () => {
  test("keeps the preferred order and drops what the site lacks", () => {
    expect(
      defaultFormatSections({
        Cta: "blog/sections/blocks/Cta.tsx",
        Paragraph: "blog/sections/blocks/Paragraph.tsx",
        Heading: "blog/sections/blocks/Heading.tsx",
        Shelf: "blog/sections/blocks/Shelf.tsx",
      }),
    ).toEqual(["Heading", "Paragraph", "Cta"]);
  });

  test("returns nothing when the site has none of them", () => {
    expect(
      defaultFormatSections({ Shelf: "blog/sections/blocks/Shelf.tsx" }),
    ).toEqual([]);
  });
});

describe("filledBrandRules", () => {
  test("drops the blank row the editor keeps, so a prompt never sees it", () => {
    expect(
      filledBrandRules([
        { name: "Preços", value: "Use ProductCard." },
        { name: "", value: "" },
      ]),
    ).toEqual([{ name: "Preços", value: "Use ProductCard." }]);
  });

  test("whitespace is not substance", () => {
    expect(filledBrandRules([{ name: "  ", value: "\n" }])).toEqual([]);
  });

  test("a name alone or a body alone counts as written", () => {
    const rules = [
      { name: "só nome", value: "" },
      { name: "", value: "só corpo" },
    ];
    expect(filledBrandRules(rules)).toEqual(rules);
  });
});

describe("missingBrandForGeneration", () => {
  const complete = {
    companyName: "Marca",
    language: "pt-BR",
    description: "Vende roupa",
    tone: "Segunda pessoa, sem humor",
    targetAudience: "Quem procura linho",
    dos: [{ name: "Abertura", value: "Comece pelo leitor" }],
    avoid: [{ name: "Preço", value: "Nunca em bloco de texto" }],
  };

  test("nothing missing when the three required tabs are filled", () => {
    expect(missingBrandForGeneration(complete)).toEqual([]);
  });

  test("an absent block is missing everything", () => {
    expect(missingBrandForGeneration(undefined)).toEqual([
      "companyName",
      "language",
      "description",
      "tone",
      "targetAudience",
      "dos",
      "avoid",
    ]);
  });

  test("whitespace does not satisfy a text field", () => {
    expect(missingBrandForGeneration({ ...complete, tone: "   " })).toEqual([
      "tone",
    ]);
  });

  test("a rule list holding only the blank editor row counts as missing", () => {
    expect(
      missingBrandForGeneration({
        ...complete,
        dos: [{ name: "", value: "" }],
      }),
    ).toEqual(["dos"]);
  });

  test("values, categories and competitors are not required", () => {
    expect(
      missingBrandForGeneration({
        ...complete,
        values: [],
        categories: [],
        competitors: [],
      }),
    ).toEqual([]);
  });
});

describe("sectionResolveTypes", () => {
  test("maps a component name to this site's own resolveType", () => {
    expect(
      sectionResolveTypes(metaWith(["site/sections/Blog/Post/Heading.tsx"])),
    ).toEqual({
      Heading: "site/sections/Blog/Post/Heading.tsx",
    });
  });

  test("a custom path beats the site's post sections, which beat the app", () => {
    const all = [
      "blog/sections/blocks/Paragraph.tsx",
      "site/sections/Blog/Post/Paragraph.tsx",
      "acme-ui/sections/Blog/Paragraph.tsx",
    ];
    for (const order of [all, [...all].reverse()]) {
      expect(
        sectionResolveTypes(metaWith(order), {
          customPaths: ["acme-ui/sections/blog"],
        }),
      ).toEqual({ Paragraph: "acme-ui/sections/Blog/Paragraph.tsx" });
      expect(sectionResolveTypes(metaWith(order))).toEqual({
        Paragraph: "site/sections/Blog/Post/Paragraph.tsx",
      });
    }
  });

  test("the site wins whatever the blocks are titled", () => {
    expect(
      sectionResolveTypes(
        metaWithSchemas([
          { resolveType: "blog/sections/blocks/Heading.tsx" },
          {
            resolveType: "site/sections/Blog/Post/Heading.tsx",
            title: "Zebra heading",
          },
        ]),
      ),
    ).toEqual({ Heading: "site/sections/Blog/Post/Heading.tsx" });
  });

  test("each name is settled on its own, so sources can mix", () => {
    expect(
      sectionResolveTypes(
        metaWith([
          "blog/sections/blocks/Paragraph.tsx",
          "blog/sections/blocks/Table.tsx",
          "site/sections/Blog/Post/Paragraph.tsx",
        ]),
      ),
    ).toEqual({
      Paragraph: "site/sections/Blog/Post/Paragraph.tsx",
      Table: "blog/sections/blocks/Table.tsx",
    });
  });

  test("custom paths rank in the order the blog app lists them", () => {
    const meta = metaWith([
      "a-ui/sections/Blog/Table.tsx",
      "b-ui/sections/Blog/Table.tsx",
    ]);
    expect(
      sectionResolveTypes(meta, {
        customPaths: ["b-ui/sections/blog", "a-ui/sections/blog"],
      }),
    ).toEqual({ Table: "b-ui/sections/Blog/Table.tsx" });
  });

  test("a site with no post sections maps nothing", () => {
    expect(sectionResolveTypes(metaWith(["site/sections/Header.tsx"]))).toEqual(
      {},
    );
  });

  test("hideDefaults keeps generation off the app built-ins", () => {
    expect(
      sectionResolveTypes(
        metaWith([
          "blog/sections/blocks/Heading.tsx",
          "site/sections/Blog/Post/Paragraph.tsx",
        ]),
        { hideDefaults: true },
      ),
    ).toEqual({ Paragraph: "site/sections/Blog/Post/Paragraph.tsx" });
  });

  test("hideDefaults drops an app block even when nothing else has that name", () => {
    expect(
      sectionResolveTypes(
        metaWith([
          "blog/sections/blocks/Table.tsx",
          "site/sections/Blog/Post/Paragraph.tsx",
          "acme-ui/sections/Blog/Quote.tsx",
        ]),
        { hideDefaults: true, customPaths: ["acme-ui/sections/blog"] },
      ),
    ).toEqual({
      Paragraph: "site/sections/Blog/Post/Paragraph.tsx",
      Quote: "acme-ui/sections/Blog/Quote.tsx",
    });
  });
});

describe("blocksForFormat", () => {
  const meta = metaWith([
    "blog/sections/blocks/Heading.tsx",
    "blog/sections/blocks/Table.tsx",
    "site/sections/Blog/Post/Heading.tsx",
    "site/sections/Blog/Post/Paragraph.tsx",
  ]);
  const names = (value: string) =>
    blocksForFormat({ value }, meta, {}).map((block) => block.name);

  test("a brief that links a shadowed block gets the one that answers to its name", () => {
    expect(names("[@Heading](blog/sections/blocks/Heading.tsx)")).toEqual([
      "Heading",
    ]);
  });

  test("offers each name once, cited or not", () => {
    expect(names("@Table and @Paragraph")).toEqual(["Paragraph", "Table"]);
    expect(names("no citations").sort()).toEqual([
      "Heading",
      "Paragraph",
      "Table",
    ]);
  });
});

describe("buildPostSections", () => {
  const types = {
    Heading: "blog/sections/blocks/Heading.tsx",
    Paragraph: "blog/sections/blocks/Paragraph.tsx",
    List: "blog/sections/blocks/List.tsx",
  };

  /**
   * The props come already checked against the block's own schema, so this is
   * a spread. These pin the two things it still decides: the resolveType, and
   * what happens to a kind the site does not have.
   */
  test("writes the props through, under the site's own resolveType", () => {
    expect(
      buildPostSections(
        [
          {
            type: "List",
            props: { items: "um\ndois", style: "ordered" },
            productIds: [],
          },
        ],
        types,
      ),
    ).toEqual([
      { __resolveType: types.List, items: "um\ndois", style: "ordered" },
    ]);
  });

  test("carries a prop this file has never heard of", () => {
    expect(
      buildPostSections(
        [
          {
            type: "Heading",
            props: { text: "Oi", eyebrow: "Guia", size: 3 },
            productIds: [],
          },
        ],
        types,
      ),
    ).toEqual([
      { __resolveType: types.Heading, text: "Oi", eyebrow: "Guia", size: 3 },
    ]);
  });

  test("drops a kind this site cannot render", () => {
    expect(
      buildPostSections(
        [
          { type: "Heading", props: { text: "fica" }, productIds: [] },
          { type: "Callout", props: { title: "sai" }, productIds: [] },
        ],
        { Heading: types.Heading },
      ),
    ).toEqual([{ __resolveType: types.Heading, text: "fica" }]);
  });

  test("a section with no props is still the block", () => {
    expect(
      buildPostSections(
        [{ type: "Heading", props: {}, productIds: [] }],
        types,
      ),
    ).toEqual([{ __resolveType: types.Heading }]);
  });

  test("keeps the reading order", () => {
    const built = buildPostSections(
      [
        { type: "Heading", props: { text: "a" }, productIds: [] },
        { type: "Paragraph", props: { html: "b" }, productIds: [] },
        { type: "Heading", props: { text: "c" }, productIds: [] },
      ],
      types,
    );
    expect(built.map((b) => b.__resolveType)).toEqual([
      types.Heading,
      types.Paragraph,
      types.Heading,
    ]);
  });
});

describe("slugifyTitle", () => {
  test("folds accents and drops punctuation", () => {
    expect(slugifyTitle("Como ler a etiqueta de composição!")).toBe(
      "como-ler-a-etiqueta-de-composicao",
    );
  });

  test("collapses runs and trims the edges", () => {
    expect(slugifyTitle("  --  Linho   &   Algodão -- ")).toBe("linho-algodao");
  });

  test("a title with nothing slug-worthy yields empty", () => {
    expect(slugifyTitle("!!! ???")).toBe("");
  });
});

describe("maskSlugInput", () => {
  test("folds accents, lowercases and hyphenates as the author types", () => {
    expect(maskSlugInput("Meu Post Legal")).toBe("meu-post-legal");
    expect(maskSlugInput("ação")).toBe("acao");
  });

  test("keeps a trailing hyphen so a separator survives the next keystroke", () => {
    expect(maskSlugInput("meu-")).toBe("meu-");
    expect(maskSlugInput("meu post ")).toBe("meu-post-");
    // Trailing punctuation is the same case — slugifyTitle trims it on blur.
    expect(maskSlugInput("Meu Post Legal!")).toBe("meu-post-legal-");
    expect(slugifyTitle(maskSlugInput("Meu Post Legal!"))).toBe(
      "meu-post-legal",
    );
  });

  test("drops leading hyphens and collapses runs", () => {
    expect(maskSlugInput("---a---b")).toBe("a-b");
  });

  test("caps at 80 characters", () => {
    expect(maskSlugInput("a".repeat(120))).toHaveLength(80);
  });
});

describe("uniquePostSlug", () => {
  test("uses the plain slug when it's free", () => {
    expect(uniquePostSlug("Linho no verão", [])).toBe("linho-no-verao");
  });

  test("suffixes past a collision", () => {
    expect(uniquePostSlug("Linho", ["linho"])).toBe("linho-2");
    expect(uniquePostSlug("Linho", ["linho", "linho-2"])).toBe("linho-3");
  });

  test("falls back to a random slug for an unslugifiable title", () => {
    expect(uniquePostSlug("!!!", [])).toMatch(/^post-[0-9a-f]{6}$/);
  });

  test("keeps the suffixed slug inside the 80-character cap", () => {
    const long = "a".repeat(80);
    const result = uniquePostSlug(long, [long]);
    expect(result).toHaveLength(80);
    expect(result).toBe(`${"a".repeat(78)}-2`);
  });

  test("does not leave a dangling hyphen after shortening the base", () => {
    const long = `${"a".repeat(77)}-bb`;
    expect(uniquePostSlug(long, [long])).toBe(`${"a".repeat(77)}-2`);
  });

  // The slug editor passes an already-slugified value, not a title.
  test("is idempotent on an input that is already a slug", () => {
    expect(uniquePostSlug("linho-no-verao", [])).toBe("linho-no-verao");
    expect(uniquePostSlug("linho-no-verao", ["linho-no-verao"])).toBe(
      "linho-no-verao-2",
    );
  });
});

describe("buildGeneratedPostPayload", () => {
  const args = {
    draft: {
      title: "Por que o linho amassa",
      excerpt: "E o que isso diz sobre a peça.",
      seo: { title: "Por que o linho amassa", description: "Entenda a fibra." },
      categorySlugs: ["tecidos"],
      authorEmails: ["ana@marca.com"],
      cover: {
        url: "https://cdn.loja.com.br/capa.png",
        alt: "Camisa de linho",
      },
      sections: [
        { type: "Paragraph", props: { html: "corpo" }, productIds: [] },
      ],
    },
    resolveTypes: { Paragraph: "blog/sections/blocks/Paragraph.tsx" },
    categories: [
      { name: "Tecidos", slug: "tecidos" },
      { name: "Outra", slug: "outra" },
    ],
    authors: [
      { name: "Ana", email: "ana@marca.com" },
      { name: "Bruno", email: "bruno@marca.com" },
    ],
    takenSlugs: [],
    now: new Date("2026-08-21T12:00:00.000Z"),
  };

  test("lands in review, never scheduled or published", () => {
    const payload = buildGeneratedPostPayload(args);
    expect(payload.status).toBe("awaiting_review");
    expect(payload.scheduledDatetime).toBe("");
  });

  test("the editorial date is the day it was generated", () => {
    expect(buildGeneratedPostPayload(args).date).toBe("2026-08-21");
  });

  test("resolves only the chosen categories into stored refs", () => {
    expect(buildGeneratedPostPayload(args).categories).toEqual([
      { name: "Tecidos", slug: "tecidos" },
    ]);
  });

  test("resolves only the chosen authors into stored refs", () => {
    expect(buildGeneratedPostPayload(args).authors).toEqual([
      { name: "Ana", email: "ana@marca.com" },
    ]);
  });

  test("the chosen author's whole record rides onto the post", () => {
    const payload = buildGeneratedPostPayload({
      ...args,
      authors: [
        {
          name: "Ana",
          email: "ana@marca.com",
          jobTitle: "Editora",
          url: "https://ana.example.com",
          avatar: "https://cdn.example.com/ana.png",
        },
      ],
    });
    expect(payload.authors).toEqual([
      {
        name: "Ana",
        email: "ana@marca.com",
        jobTitle: "Editora",
        url: "https://ana.example.com",
        avatar: "https://cdn.example.com/ana.png",
      },
    ]);
  });

  test("an unmatched pick attributes nobody rather than inventing an author", () => {
    const payload = buildGeneratedPostPayload({
      ...args,
      draft: { ...args.draft, authorEmails: ["ghost@marca.com"] },
    });
    expect(payload.authors).toEqual([]);
  });

  test("keeps the briefing, so the card still shows its format", () => {
    const payload = buildGeneratedPostPayload({
      ...args,
      planning: { format: { name: "Guia", value: "Passo a passo" } },
    });
    expect(planningMeta(payload).format?.name).toBe("Guia");
  });

  test("carries the generated cover, so the post is not born incomplete", () => {
    const payload = buildGeneratedPostPayload(args);
    expect(payload.image).toBe("https://cdn.loja.com.br/capa.png");
    expect(payload.alt).toBe("Camisa de linho");
    expect((payload.seo as Record<string, unknown>).image).toBe(
      "https://cdn.loja.com.br/capa.png",
    );
    expect(missingPostFields(payload)).toEqual([]);
  });

  test("an image that could not be made is still reported as missing", () => {
    const payload = buildGeneratedPostPayload({
      ...args,
      draft: { ...args.draft, cover: { url: "", alt: "" } },
    });
    expect(missingPostFields(payload)).toEqual(["image"]);
  });

  test("avoids a slug another post already holds", () => {
    expect(
      buildGeneratedPostPayload({
        ...args,
        takenSlugs: ["por-que-o-linho-amassa"],
      }).slug,
    ).toBe("por-que-o-linho-amassa-2");
  });
});

describe("splitBlogContext", () => {
  const brandFields = {
    companyName: "Marca",
    description: "Vende roupa",
    language: "pt-BR",
    targetAudience: "Quem procura linho",
    values: [{ name: "Origem", value: "Tecido nacional" }],
    competitors: [{ name: "Outra", value: "Fala de preço" }],
  };
  const contextFields = {
    tone: "Segunda pessoa, sem humor",
    dos: [{ name: "Abertura", value: "Comece pelo leitor" }],
    avoid: [{ name: "Preço", value: "Nunca em bloco de texto" }],
    categories: ["Moda"],
  };

  test("splits a block written after the split", () => {
    const { brand, context } = splitBlogContext(brandFields, contextFields);
    expect(brand).toEqual(brandFields);
    expect(context).toEqual(contextFields);
  });

  test("a legacy brand block seeds the writing rules", () => {
    const legacy = { ...brandFields, ...contextFields };
    const { brand, context } = splitBlogContext(legacy, undefined);
    expect(brand).toEqual(brandFields);
    expect(context).toEqual(contextFields);
  });

  test("the context block wins over the legacy copies in the brand block", () => {
    const legacy = { ...brandFields, tone: "Tom antigo", dos: [], avoid: [] };
    const { brand, context } = splitBlogContext(legacy, contextFields);
    expect(context).toEqual(contextFields);
    expect(brand).not.toHaveProperty("tone");
  });

  test("the brand half never carries a writing-rule field", () => {
    const legacy = { ...brandFields, ...contextFields };
    const { brand } = splitBlogContext(legacy, contextFields);
    for (const field of ["tone", "dos", "avoid", "categories"]) {
      expect(brand).not.toHaveProperty(field);
    }
  });

  test("an empty context block is a real answer, not a reason to fall back", () => {
    const legacy = { ...brandFields, ...contextFields };
    const { context } = splitBlogContext(legacy, {});
    expect(context).toEqual({});
  });

  test("absent blocks give two empty halves", () => {
    expect(splitBlogContext(undefined, undefined)).toEqual({
      brand: {},
      context: {},
      merged: {},
    });
  });

  test("merged holds both halves", () => {
    const { merged } = splitBlogContext(brandFields, contextFields);
    expect(merged).toEqual({ ...brandFields, ...contextFields });
  });

  test("readBlogContext reads both keys off the decofile", () => {
    const { merged } = readBlogContext({
      [BRAND_BLOCK_KEY]: brandFields,
      [CONTEXT_BLOCK_KEY]: contextFields,
      "site/pages/home": { path: "/" },
    });
    expect(merged).toEqual({ ...brandFields, ...contextFields });
  });
});

describe("contextForTools", () => {
  test("carries the fields the prompts actually render", () => {
    const { merged } = splitBlogContext(
      {
        competitors: [{ name: "Rival", value: "Vende o mesmo mais barato" }],
        specialDates: [
          { name: "Volta às aulas", value: "Janeiro e fevereiro" },
        ],
      },
      {},
    );
    const forTools = contextForTools(merged);
    expect(forTools.competitors).toHaveLength(1);
    expect(forTools.specialDates).toHaveLength(1);
  });

  test("normalises the store address, and blanks an unusable one", () => {
    const usable = splitBlogContext({ storeUrl: " https://loja.com " }, {});
    expect(contextForTools(usable.merged).storeUrl).toBe("https://loja.com/");
    const junk = splitBlogContext({ storeUrl: "javascript:alert(1)" }, {});
    expect(contextForTools(junk.merged).storeUrl).toBe("");
  });

  test("spans both halves and drops the blank editor rows", () => {
    const { merged } = splitBlogContext(
      { companyName: "Marca", values: [{ name: "", value: "" }] },
      { tone: "Seco", dos: [{ name: "Abertura", value: "Pelo leitor" }] },
    );
    expect(contextForTools(merged)).toEqual({
      companyName: "Marca",
      description: "",
      language: "",
      storeUrl: "",
      tone: "Seco",
      targetAudience: "",
      values: [],
      competitors: [],
      specialDates: [],
      dos: [{ name: "Abertura", value: "Pelo leitor" }],
      avoid: [],
      keywords: [],
      commercialPolicies: [],
      vocabulary: [],
      voiceExamples: [],
    });
  });

  test("hands keywords on as plain terms, including from the legacy rule shape", () => {
    const { merged } = splitBlogContext(
      {
        keywords: [
          { name: "linho crú", value: "quem procura tecido natural" },
          { name: "", value: "" },
        ],
      },
      {},
    );
    expect(contextForTools(merged).keywords).toEqual(["linho crú"]);
  });
});

describe("normalizeTerms", () => {
  test("passes a plain term list through", () => {
    expect(normalizeTerms(["linho", "vestido de festa"])).toEqual([
      "linho",
      "vestido de festa",
    ]);
  });

  test("reads the term out of the legacy { name, value } row", () => {
    expect(
      normalizeTerms([{ name: "linho", value: "quem busca tecido natural" }]),
    ).toEqual(["linho"]);
  });

  test("falls back to the body when a legacy row only had one", () => {
    expect(normalizeTerms([{ name: "", value: "linho" }])).toEqual(["linho"]);
  });

  test("keeps a blank row, which is a row someone just added", () => {
    expect(normalizeTerms(["", "linho"])).toEqual(["", "linho"]);
    expect(filledTerms(normalizeTerms(["", "linho"]))).toEqual(["linho"]);
  });

  test("anything that is not a list is no terms at all", () => {
    expect(normalizeTerms(undefined)).toEqual([]);
    expect(normalizeTerms("linho")).toEqual([]);
    expect(normalizeTerms([42, null])).toEqual([]);
  });
});

describe("applyExtractResult, term fields", () => {
  test("writes a plain string list, never re-objectified into rules", () => {
    const target: Record<string, unknown> = { keywords: [] };
    const touched = applyExtractResult(
      target,
      { keywords: ["linho crú", "vestido de festa"] },
      {
        mode: "empty",
        textFields: [],
        ruleFields: [],
        termFields: ["keywords"],
      },
    );
    expect(touched).toEqual(["keywords"]);
    expect(target.keywords).toEqual(["linho crú", "vestido de festa"]);
  });

  test("empty mode leaves terms a person already chose", () => {
    const target: Record<string, unknown> = { keywords: ["linho"] };
    applyExtractResult(
      target,
      { keywords: ["seda"] },
      {
        mode: "empty",
        textFields: [],
        ruleFields: [],
        termFields: ["keywords"],
      },
    );
    expect(target.keywords).toEqual(["linho"]);
  });

  test("a list of only blank terms is not an answer", () => {
    const target: Record<string, unknown> = { keywords: ["linho"] };
    applyExtractResult(
      target,
      { keywords: ["", "  "] },
      {
        mode: "replace",
        textFields: [],
        ruleFields: [],
        termFields: ["keywords"],
      },
    );
    expect(target.keywords).toEqual(["linho"]);
  });
});

describe("missingBrandForGeneration, across the two blocks", () => {
  test("is satisfied by the merged view, never by one half alone", () => {
    const brandBlock = {
      companyName: "Marca",
      language: "pt-BR",
      description: "Vende roupa",
      targetAudience: "Quem procura linho",
    };
    const contextBlock = {
      tone: "Seco",
      dos: [{ name: "Abertura", value: "Pelo leitor" }],
      avoid: [{ name: "Preço", value: "Nunca em texto" }],
    };
    const { brand, merged } = splitBlogContext(brandBlock, contextBlock);
    expect(missingBrandForGeneration(brand)).toEqual(["tone", "dos", "avoid"]);
    expect(missingBrandForGeneration(merged)).toEqual([]);
  });
});

describe("asBlock", () => {
  test("an absent block is the SAME reference every call", () => {
    // What keeps the editor's `useAutosave` from re-seeding forever.
    expect(asBlock(undefined)).toBe(asBlock(null));
    expect(asBlock(undefined)).toBe(asBlock("not a block"));
  });

  test("a stored block is passed through by reference", () => {
    const block = { companyName: "Marca" };
    expect(asBlock(block)).toBe(block);
  });
});

describe("pickBlogFields", () => {
  test("narrowing to the brand half leaves the writing rules behind", () => {
    const legacy = {
      companyName: "Marca",
      tone: "Seco",
      dos: [{ name: "Abertura", value: "Pelo leitor" }],
    };
    expect(pickBlogFields(legacy, BRAND_FIELDS)).toEqual({
      companyName: "Marca",
    });
  });

  test("the same legacy block saved as context keeps only the rules", () => {
    const legacy = {
      companyName: "Marca",
      tone: "Seco",
      dos: [{ name: "Abertura", value: "Pelo leitor" }],
    };
    expect(pickBlogFields(legacy, CONTEXT_FIELDS)).toEqual({
      tone: "Seco",
      dos: [{ name: "Abertura", value: "Pelo leitor" }],
    });
  });

  test("a field the block never had stays absent, rather than becoming undefined", () => {
    expect(pickBlogFields({ tone: "Seco" }, CONTEXT_FIELDS)).toEqual({
      tone: "Seco",
    });
  });
});

/**
 * Narrowing is right, but only once there is somewhere else for the rules to
 * go. Every site written before the split keeps them in the brand block, and a
 * brand block written without them is a brand that lost its voice to one
 * keystroke in an unrelated field.
 */
describe("brandBlockToSave", () => {
  const legacy = {
    companyName: "Marca",
    tone: "Seco",
    dos: [{ name: "Abertura", value: "Pelo leitor" }],
  };

  test("carries the rules while no context block exists to hold them", () => {
    expect(
      brandBlockToSave(
        { ...legacy, companyName: "Marca B" },
        legacy,
        undefined,
      ),
    ).toEqual({
      companyName: "Marca B",
      tone: "Seco",
      dos: [{ name: "Abertura", value: "Pelo leitor" }],
    });
  });

  test("sheds them once the context block holds them", () => {
    expect(brandBlockToSave(legacy, legacy, { tone: "Seco" })).toEqual({
      companyName: "Marca",
    });
  });

  test("an empty context block is still a context block", () => {
    expect(brandBlockToSave(legacy, legacy, {})).toEqual({
      companyName: "Marca",
    });
  });

  test("reads the rules from storage, not from a draft already narrowed", () => {
    expect(brandBlockToSave({ companyName: "Marca B" }, legacy, null)).toEqual({
      companyName: "Marca B",
      tone: "Seco",
      dos: [{ name: "Abertura", value: "Pelo leitor" }],
    });
  });

  test("an edited brand field wins over the stored copy", () => {
    expect(
      brandBlockToSave({ companyName: "Novo" }, { companyName: "Velho" }, null),
    ).toEqual({
      companyName: "Novo",
    });
  });

  test("a site with no rules to carry saves just the brand half", () => {
    expect(brandBlockToSave({ companyName: "Marca" }, {}, null)).toEqual({
      companyName: "Marca",
    });
  });
});

describe("applyExtractResult", () => {
  const opts = (mode: "empty" | "replace") => ({
    mode,
    textFields: ["tone"] as const,
    ruleFields: ["dos"] as const,
  });
  const result = {
    tone: "Seco e direto",
    dos: [{ name: "Abertura", value: "Pelo leitor" }],
  };

  test("empty mode fills a blank", () => {
    const target: Record<string, unknown> = {};
    expect(applyExtractResult(target, result, opts("empty"))).toEqual([
      "tone",
      "dos",
    ]);
    expect(target.tone).toBe("Seco e direto");
  });

  test("empty mode never touches what a person wrote", () => {
    const target: Record<string, unknown> = {
      tone: "Meu tom",
      dos: [{ name: "Minha regra", value: "" }],
    };
    expect(applyExtractResult(target, result, opts("empty"))).toEqual([]);
    expect(target.tone).toBe("Meu tom");
    expect(target.dos).toEqual([{ name: "Minha regra", value: "" }]);
  });

  test("empty mode treats whitespace and a blank editor row as empty", () => {
    const target: Record<string, unknown> = {
      tone: "   ",
      dos: [{ name: "", value: "" }],
    };
    expect(applyExtractResult(target, result, opts("empty"))).toEqual([
      "tone",
      "dos",
    ]);
  });

  test("replace mode overwrites what a person wrote", () => {
    const target: Record<string, unknown> = {
      tone: "Meu tom",
      dos: [{ name: "Minha regra", value: "corpo" }],
    };
    expect(applyExtractResult(target, result, opts("replace"))).toEqual([
      "tone",
      "dos",
    ]);
    expect(target.tone).toBe("Seco e direto");
    expect(target.dos).toEqual([{ name: "Abertura", value: "Pelo leitor" }]);
  });

  test("replace keeps a field the model could not answer, rather than wiping it", () => {
    const target: Record<string, unknown> = { tone: "Meu tom", dos: [] };
    expect(
      applyExtractResult(target, { tone: "", dos: [] }, opts("replace")),
    ).toEqual([]);
    expect(target.tone).toBe("Meu tom");
  });

  test("a rule list of only blank rows is not an answer", () => {
    const target: Record<string, unknown> = {};
    expect(
      applyExtractResult(
        target,
        { dos: [{ name: "", value: "" }] },
        opts("replace"),
      ),
    ).toEqual([]);
    expect(target.dos).toBeUndefined();
  });
});

describe("normalizeVoiceExamples", () => {
  test("reads the stored shape", () => {
    expect(
      normalizeVoiceExamples([
        { text: "do rio pro mundo", sounds: true },
        { text: "Adquira já o seu produto", sounds: false },
      ]),
    ).toEqual([
      { text: "do rio pro mundo", sounds: true },
      { text: "Adquira já o seu produto", sounds: false },
    ]);
  });

  test("tolerates the `{ name, value }` shape this field briefly had", () => {
    expect(
      normalizeVoiceExamples([
        { name: "collections/blog/posts/a", value: "do rio pro mundo" },
      ]),
    ).toEqual([{ text: "do rio pro mundo", sounds: true }]);
  });

  test("a bare string is a sentence to imitate", () => {
    expect(normalizeVoiceExamples(["do rio pro mundo"])).toEqual([
      { text: "do rio pro mundo", sounds: true },
    ]);
  });

  test("defaults to `sounds` — only an explicit false is a counter-example", () => {
    expect(normalizeVoiceExamples([{ text: "oi" }])).toEqual([
      { text: "oi", sounds: true },
    ]);
  });

  test("keeps the blank row the add button just created", () => {
    expect(normalizeVoiceExamples([{ text: "", sounds: true }])).toHaveLength(
      1,
    );
    expect(filledVoiceExamples([{ text: "", sounds: true }])).toEqual([]);
  });

  test("anything that is not a list is no examples", () => {
    expect(normalizeVoiceExamples(undefined)).toEqual([]);
    expect(normalizeVoiceExamples("nope")).toEqual([]);
  });
});

describe("applyExtractResult, example fields", () => {
  const opts = (mode: "empty" | "replace") => ({
    mode,
    textFields: [] as const,
    ruleFields: [] as const,
    exampleFields: ["voiceExamples"] as const,
  });

  test("fills a blank with what the extract found", () => {
    const target: Record<string, unknown> = {};
    expect(
      applyExtractResult(
        target,
        { voiceExamples: [{ text: "do rio pro mundo", sounds: true }] },
        opts("empty"),
      ),
    ).toEqual(["voiceExamples"]);
  });

  test("empty mode leaves the counter-examples a human marked", () => {
    const target: Record<string, unknown> = {
      voiceExamples: [{ text: "Adquira já", sounds: false }],
    };
    expect(
      applyExtractResult(
        target,
        { voiceExamples: [{ text: "do rio pro mundo", sounds: true }] },
        opts("empty"),
      ),
    ).toEqual([]);
    expect(target.voiceExamples).toEqual([
      { text: "Adquira já", sounds: false },
    ]);
  });
});

describe("canDeletePost", () => {
  test("allows every status a person owns, the live ones included", () => {
    for (const status of POST_STATUSES.filter((s) => s !== "generating")) {
      expect(canDeletePost(status)).toBe(true);
    }
  });

  test("refuses a post generation is still writing", () => {
    expect(canDeletePost("generating")).toBe(false);
  });

  test("reads a stored status the way the board does", () => {
    expect(canDeletePost(postStatus({ status: "in_review" }))).toBe(true);
    expect(canDeletePost(postStatus({}))).toBe(true);
  });
});

describe("blockExample", () => {
  const LIST = "site/sections/Blog/Post/List.tsx";
  const post = (sections: Record<string, unknown>[]) => ({
    __resolveType: "blog/loaders/Blogpost.ts",
    post: { title: "Um post", sections },
  });

  test("finds how the site stores a block", () => {
    expect(
      blockExample(LIST, {
        "collections/blog/posts/a": post([
          { __resolveType: LIST, items: "a\nb", style: "ordered" },
        ]),
      }),
    ).toEqual({ items: "a\nb", style: "ordered" });
  });

  test("never carries the resolveType into the example", () => {
    const example = blockExample(LIST, {
      "collections/blog/posts/a": post([{ __resolveType: LIST, items: "a" }]),
    });
    expect(example).not.toHaveProperty("__resolveType");
  });

  test("skips a block stored with no props, which teaches nothing", () => {
    expect(
      blockExample(LIST, {
        "collections/blog/posts/a": post([
          { __resolveType: LIST },
          { __resolveType: LIST, items: "a" },
        ]),
      }),
    ).toEqual({ items: "a" });
  });

  test("skips one too long to be worth the prompt", () => {
    expect(
      blockExample(LIST, {
        "collections/blog/posts/a": post([
          { __resolveType: LIST, items: "x".repeat(900) },
        ]),
      }),
    ).toBeUndefined();
  });

  /** A planning post may have been generated wrong; copying it back in would make it permanent. */
  test("reads live posts only, never a draft of our own making", () => {
    expect(
      blockExample(LIST, {
        "blog-manager/posts/draft": {
          name: "blog-manager/posts/draft",
          post: { sections: [{ __resolveType: LIST, items: { "1": "a" } }] },
        },
      }),
    ).toBeUndefined();
  });

  test("answers nothing for a block no post uses yet", () => {
    expect(blockExample(LIST, {})).toBeUndefined();
  });
});

/**
 * Telling the writer to follow the example and then validating against a schema
 * that contradicts it costs the section either way. These pin which side gives.
 */
describe("reconciledSchema", () => {
  const listSchema = {
    type: "object",
    properties: {
      items: { type: "object" },
      style: { type: "string", enum: ["ordered", "unordered"] },
    },
  };

  test("drops a type a block the site renders disproves", () => {
    expect(
      reconciledSchema(listSchema, { items: "a\nb", style: "ordered" }),
    ).toEqual({
      type: "object",
      properties: {
        items: {},
        style: { type: "string", enum: ["ordered", "unordered"] },
      },
    });
  });

  test("leaves the schema alone where the two agree", () => {
    expect(reconciledSchema(listSchema, { style: "ordered" })).toBe(listSchema);
  });

  test("a block with no example to show keeps every assertion", () => {
    expect(reconciledSchema(listSchema, undefined)).toBe(listSchema);
  });

  test("takes the enum out with the type, since it described the wrong shape", () => {
    const schema = {
      type: "object",
      properties: { size: { type: "string", enum: ["full", "normal"] } },
    };
    expect(reconciledSchema(schema, { size: 2 })).toEqual({
      type: "object",
      properties: { size: {} },
    });
  });

  test("a stored null disproves nothing — it is an empty slot, not a type", () => {
    expect(reconciledSchema(listSchema, { items: null })).toBe(listSchema);
  });

  test("ignores a prop the schema never declared", () => {
    expect(reconciledSchema(listSchema, { mystery: 1 })).toBe(listSchema);
  });
});

/**
 * The editor's view of a schema exists to render a form, so it flattens what a
 * form cannot show — a `string | string[]` prop comes out of it typed `object`.
 * The meta carries the real thing one hop behind deco's block wrapper.
 */
describe("rawBlockSchema", () => {
  const RT = "site/sections/Blog/Post/List.tsx";
  const meta = {
    manifest: {
      blocks: {
        sections: { [RT]: { $ref: "#/definitions/List", namespace: "site" } },
      },
    },
    schema: {
      definitions: {
        List: {
          type: "object",
          allOf: [{ $ref: "#/definitions/ListProps" }],
          required: ["__resolveType"],
          properties: {
            __resolveType: { type: "string", enum: [RT] },
          },
        },
        ListProps: {
          type: "object",
          required: ["items"],
          properties: {
            items: {
              anyOf: [
                { type: "string" },
                { type: "array", items: { type: "string" } },
              ],
            },
            style: { type: "string", enum: ["ordered", "unordered"] },
          },
        },
      },
    },
  } as unknown as LiveMeta;

  test("keeps the union a form had to flatten", () => {
    expect(rawBlockSchema(RT, meta)).toEqual({
      type: "object",
      required: ["items"],
      properties: {
        items: {
          anyOf: [
            { type: "string" },
            { type: "array", items: { type: "string" } },
          ],
        },
        style: { type: "string", enum: ["ordered", "unordered"] },
      },
    });
  });

  test("never hands over the resolveType, which the caller stamps", () => {
    const schema = rawBlockSchema(RT, meta);
    const properties = schema.properties as Record<string, unknown>;
    expect(properties).not.toHaveProperty("__resolveType");
    expect(schema.required).toEqual(["items"]);
  });

  test("answers nothing for a block this meta has never heard of", () => {
    expect(rawBlockSchema("site/sections/Nope.tsx", meta)).toEqual({});
  });

  test("a ref that goes nowhere resolves to an open schema, never a throw", () => {
    const broken = {
      manifest: {
        blocks: { sections: { [RT]: { $ref: "#/definitions/Gone" } } },
      },
      schema: { definitions: {} },
    } as unknown as LiveMeta;
    expect(rawBlockSchema(RT, broken)).toEqual({});
  });

  test("stops following a ref that points at itself", () => {
    const cyclic = {
      manifest: { blocks: { sections: { [RT]: { $ref: "#/definitions/A" } } } },
      schema: { definitions: { A: { $ref: "#/definitions/A" } } },
    } as unknown as LiveMeta;
    expect(rawBlockSchema(RT, cyclic)).toEqual({});
  });
});

describe("blockPropChoices", () => {
  const RT = "site/sections/Blog/Post/Callout.tsx";
  const metaWith = (variant: unknown) =>
    ({
      manifest: {
        blocks: { sections: { [RT]: { $ref: "#/definitions/Callout" } } },
      },
      schema: {
        definitions: {
          Callout: {
            type: "object",
            allOf: [{ $ref: "#/definitions/CalloutProps" }],
            properties: { __resolveType: { type: "string", enum: [RT] } },
          },
          CalloutProps: {
            type: "object",
            properties: { title: { type: "string" }, variant },
          },
          Variant: { type: "string", enum: ["info", "summary"] },
        },
      },
    }) as unknown as LiveMeta;

  test("reads an enum, which is how a TanStack site declares a union", () => {
    const meta = metaWith({
      type: "string",
      enum: ["info", "warning", "success"],
      nullable: true,
    });
    expect(blockPropChoices(RT, "variant", meta)).toEqual([
      "info",
      "warning",
      "success",
    ]);
  });

  test("reads an anyOf of consts, which is how a Deno site declares one", () => {
    const meta = metaWith({
      anyOf: [
        { type: "string", const: "info", default: "info" },
        { type: "string", const: "tip", default: "tip" },
        { type: "null" },
      ],
    });
    expect(blockPropChoices(RT, "variant", meta)).toEqual(["info", "tip"]);
  });

  test("follows a ref to a named type", () => {
    const meta = metaWith({ $ref: "#/definitions/Variant" });
    expect(blockPropChoices(RT, "variant", meta)).toEqual(["info", "summary"]);
  });

  test("names none for a free string, a missing prop or an unknown block", () => {
    const meta = metaWith({ type: "string" });
    expect(blockPropChoices(RT, "variant", meta)).toEqual([]);
    expect(blockPropChoices(RT, "title", meta)).toEqual([]);
    expect(blockPropChoices(RT, "nope", meta)).toEqual([]);
    expect(blockPropChoices("site/sections/Nope.tsx", "variant", meta)).toEqual(
      [],
    );
  });

  test("keeps only the strings of a mixed enum", () => {
    const meta = metaWith({ enum: ["info", 2, null, "tip"] });
    expect(blockPropChoices(RT, "variant", meta)).toEqual(["info", "tip"]);
  });
});

/**
 * Every product shape but one carries a `__resolveType`, which the writer never
 * sees and so cannot compose. It chooses ids; the shape comes from a block the
 * site already renders.
 */
describe("buildPostSections — product slots", () => {
  const types = { ProductShelf: "site/sections/Blog/Post/ProductShelf.tsx" };
  const section = (productIds: string[]) => [
    { type: "ProductShelf", props: { title: "Recomendados" }, productIds },
  ];

  test("writes ids into the loader ref a site stores, keeping its wiring", () => {
    const shape = {
      ProductShelf: {
        products: {
          __resolveType: "vtex/loaders/intelligentSearch/productList.ts",
          props: { ids: ["000"], simulationBehavior: "default" },
        },
      },
    };
    expect(buildPostSections(section(["111", "222"]), types, shape)).toEqual([
      {
        __resolveType: types.ProductShelf,
        title: "Recomendados",
        products: {
          __resolveType: "vtex/loaders/intelligentSearch/productList.ts",
          props: { ids: ["111", "222"], simulationBehavior: "default" },
        },
      },
    ]);
  });

  test("writes a plain id plainly, for a site that stores no wiring", () => {
    const shape = { ProductShelf: { products: ["000"] } };
    expect(buildPostSections(section(["111", "222"]), types, shape)).toEqual([
      {
        __resolveType: types.ProductShelf,
        title: "Recomendados",
        products: ["111", "222"],
      },
    ]);
  });

  /** Guessing a loader ref hands a site something its own section cannot read. */
  test("leaves the slot alone when no block shows how this site stores it", () => {
    expect(buildPostSections(section(["111"]), types, {})).toEqual([
      { __resolveType: types.ProductShelf, title: "Recomendados" },
    ]);
  });

  test("a block with no ids chosen is untouched", () => {
    const shape = { ProductShelf: { products: ["000"] } };
    expect(buildPostSections(section([]), types, shape)).toEqual([
      { __resolveType: types.ProductShelf, title: "Recomendados" },
    ]);
  });
});

describe("productSlotOf", () => {
  test("finds the single-product slot", () => {
    expect(productSlotOf({ product: "1", badge: "Novo" })).toBe("product");
  });

  test("finds the shelf slot", () => {
    expect(productSlotOf({ title: "t", products: [] })).toBe("products");
  });

  test("answers nothing for a block that shows no product", () => {
    expect(productSlotOf({ text: "oi" })).toBeNull();
    expect(productSlotOf(undefined)).toBeNull();
  });
});

/**
 * These stand in where a site has no published post to learn from, so a wrong
 * one is worse than none: it would teach every new site the same mistake.
 */
describe("KNOWN_BLOG_BLOCK_EXAMPLES", () => {
  /** The blocks Studio draws its own editor for — see `block-registry.tsx`. */
  const BESPOKE = [
    "Paragraph",
    "Heading",
    "Quote",
    "Code",
    "List",
    "BlockImage",
    "Video",
    "Divider",
    "Cta",
    "Callout",
    "Stat",
    "StatGroup",
    "CardGroup",
    "Checklist",
    "Steps",
    "Comparison",
    "Table",
  ];

  test("covers every block whose editor Studio owns", () => {
    const missing = BESPOKE.filter(
      (name) => !(name in KNOWN_BLOG_BLOCK_EXAMPLES),
    );
    expect(missing).toEqual([]);
  });

  /** The shape is the site's, and `writeProductListIds` is what writes it. */
  test("never carries a product slot, which is not an example's to give", () => {
    for (const [name, example] of Object.entries(KNOWN_BLOG_BLOCK_EXAMPLES)) {
      expect({ name, slot: productSlotOf(example) }).toEqual({
        name,
        slot: null,
      });
    }
  });

  test("never carries a resolveType, which the caller stamps", () => {
    for (const example of Object.values(KNOWN_BLOG_BLOCK_EXAMPLES)) {
      expect(example).not.toHaveProperty("__resolveType");
    }
  });

  /** Several of these blocks keep structured data as JSON inside a string. */
  test("every JSON-in-a-string prop actually parses", () => {
    const encoded: Record<string, string[]> = {
      StatGroup: ["stats"],
      CardGroup: ["cards"],
      Checklist: ["items"],
      Steps: ["steps"],
      Comparison: ["left", "right"],
      Table: ["headers", "rows"],
    };
    for (const [name, props] of Object.entries(encoded)) {
      for (const prop of props) {
        const raw = KNOWN_BLOG_BLOCK_EXAMPLES[name]?.[prop];
        expect({ name, prop, type: typeof raw }).toEqual({
          name,
          prop,
          type: "string",
        });
        expect(() => JSON.parse(raw as string)).not.toThrow();
      }
    }
  });

  /** A `List` stores one newline-joined string, never an array. */
  test("the list keeps its items as one string", () => {
    const items = KNOWN_BLOG_BLOCK_EXAMPLES.List?.items;
    expect(typeof items).toBe("string");
    expect(items as string).toContain("\n");
  });
});
