import { afterAll, beforeAll, describe, expect, it, spyOn } from "bun:test";
import type { StudioContext } from "../core/studio-context";
import { getSettings, setGlobalSettings } from "../settings";
import { projectAnalyticsSiteId, provenAnalyticsSiteId } from "./site-id";

const ORG = "org_1";
/** The collector's (decocms/analytics `ID_SHAPE`). */
const ID_SHAPE = /^[a-z0-9][a-z0-9-]{0,62}$/;

function ctx(
  over: {
    row?: Record<string, unknown> | null;
    project?: Record<string, unknown> | null;
  } = {},
): StudioContext {
  return {
    storage: {
      orgSites: {
        getBySlug: async () =>
          over.row === null
            ? null
            : {
                slug: "acme",
                organizationId: ORG,
                projectId: "p1",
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

const registered = (id: string) => () =>
  Response.json({ registered: true, config: { id, modules: [] } });
const unregistered = () => Response.json({ registered: false });
const unhosted = () =>
  Response.json(
    { error: "not_found", message: "unknown site: acme" },
    { status: 404 },
  );
const down = () => new Response("down", { status: 500 });

/** The answer with deco.cx and the control-plane faked; any other call fails. */
async function resolve(
  c: StudioContext,
  deco: () => Response,
  controlPlane: () => Response = down,
) {
  const urls: string[] = [];
  const errors = spyOn(console, "error").mockImplementation(() => {});
  const fetchSpy = spyOn(globalThis, "fetch").mockImplementation((async (
    input: string,
  ) => {
    urls.push(input);
    if (input.startsWith("https://deco.test/")) return deco();
    if (input.startsWith("https://cp.test/")) return controlPlane();
    throw new Error(`unexpected ${input}`);
  }) as unknown as typeof fetch);
  try {
    const answer = await provenAnalyticsSiteId(c, ORG, "acme");
    return { answer: "id" in answer ? answer.id : answer.code, urls };
  } finally {
    fetchSpy.mockRestore();
    errors.mockRestore();
  }
}

const sites =
  (...ids: unknown[]) =>
  () =>
    Response.json(ids.map((id) => ({ id })));

describe("provenAnalyticsSiteId", () => {
  const original = getSettings();
  const configured = {
    ...original,
    decoSupabaseUrl: "https://deco.test",
    decoSupabaseServiceKey: "test",
    controlplaneRestUrl: "https://cp.test",
    controlplaneServiceToken: "test",
  };
  beforeAll(() => setGlobalSettings(configured));
  afterAll(() => setGlobalSettings(original));

  it("answers s<n> for a deco.cx site the organization imported", async () => {
    for (const source of ["deco-import", "manual"]) {
      for (const state of [registered("s42"), unregistered]) {
        const { answer, urls } = await resolve(
          ctx({ row: { source } }),
          sites(42),
          state,
        );
        expect(answer).toBe("s42");
        expect(urls[0]).toContain("name=ilike.acme&");
      }
    }
  });

  it("refuses a deco.cx site whose slug was only claimed with a project", async () => {
    for (const source of ["project-create", "backfill"]) {
      const { answer } = await resolve(
        ctx({ row: { source } }),
        sites(42),
        registered("s42"),
      );
      expect(answer).toBe("analytics_site_unproven");
    }
  });

  it("refuses when the control-plane has another id, or no such site", async () => {
    for (const state of [registered("s7"), registered("acme"), unhosted]) {
      const { answer } = await resolve(ctx(), sites(42), state);
      expect(answer).toBe("analytics_site_unproven");
    }
  });

  it("refuses an ambiguous or malformed deco.cx answer", async () => {
    for (const ids of [[42, 43], ["42"], [null], [0], [-1], [1.5]]) {
      const { answer } = await resolve(ctx(), sites(...ids), unregistered);
      expect(answer).toBe("analytics_site_unproven");
    }
  });

  it("answers no id while either system can't be asked", async () => {
    expect((await resolve(ctx(), down)).answer).toBe(
      "analytics_site_unavailable",
    );
    expect((await resolve(ctx(), sites(42), down)).answer).toBe(
      "analytics_site_unavailable",
    );
    setGlobalSettings({ ...configured, decoSupabaseUrl: undefined });
    try {
      expect((await resolve(ctx(), sites())).answer).toBe(
        "analytics_site_unavailable",
      );
    } finally {
      setGlobalSettings(configured);
    }
  });

  it("uses the registration ANALYTICS_INSTALL stored, only in the shape it writes", async () => {
    const withId = (id: string) =>
      ctx({ project: { metadata: { decoAnalytics: { id, key: "dq_x" } } } });
    const { answer, urls } = await resolve(withId("d-acme-com-1a2b3c4d"), down);
    expect(answer).toBe("d-acme-com-1a2b3c4d");
    expect(urls).toEqual([]);
    for (const id of ["s42", "acme", "d-A", "d-", `d-${"a".repeat(62)}`]) {
      expect((await resolve(withId(id), sites())).answer).toBe(
        "analytics_site_unproven",
      );
    }
  });

  it("refuses a site that isn't linked to a project of the organization", async () => {
    for (const c of [
      ctx({ row: null }),
      ctx({ row: { organizationId: "org_2" } }),
      ctx({ row: { organizationId: null } }),
      ctx({ row: { projectId: null } }),
      ctx({ project: null }),
      ctx({ project: { organization_id: "org_2" } }),
    ]) {
      const { answer, urls } = await resolve(c, sites(42), registered("s42"));
      expect(answer).toBe("analytics_site_unproven");
      expect(urls).toEqual([]);
    }
  });

  it("gives a new project its own id, in no other kind's shape", async () => {
    const { answer } = await resolve(
      ctx({ row: { source: "project-create" } }),
      sites(),
    );
    expect(answer).toBe(projectAnalyticsSiteId("p1"));
    expect(answer).toMatch(ID_SHAPE);
    expect(answer).toMatch(/^p-[0-9a-f]{32}$/);
    expect(projectAnalyticsSiteId("p2")).not.toBe(answer);
  });
});
