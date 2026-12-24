import { describe, expect, test } from "bun:test";
import {
  metadataKeptOnClear,
  replaceClientMetadata,
  stripServerManagedMetadata,
} from "./strip-server-managed-metadata";

describe("stripServerManagedMetadata", () => {
  test("removes sandboxMap without mutating the caller's metadata", () => {
    const metadata = {
      instructions: "Keep me",
      sandboxMap: { user: { branch: {} } },
    };

    expect(stripServerManagedMetadata(metadata)).toEqual({
      instructions: "Keep me",
    });
    expect(metadata).toHaveProperty("sandboxMap");
  });

  test("preserves null and undefined", () => {
    expect(stripServerManagedMetadata(null)).toBeNull();
    expect(stripServerManagedMetadata(undefined)).toBeUndefined();
  });

  test("removes the Blocks v8 site switch, so only its admin field writes it", () => {
    expect(
      stripServerManagedMetadata({ fastPreview: true, blocksV8: true }),
    ).toEqual({ fastPreview: true });
  });

  test("removes the Deco Analytics registration, so a client can't point it at another site", () => {
    expect(
      stripServerManagedMetadata({
        fastPreview: true,
        decoAnalytics: { id: "d-other-site", key: "dq_x" },
      }),
    ).toEqual({ fastPreview: true });
  });
});

test("stripServerManagedMetadata removes the drafts an old tab sends", () => {
  expect(
    stripServerManagedMetadata({ fastPreview: true, releases: [] }),
  ).toEqual({ fastPreview: true });
});

describe("metadataKeptOnClear", () => {
  test("keeps the server-managed keys and the site slug", () => {
    expect(
      metadataKeptOnClear({
        instructions: "dropped",
        sandboxMap: { u: {} },
        siteSlug: "acme",
        blocksV8: true,
      }),
    ).toEqual({ sandboxMap: { u: {} }, siteSlug: "acme", blocksV8: true });
  });

  test("is null when there is nothing to keep", () => {
    expect(metadataKeptOnClear({ instructions: "x" })).toBeNull();
    expect(metadataKeptOnClear(null)).toBeNull();
  });
});

describe("replaceClientMetadata", () => {
  const existing = {
    siteSlug: "s",
    decoAnalytics: { id: "s_own", key: "dq_own" },
    note: "old",
  };

  test("keeps stored server-managed keys and ignores the client's", () => {
    expect(
      replaceClientMetadata(existing, {
        note: "new",
        decoAnalytics: { id: "s_other", key: "dq_x" },
      }),
    ).toEqual({ note: "new", decoAnalytics: existing.decoAnalytics });
  });

  test("a clear keeps only the server-managed keys and the slug", () => {
    expect(replaceClientMetadata(existing, null)).toEqual({
      siteSlug: "s",
      decoAnalytics: existing.decoAnalytics,
    });
  });
});
