import { describe, expect, test } from "bun:test";
import {
  getArrayItemDisplayLabels,
  getArrayItemImageSrc,
  getArrayItemLabel,
  renderMustacheTemplate,
  stripMustacheTokens,
  getArrayItemOptionSource,
  getArrayItemOptionValue,
} from "./array-item-display";
import type { SchemaProperty } from "./resolve-schema";

describe("getArrayItemLabel", () => {
  test("uses titleBy field for plain keys", () => {
    const item = { alt: "Summer sale" };
    const schema: SchemaProperty = { type: "object", titleBy: "alt" };
    expect(getArrayItemLabel(item, 0, schema)).toBe("Summer sale");
  });

  test("renders titleBy mustache templates", () => {
    const item = { matcher: ["/feminino/*", "/novidades"] };
    const schema: SchemaProperty = {
      type: "object",
      titleBy: "{{{matcher}}}",
    };
    expect(getArrayItemLabel(item, 0, schema)).toBe("/feminino/*,/novidades");
  });

  test("falls back to schema title mustache", () => {
    const item = { headline: "Hero", price: 10 };
    const schema: SchemaProperty = {
      type: "object",
      title: "{{headline}} - {{price}}",
    };
    expect(getArrayItemLabel(item, 0, schema)).toBe("Hero - 10");
  });

  test("prefers resolveType over static schema title", () => {
    const item = {
      __resolveType:
        "https://cdn.jsdelivr.net/gh/deco-cx/apps@0.151.1/website/flags/audience.ts",
    };
    const schema: SchemaProperty = { type: "object", title: "Routes" };
    expect(getArrayItemLabel(item, 0, schema)).toBe("Audience");
  });

  test("falls through whitespace-only title to the section name", () => {
    // Real bagaggio data: nested section with title " " (a single space).
    const item = {
      __resolveType: "site/sections/Content/BannerCarrouselDepartment.tsx",
      layout: { numberOfSliders: { mobile: 3, desktop: 6 } },
      title: " ",
    };
    expect(getArrayItemLabel(item, 0, undefined)).toBe(
      "BannerCarrouselDepartment",
    );
  });

  test("strips HTML from rich-text title fields", () => {
    const item = {
      matcher: "/garantia-vitalicia",
      title:
        '<h1 style="text-align: start"><span style="font-size: 38pt">Garantia Vitalícia</span></h1>',
      description: "<p>Obtenha tranquilidade...</p>",
    };
    const schema: SchemaProperty = {
      type: "object",
      properties: {
        matcher: { type: "string" },
        title: { type: "string", format: "rich-text" },
        description: { type: "string", format: "rich-text" },
      },
    };
    expect(getArrayItemLabel(item, 0, schema)).toBe("Garantia Vitalícia");
  });

  test("falls through empty rich-text to next key", () => {
    const item = { title: "<p></p>", name: "Fallback" };
    const schema: SchemaProperty = {
      type: "object",
      properties: {
        title: { type: "string", format: "rich-text" },
        name: { type: "string" },
      },
    };
    expect(getArrayItemLabel(item, 0, schema)).toBe("Fallback");
  });

  test("labels Lazy-wrapped item by its inner section name", () => {
    const item = {
      __resolveType: "website/sections/Rendering/Lazy.tsx",
      section: {
        __resolveType: "site/sections/Content/BannerCarrouselDepartment.tsx",
      },
    };
    expect(getArrayItemLabel(item, 0, undefined)).toBe(
      "BannerCarrouselDepartment",
    );
  });

  test("labels a lazy-wrapped item containing a hidden section by the section name", () => {
    // Real scenario: lazy wrapper around a multivariate flag (hidden item) containing a section
    const item = {
      __resolveType: "website/sections/Rendering/Lazy.tsx",
      section: {
        __resolveType: "website/flags/multivariate.ts",
        variants: [
          {
            value: {
              __resolveType:
                "site/sections/Content/BannerCarrouselDepartment.tsx",
            },
            rule: { __resolveType: "website/matchers/never.ts" },
          },
        ],
      },
    };
    expect(getArrayItemLabel(item, 0, undefined)).toBe(
      "BannerCarrouselDepartment",
    );
  });

  test("labels a lazy-wrapped item containing a hidden object by its fields", () => {
    // Lazy wrapper around a hidden item with a title field
    const item = {
      __resolveType: "website/sections/Rendering/Lazy.tsx",
      section: {
        __resolveType: "website/flags/multivariate.ts",
        variants: [
          {
            value: {
              title: "Hidden Banner Title",
            },
            rule: { __resolveType: "website/matchers/never.ts" },
          },
        ],
      },
    };
    expect(getArrayItemLabel(item, 0, undefined)).toBe("Hidden Banner Title");
  });

  test("labels a date matcher item by its configured range", () => {
    // Real storefront data: a Multi rule's `matchers` child.
    const item = {
      __resolveType: "website/matchers/date.ts",
      start: "2026-08-10T15:00:00Z",
      end: "2026-08-31T23:59:00Z",
    };
    const label = getArrayItemLabel(item, 0, undefined);
    expect(label).toStartWith("From ");
    expect(label).toContain(" to ");
    expect(label).not.toBe("Date");
  });

  test("labels a device matcher item by its selected devices", () => {
    const item = {
      __resolveType: "website/matchers/device.ts",
      mobile: true,
      tablet: true,
    };
    expect(getArrayItemLabel(item, 0, undefined)).toBe("Mobile & Tablet");
  });

  test("falls back to the matcher type name when unconfigured", () => {
    const item = { __resolveType: "website/matchers/date.ts" };
    expect(getArrayItemLabel(item, 0, undefined)).toBe("Date");
  });

  test("labels a saved matcher block reference by its block key", () => {
    const item = { __resolveType: "ETC Segment" };
    expect(getArrayItemLabel(item, 0, undefined)).toBe("ETC Segment");
  });

  // Inline unions carry a per-branch Mustache title, resolved against branch data.
  const matcherUnionSchema: SchemaProperty = {
    type: "inline-union",
    inlineUnionBranches: [
      {
        title: "Categoria {{{id}}}",
        discriminators: { matcherType: "category" },
        schema: {
          type: "object",
          properties: {
            matcherType: { type: "string" },
            id: { type: "string" },
          },
        },
      },
      {
        title: "Cluster {{{value}}}",
        discriminators: { matcherType: "cluster" },
        schema: {
          type: "object",
          properties: {
            matcherType: { type: "string" },
            value: { type: "string" },
          },
        },
      },
    ],
  };

  test("labels an inline-union item by its active branch (discriminator match)", () => {
    expect(
      getArrayItemLabel(
        { matcherType: "category", id: "123" },
        0,
        matcherUnionSchema,
      ),
    ).toBe("Categoria 123");
    expect(
      getArrayItemLabel(
        { matcherType: "cluster", value: "45" },
        1,
        matcherUnionSchema,
      ),
    ).toBe("Cluster 45");
  });

  test("keeps the static branch prefix when Mustache fields are empty", () => {
    expect(
      getArrayItemLabel({ matcherType: "category" }, 0, matcherUnionSchema),
    ).toBe("Categoria");
  });

  test("falls back past a purely-Mustache branch title with empty data", () => {
    const schema: SchemaProperty = {
      type: "inline-union",
      inlineUnionBranches: [
        {
          title: "{{{value}}}",
          discriminators: { matcherType: "cluster" },
          schema: {
            type: "object",
            properties: {
              matcherType: { type: "string" },
              value: { type: "string" },
            },
          },
        },
      ],
    };
    expect(getArrayItemLabel({ matcherType: "cluster" }, 2, schema)).toBe(
      "Item 3",
    );
  });

  test("infers the branch by field presence when no discriminator matches", () => {
    const schema: SchemaProperty = {
      type: "inline-union",
      inlineUnionBranches: [
        {
          title: "Período {{{start}}}",
          schema: {
            type: "object",
            properties: { start: { type: "string" }, end: { type: "string" } },
          },
        },
        {
          title: "Produto {{{value}}}",
          schema: {
            type: "object",
            properties: { value: { type: "string" } },
          },
        },
      ],
    };
    expect(getArrayItemLabel({ value: "prod-9" }, 0, schema)).toBe(
      "Produto prod-9",
    );
  });

  test("labels a static (token-free) branch title verbatim", () => {
    const schema: SchemaProperty = {
      type: "inline-union",
      inlineUnionBranches: [
        {
          title: "Localização",
          discriminators: { kind: "location" },
          schema: {
            type: "object",
            properties: { kind: { type: "string" }, city: { type: "string" } },
          },
        },
      ],
    };
    expect(getArrayItemLabel({ kind: "location" }, 0, schema)).toBe(
      "Localização",
    );
  });

  // resolve-schema fills titleless branches with `Option N`; it must not shadow the item's own label.
  test("falls through a synthetic 'Option N' branch title to the field scan", () => {
    const schema: SchemaProperty = {
      type: "inline-union",
      inlineUnionBranches: [
        {
          title: "Option 1",
          discriminators: { name: "max-age" },
          schema: {
            type: "object",
            properties: {
              name: { type: "string" },
              maxAge: { type: "number" },
            },
          },
        },
      ],
    };
    expect(getArrayItemLabel({ name: "max-age", maxAge: 60 }, 0, schema)).toBe(
      "max-age",
    );
  });

  test("colliding inline-union items share a clean label (no positional suffix)", () => {
    const items = [
      { matcherType: "category", id: "10" },
      { matcherType: "category", id: "10" },
    ];
    expect(getArrayItemDisplayLabels(items, matcherUnionSchema)).toEqual([
      "Categoria 10",
      "Categoria 10",
    ]);
  });

  test("colliding items keep an identical base label (no positional suffix)", () => {
    // Items with no distinguishing field share a label — intentional: the
    // breadcrumb addresses an item by index (Crumb.itemIndex), never by a unique
    // label, so no positional " N" suffix is added.
    const itemSchema: SchemaProperty = {
      type: "object",
      title: "ProductSpecifications",
      properties: { body: { type: "string" } },
    };
    const specs = [{ body: "a" }, { body: "b" }];
    expect(getArrayItemLabel(specs[0], 0, itemSchema)).toBe(
      "ProductSpecifications",
    );
    expect(getArrayItemLabel(specs[1], 1, itemSchema)).toBe(
      "ProductSpecifications",
    );
  });
});

describe("getArrayItemDisplayLabels (no positional suffix)", () => {
  const schema: SchemaProperty = {
    type: "object",
    properties: { name: { type: "string" } },
  };

  test("keeps colliding base labels un-suffixed (display only)", () => {
    const items = [
      { name: "Cozinha – Festival da CASA" },
      { name: "Cozinha – Festival da CASA" },
    ];
    // getArrayItemLabels would return "... 1"/"... 2"; the display variant must not.
    expect(getArrayItemDisplayLabels(items, schema)).toEqual([
      "Cozinha – Festival da CASA",
      "Cozinha – Festival da CASA",
    ]);
  });

  test("still resolves distinct base labels", () => {
    const items = [{ name: "Alpha" }, { name: "Beta" }];
    expect(getArrayItemDisplayLabels(items, schema)).toEqual(["Alpha", "Beta"]);
  });
});

describe("getArrayItemImageSrc", () => {
  test("renders @image mustache from schema", () => {
    const item = {
      image: {
        mobile: "https://example.com/mobile.jpg",
        desktop: "https://example.com/desktop.jpg",
      },
    };
    const schema: SchemaProperty = {
      type: "object",
      image: "{{{image.mobile}}}",
    };
    expect(getArrayItemImageSrc(item, schema)).toBe(
      "https://example.com/mobile.jpg",
    );
  });

  test("rejects non-https rendered URLs", () => {
    const item = {
      image: { mobile: "http://example.com/mobile.jpg" },
    };
    const schema: SchemaProperty = {
      type: "object",
      image: "{{{image.mobile}}}",
    };
    expect(getArrayItemImageSrc(item, schema)).toBeUndefined();
  });

  test("unwraps a multivariate image whose variant value is an object", () => {
    const item = {
      matcher: ["/produtos/cheirinho"],
      image: {
        __resolveType: "site/flags/multivariate/desktopAndMobileImage.ts",
        variants: [
          {
            rule: { __resolveType: "website/matchers/always.ts" },
            value: {
              desktop: "https://example.com/desktop.jpg",
              mobile: "https://example.com/mobile.jpg",
            },
          },
        ],
      },
    };
    const schema: SchemaProperty = {
      type: "object",
      image: "{{{image.mobile}}}",
    };
    expect(getArrayItemImageSrc(item, schema)).toBe(
      "https://example.com/mobile.jpg",
    );
  });

  test("unwraps a v8 multivariate image whose variant value is in a lazy block", () => {
    const item = {
      image: {
        __resolveType: "multivariate",
        variants: [
          {
            rule: { __resolveType: "always" },
            value: {
              __resolveType: "lazy",
              value: {
                desktop: "https://example.com/desktop.jpg",
                mobile: "https://example.com/mobile.jpg",
              },
            },
          },
        ],
      },
    };
    const schema: SchemaProperty = {
      type: "object",
      image: "{{{image.mobile}}}",
    };
    expect(getArrayItemImageSrc(item, schema)).toBe(
      "https://example.com/mobile.jpg",
    );
  });

  test("prefers the always variant over an earlier targeted-rule variant", () => {
    const item = {
      matcher: ["/produtos/cheirinho"],
      image: {
        __resolveType: "site/flags/multivariate/desktopAndMobileImage.ts",
        variants: [
          {
            rule: { __resolveType: "website/matchers/device.ts" },
            value: { desktop: "https://example.com/targeted.jpg" },
          },
          {
            rule: { __resolveType: "website/matchers/always.ts" },
            value: { desktop: "https://example.com/default.jpg" },
          },
        ],
      },
    };
    const schema: SchemaProperty = {
      type: "object",
      image: "{{{image.desktop}}}",
    };
    expect(getArrayItemImageSrc(item, schema)).toBe(
      "https://example.com/default.jpg",
    );
  });

  test("recognizes the legacy $live always matcher as the default variant", () => {
    const item = {
      matcher: ["/produtos/cheirinho"],
      image: {
        __resolveType: "site/flags/multivariate/desktopAndMobileImage.ts",
        variants: [
          {
            rule: { __resolveType: "website/matchers/device.ts" },
            value: { desktop: "https://example.com/targeted.jpg" },
          },
          {
            rule: { __resolveType: "$live/matchers/MatchAlways.ts" },
            value: { desktop: "https://example.com/default.jpg" },
          },
        ],
      },
    };
    const schema: SchemaProperty = {
      type: "object",
      image: "{{{image.desktop}}}",
    };
    expect(getArrayItemImageSrc(item, schema)).toBe(
      "https://example.com/default.jpg",
    );
  });

  test("defaults to image.mobile when image is a nested object", () => {
    const item = {
      image: {
        mobile: "https://example.com/mobile.jpg",
      },
    };
    const schema: SchemaProperty = {
      type: "object",
      properties: {
        image: {
          type: "object",
          properties: {
            mobile: { type: "string", format: "image-uri" },
            desktop: { type: "string", format: "image-uri" },
          },
        },
      },
    };
    expect(getArrayItemImageSrc(item, schema)).toBe(
      "https://example.com/mobile.jpg",
    );
  });
});

describe("stripMustacheTokens", () => {
  test("strips triple-brace tokens, keeping static text", () => {
    expect(stripMustacheTokens("Categoria {{{id}}}")).toBe("Categoria");
  });

  test("strips double-brace tokens", () => {
    expect(stripMustacheTokens("Cluster {{value}}")).toBe("Cluster");
  });

  test("collapses whitespace left between multiple tokens", () => {
    expect(stripMustacheTokens("Período {{{start}}} — {{{end}}}")).toBe(
      "Período —",
    );
  });

  test("returns a token-free title unchanged", () => {
    expect(stripMustacheTokens("Localização")).toBe("Localização");
  });

  test("returns empty string for a purely-Mustache title", () => {
    expect(stripMustacheTokens("{{{value}}}")).toBe("");
    expect(stripMustacheTokens("")).toBe("");
  });
});

describe("renderMustacheTemplate", () => {
  test("supports dot paths", () => {
    expect(
      renderMustacheTemplate("{{{image.mobile}}}", {
        image: { mobile: "https://example.com/a.jpg" },
      }),
    ).toBe("https://example.com/a.jpg");
  });

  test("supports array indices in dot paths", () => {
    expect(
      renderMustacheTemplate("{{{banners.0.desktop.image}}}", {
        banners: [{ desktop: { image: "https://example.com/a.jpg" } }],
      }),
    ).toBe("https://example.com/a.jpg");
  });
});

describe("getArrayItemOptionSource", () => {
  const picker: SchemaProperty = {
    type: "string",
    format: "dynamic-options",
    options: "site/loaders/options/products.ts",
  };

  test("a string item that is itself a picker", () => {
    expect(getArrayItemOptionSource(picker)).toEqual({
      loaderPath: "site/loaders/options/products.ts",
    });
  });

  test("the picker field named by titleBy", () => {
    expect(
      getArrayItemOptionSource({
        type: "object",
        titleBy: "product",
        properties: { product: picker, note: { type: "string" } },
      }),
    ).toEqual({
      loaderPath: "site/loaders/options/products.ts",
      key: "product",
    });
  });

  test("the only field of an object item", () => {
    expect(
      getArrayItemOptionSource({
        type: "object",
        properties: { product: picker },
      }),
    ).toEqual({
      loaderPath: "site/loaders/options/products.ts",
      key: "product",
    });
  });

  test("nothing when the label field is not a picker", () => {
    expect(
      getArrayItemOptionSource({
        type: "object",
        titleBy: "note",
        properties: { product: picker, note: { type: "string" } },
      }),
    ).toBeUndefined();
  });

  test("nothing for a mustache titleBy or several fields without titleBy", () => {
    expect(
      getArrayItemOptionSource({
        type: "object",
        titleBy: "{{product}} {{note}}",
        properties: { product: picker, note: { type: "string" } },
      }),
    ).toBeUndefined();
    expect(
      getArrayItemOptionSource({
        type: "object",
        properties: { product: picker, note: { type: "string" } },
      }),
    ).toBeUndefined();
  });

  test("nothing for a dynamic-options field without a loader", () => {
    expect(
      getArrayItemOptionSource({ type: "string", format: "dynamic-options" }),
    ).toBeUndefined();
    expect(getArrayItemOptionSource({ type: "string" })).toBeUndefined();
    expect(getArrayItemOptionSource(undefined)).toBeUndefined();
  });
});

describe("getArrayItemOptionValue", () => {
  const loaderPath = "site/loaders/options/products.ts";

  test("reads the item itself", () => {
    expect(getArrayItemOptionValue("123", { loaderPath })).toBe("123");
    expect(getArrayItemOptionValue(123, { loaderPath })).toBe("123");
  });

  test("reads the field of an object item", () => {
    expect(
      getArrayItemOptionValue(
        { product: "123" },
        { loaderPath, key: "product" },
      ),
    ).toBe("123");
  });

  test("nothing for empty or missing values", () => {
    expect(getArrayItemOptionValue("  ", { loaderPath })).toBeUndefined();
    expect(getArrayItemOptionValue(null, { loaderPath })).toBeUndefined();
    expect(
      getArrayItemOptionValue({}, { loaderPath, key: "product" }),
    ).toBeUndefined();
    expect(
      getArrayItemOptionValue("123", { loaderPath, key: "product" }),
    ).toBeUndefined();
    expect(
      getArrayItemOptionValue(["123"], { loaderPath, key: "product" }),
    ).toBeUndefined();
  });
});
