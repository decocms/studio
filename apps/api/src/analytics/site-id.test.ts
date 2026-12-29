import { describe, expect, it, spyOn } from "bun:test";
import type { StudioContext } from "../core/studio-context";
import { provenAnalyticsSiteId } from "./site-id";

const ORG = "org_1";
/** The collector's (decocms/analytics `ID_SHAPE`). */
const ID_SHAPE = /^[a-z0-9][a-z0-9-]{0,62}$/;

/** Only `org_sites` and the project: a read of anything else throws. */
function ctx(
  over: {
    row?: Record<string, unknown> | null;
    project?: Record<string, unknown> | null;
  } = {},
): StudioContext {
  return {
    storage: {
      orgSites: {
        getBySlug: async (slug: string) =>
          over.row === null
            ? null
            : {
                slug,
                organizationId: ORG,
                projectId: "p1",
                linkedAt: "2026-05-01T00:00:00.000Z",
                source: "deco-import",
                ...over.row,
              },
      },
      virtualMcps: {
        findById: async () =>
          over.project === null
            ? null
            : { id: "p1", organization_id: ORG, metadata: {}, ...over.project },
      },
    },
  } as unknown as StudioContext;
}

async function resolve(c: StudioContext, site = "acme") {
  const fetchSpy = spyOn(globalThis, "fetch");
  try {
    const answer = await provenAnalyticsSiteId(c, ORG, site);
    expect(fetchSpy).not.toHaveBeenCalled();
    return "id" in answer ? answer.id : answer.code;
  } finally {
    fetchSpy.mockRestore();
  }
}

describe("provenAnalyticsSiteId", () => {
  it("answers the slug, asking no other system", async () => {
    for (const source of [
      "deco-import",
      "manual",
      "project-create",
      "backfill",
    ]) {
      expect(await resolve(ctx({ row: { source } }))).toBe("acme");
    }
    for (const slug of ["s42x", "shop", "dshop", "s", "4s2", "a".repeat(60)]) {
      const answer = await resolve(ctx(), slug);
      expect(answer).toBe(slug);
      expect(answer).toMatch(ID_SHAPE);
    }
  });

  it("answers the slug of a site registered by its domain too", async () => {
    const metadata = { decoAnalytics: { id: "d-acme-1a2b3c4d", key: "dq_x" } };
    expect(await resolve(ctx({ project: { metadata } }))).toBe("acme");
  });

  it("refuses a slug that looks like another kind of id, or isn't a slug", async () => {
    for (const slug of [
      "s42",
      "s0",
      "d-shop",
      "p-shop",
      "a".repeat(61),
      "acme.com",
      "Acme",
      "-acme",
    ]) {
      expect([slug, await resolve(ctx(), slug)]).toEqual([
        slug,
        "analytics_site_unproven",
      ]);
    }
  });

  it("refuses a site that isn't linked to a project of the organization", async () => {
    for (const over of [
      { row: null },
      { row: { organizationId: "org_2" } },
      { row: { organizationId: null } },
      { row: { projectId: null } },
      { row: { linkedAt: null } },
      { project: null },
      { project: { organization_id: "org_2" } },
    ]) {
      expect(await resolve(ctx(over))).toBe("analytics_site_unproven");
    }
  });
});
