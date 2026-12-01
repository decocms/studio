import { describe, expect, test } from "bun:test";
import { fieldDeepLinkTarget } from "./field-deep-link";
import type { SchemaProperty } from "./resolve-schema";
import {
  resolveActiveFieldKey,
  resolveArrayItemSelection,
} from "./schema-form-breadcrumb";

const link: SchemaProperty = {
  type: "object",
  properties: {
    label: { type: "string", title: "Label" },
    href: { type: "string", title: "Href" },
  },
};

const banner: SchemaProperty = {
  type: "object",
  titleBy: "title",
  properties: {
    title: { type: "string", title: "Title" },
    links: { type: "array", title: "Links", items: link },
  },
};

const section: SchemaProperty = {
  type: "object",
  properties: {
    title: { type: "string", title: "Title" },
    layout: {
      type: "object",
      title: "Layout",
      properties: {
        spacing: {
          type: "object",
          title: "Spacing",
          properties: { top: { type: "number", title: "Top" } },
        },
        cards: { type: "array", title: "Cards", items: link },
      },
    },
    banners: { type: "array", title: "Banners", items: banner },
  },
};

const value = {
  title: "Hello",
  layout: {
    spacing: { top: 8 },
    cards: [{ label: "One" }, { label: "Two" }],
  },
  banners: [
    { title: "Summer", links: [{ label: "Shop" }] },
    { title: "Winter", links: [{ label: "Buy" }, { label: "See" }] },
  ],
};

describe("fieldDeepLinkTarget", () => {
  test("a top-level field needs no drill and no open group", () => {
    expect(fieldDeepLinkTarget("title", section, value)).toEqual({
      crumbs: [],
      expandedPaths: [],
    });
  });

  test("opens every object group on the way, not the target itself", () => {
    expect(fieldDeepLinkTarget("layout.spacing.top", section, value)).toEqual({
      crumbs: [],
      expandedPaths: ["layout", "layout.spacing"],
    });
    expect(
      fieldDeepLinkTarget("layout.spacing", section, value).expandedPaths,
    ).toEqual(["layout"]);
  });

  test("drills into each array item on the path, by key and index", () => {
    const { crumbs, expandedPaths } = fieldDeepLinkTarget(
      "banners.1.links.0.label",
      section,
      value,
    );
    expect(expandedPaths).toEqual([]);
    expect(crumbs).toEqual([
      { label: "Winter", itemIndex: 1, fieldKey: "banners" },
      { label: "Buy", itemIndex: 0, fieldKey: "links" },
    ]);
  });

  test("the trail resolves to the linked item in the form's own resolver", () => {
    const { crumbs } = fieldDeepLinkTarget(
      "banners.1.links.0.label",
      section,
      value,
    );
    const keys = Object.keys(section.properties!);
    expect(
      resolveActiveFieldKey(keys, section.properties!, value, crumbs),
    ).toBe("banners");
    const outer = resolveArrayItemSelection(
      "Banners",
      crumbs,
      value.banners,
      banner,
      null,
      "banners",
    );
    expect(outer?.index).toBe(1);
    const inner = resolveArrayItemSelection(
      "Links",
      outer!.innerPath,
      value.banners[1]!.links,
      link,
      null,
      "links",
    );
    expect(inner?.index).toBe(0);
  });

  test("an array inside an object group opens the group and drills the item", () => {
    expect(fieldDeepLinkTarget("layout.cards.1.label", section, value)).toEqual(
      {
        crumbs: [{ label: "Two", itemIndex: 1, fieldKey: "cards" }],
        expandedPaths: ["layout"],
      },
    );
  });

  test("stops at what doesn't exist instead of guessing", () => {
    expect(fieldDeepLinkTarget("banners.7.title", section, value)).toEqual({
      crumbs: [],
      expandedPaths: [],
    });
    expect(fieldDeepLinkTarget("banners.x", section, value).crumbs).toEqual([]);
    expect(fieldDeepLinkTarget("nope.title", section, value)).toEqual({
      crumbs: [],
      expandedPaths: [],
    });
    expect(fieldDeepLinkTarget("", section, value)).toEqual({
      crumbs: [],
      expandedPaths: [],
    });
  });

  test("reads through a Lazy<T> wrapper", () => {
    const lazySection: SchemaProperty = {
      type: "object",
      properties: {
        content: {
          type: "object",
          lazy: true,
          properties: { value: banner },
        },
      },
    };
    const lazyValue = {
      content: {
        __resolveType: "lazy",
        value: { title: "Lazy", links: [{ label: "A" }] },
      },
    };
    expect(
      fieldDeepLinkTarget("content.links.0.label", lazySection, lazyValue),
    ).toEqual({
      crumbs: [{ label: "A", itemIndex: 0, fieldKey: "links" }],
      expandedPaths: ["content"],
    });
  });
});
