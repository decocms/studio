import { describe, expect, test } from "bun:test";
import type { FileConfigInfo } from "@/hooks/use-file-configs";
import {
  managedSiteConfig,
  matchSiteSlugConfig,
} from "./match-site-slug-config";

function config(
  id: string,
  overrides: Partial<FileConfigInfo>,
): FileConfigInfo {
  return {
    id,
    name: id,
    description: null,
    bucket: `${id}-bucket`,
    region: "auto",
    endpoint: null,
    forcePathStyle: false,
    prefix: null,
    publicUrlBase: null,
    credentialType: "static",
    refreshUrl: null,
    siteSlug: null,
    createdBy: "test",
    createdAt: "2026-01-01T00:00:00.000Z",
    updatedBy: "test",
    updatedAt: "2026-01-01T00:00:00.000Z",
    ...overrides,
  };
}

describe("matchSiteSlugConfig", () => {
  test("matches managed siteSlug", () => {
    const matching = config("managed", { siteSlug: "storefront" });
    expect(
      matchSiteSlugConfig(
        [config("other", { siteSlug: "other" }), matching],
        "storefront",
      ),
    ).toBe(matching);
  });

  test("matches bucket named after the slug", () => {
    const matching = config("bucket", { bucket: "storefront" });
    expect(matchSiteSlugConfig([matching], "storefront")).toBe(matching);
  });

  test("matches deco-assets bucket named after the slug", () => {
    const matching = config("assets", { bucket: "deco-assets-storefront" });
    expect(matchSiteSlugConfig([matching], "storefront")).toBe(matching);
  });

  test("matches case-insensitively", () => {
    const matching = config("mixed", {
      bucket: "DECO-ASSETS-StoreFront",
      siteSlug: "STOREFRONT",
    });
    expect(matchSiteSlugConfig([matching], "storefront")).toBe(matching);
  });

  test("returns null for an empty slug", () => {
    expect(matchSiteSlugConfig([config("one", {})], "")).toBeNull();
  });

  test("returns null when nothing matches", () => {
    expect(
      matchSiteSlugConfig([config("one", { siteSlug: "other" })], "storefront"),
    ).toBeNull();
  });

  test("returns the first matching config", () => {
    const first = config("first", { siteSlug: "storefront" });
    const second = config("second", { bucket: "storefront" });
    expect(matchSiteSlugConfig([first, second], "storefront")).toBe(first);
  });
});

test("explicit project storage overrides automatic site matching", () => {
  const managed = config("managed", { siteSlug: "storefront" });
  const custom = config("custom", { bucket: "media-library" });
  expect(matchSiteSlugConfig([managed, custom], "storefront", "custom")).toBe(
    custom,
  );
  expect(matchSiteSlugConfig([custom], null, "custom")).toBe(custom);
});

test("a missing explicit storage does not fall back to a different bucket", () => {
  const managed = config("managed", { siteSlug: "storefront" });
  expect(matchSiteSlugConfig([managed], "storefront", "deleted")).toBeNull();
  expect(matchSiteSlugConfig([managed], "storefront", null)).toBe(managed);
});

test("with preferOwnBucket, a client's own bucket for the site goes before the managed one", () => {
  const managed = config("managed", {
    credentialType: "managed",
    siteSlug: "storefront",
  });
  const own = config("own", { bucket: "storefront" });
  expect(matchSiteSlugConfig([managed, own], "storefront", null, true)).toBe(
    own,
  );
  expect(matchSiteSlugConfig([managed], "storefront", null, true)).toBe(
    managed,
  );
  // Without it (flag off) the first match still wins, as before the flag.
  expect(matchSiteSlugConfig([managed, own], "storefront")).toBe(managed);
});

describe("managedSiteConfig", () => {
  const managed = config("managed", {
    credentialType: "managed",
    siteSlug: "StoreFront",
  });

  test("finds the site's managed bucket", () => {
    expect(
      managedSiteConfig(
        [config("own", { bucket: "storefront" }), managed],
        "storefront",
      ),
    ).toBe(managed);
  });

  test("never answers another site's or a client's bucket", () => {
    const otherSite = config("other", {
      credentialType: "managed",
      siteSlug: "other",
    });
    const ownWithSlug = config("own", { siteSlug: "storefront" });
    expect(
      managedSiteConfig([otherSite, ownWithSlug], "storefront"),
    ).toBeNull();
    expect(managedSiteConfig([managed], null)).toBeNull();
  });
});
