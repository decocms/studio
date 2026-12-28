import { describe, expect, it } from "bun:test";
import {
  filterPagePickerEntries,
  limitPagePickerEntries,
  pageMatchScore,
  type PagePickerEntries,
} from "./page-picker-filter";

const header = {
  key: "header-global",
  name: "Header",
  resolveType: "site/Header.tsx",
};
const footer = {
  key: "footer",
  name: "Footer",
  resolveType: "site/Footer.tsx",
};

const entries: PagePickerEntries = {
  pages: [
    { key: "about", name: "About", path: "/about" },
    { key: "men-jewelry", name: "Men jewelry", path: "/jewelry/necklaces/men" },
    { key: "men", name: "Men", path: "/men" },
    { key: "home", name: "Home", path: "/" },
  ],
  routes: ["/Account", "/checkout"],
  globalSections: [header, footer],
  globalLoaders: [
    { key: "menu-loader", title: "Menu", resolveType: "site/loaders/menu.ts" },
  ],
};

describe("filterPagePickerEntries", () => {
  it("returns every entry, untouched, for an empty search", () => {
    expect(filterPagePickerEntries(entries, "")).toBe(entries);
  });

  it("ranks the closer page first and drops pages that don't match", () => {
    const { pages } = filterPagePickerEntries(entries, "men");
    expect(pages.map((page) => page.key)).toEqual(["men", "men-jewelry"]);
  });

  it("matches routes, sections and loaders case-insensitively", () => {
    const shown = filterPagePickerEntries(entries, "ACCOUNT");
    expect(shown.routes).toEqual(["/Account"]);
    expect(filterPagePickerEntries(entries, "header").globalSections).toEqual([
      header,
    ]);
    // A section or loader also matches by key and by type.
    expect(
      filterPagePickerEntries(entries, "site/footer").globalSections,
    ).toEqual([footer]);
    expect(
      filterPagePickerEntries(entries, "menu-loader").globalLoaders,
    ).toEqual(entries.globalLoaders);
  });

  it("finds nothing for a search no entry holds", () => {
    expect(filterPagePickerEntries(entries, "zzz")).toEqual({
      pages: [],
      routes: [],
      globalSections: [],
      globalLoaders: [],
    });
  });
});

describe("pageMatchScore", () => {
  it("scores an exact match above a deeper leaf segment, and a miss as 0", () => {
    expect(pageMatchScore("Men", "/men", "men")).toBe(100);
    expect(pageMatchScore("Men jewelry", "/jewelry/necklaces/men", "men")).toBe(
      95,
    );
    expect(pageMatchScore("About", "/about", "men")).toBe(0);
  });
});

describe("limitPagePickerEntries", () => {
  const many: PagePickerEntries = {
    pages: Array.from({ length: 5 }, (_, i) => ({
      key: `p${i}`,
      name: `Page ${i}`,
      path: `/p${i}`,
    })),
    routes: ["/a", "/b", "/c"],
    globalSections: [header],
    globalLoaders: [],
  };

  it("keeps groups within the limit as they are", () => {
    const { shown, hidden } = limitPagePickerEntries(many, 5);
    expect(shown.pages).toBe(many.pages);
    expect(shown.routes).toBe(many.routes);
    expect(hidden).toBe(0);
  });

  it("cuts every group to the limit and counts what it left out", () => {
    const { shown, hidden } = limitPagePickerEntries(many, 2);
    expect(shown.pages.map((page) => page.key)).toEqual(["p0", "p1"]);
    expect(shown.routes).toEqual(["/a", "/b"]);
    expect(shown.globalSections).toEqual([header]);
    expect(hidden).toBe(3 + 1);
  });

  it("keeps the entry the preview shows even past the limit", () => {
    const { shown, hidden } = limitPagePickerEntries(many, 2, "page:p4");
    expect(shown.pages.map((page) => page.key)).toEqual(["p0", "p1", "p4"]);
    expect(hidden).toBe(2 + 1);
  });
});
