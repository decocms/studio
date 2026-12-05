import { describe, expect, it } from "bun:test";
import { memberProjectScope, siteVerdict } from "./cms-access";

const none = () => undefined;

describe("memberProjectScope", () => {
  it("leaves API keys and admins unscoped", () => {
    const scoped = { projects: ["p1"] };
    expect(
      memberProjectScope({
        apiKey: true,
        role: "editor",
        authPermissions: scoped,
        rolePermissions: () => scoped,
      }),
    ).toBeNull();
    expect(
      memberProjectScope({
        apiKey: false,
        role: "owner,editor",
        authPermissions: scoped,
        rolePermissions: () => scoped,
      }),
    ).toBeNull();
  });

  it("prefers the permission map resolved at auth time for the organization", () => {
    expect(
      memberProjectScope({
        apiKey: false,
        role: "editor",
        authPermissions: { projects: ["p1"] },
        rolePermissions: () => ({ projects: ["p2"] }),
      }),
    ).toEqual(["p1"]);
  });

  it("reads a built-in role without a stored statement as unscoped", () => {
    expect(
      memberProjectScope({
        apiKey: false,
        role: "user",
        authPermissions: null,
        rolePermissions: none,
      }),
    ).toBeNull();
  });

  it("keeps an empty list as no project at all", () => {
    expect(
      memberProjectScope({
        apiKey: false,
        role: "editor",
        authPermissions: null,
        rolePermissions: () => ({ projects: [] }),
      }),
    ).toEqual([]);
  });
});

describe("siteVerdict", () => {
  const row = {
    slug: "acme",
    organizationId: "org_1",
    projectId: "p1",
    project: {
      id: "p1",
      title: "Acme",
      metadata: {
        previewServerUrl: 7,
        productionUrl: " https://www.acme.example/a?b=c ",
        blocksV8: "true",
      },
    },
  };
  const all = new Set([
    "CMS_READ",
    "CMS_WRITE",
    "CMS_SITE_TOKEN_ISSUE",
  ] as const);

  it("answers the project with only the preview origin", () => {
    expect(
      siteVerdict({
        row,
        scope: null,
        granted: all,
        cmsPlan: "yes",
        blocked: false,
      }).project,
    ).toEqual({
      id: "p1",
      title: "Acme",
      previewOrigin: "https://www.acme.example",
      previewServerOrigin: null,
      productionOrigin: "https://www.acme.example",
      blocksV8: false,
      fastPreviewInPlace: false,
      assetStorageConfigId: null,
    });
  });

  it("keeps only http(s) origins", () => {
    const project = siteVerdict({
      row: {
        ...row,
        project: {
          ...row.project,
          metadata: {
            previewServerUrl: "javascript:alert(1)",
            productionUrl: "data:text/html,x",
          },
        },
      },
      scope: null,
      granted: all,
      cmsPlan: "yes",
      blocked: false,
    }).project;
    expect(project?.previewOrigin).toBeNull();
    expect(project?.previewServerOrigin).toBeNull();
    expect(project?.productionOrigin).toBeNull();
  });

  it("answers the gates in their order", () => {
    const verdict = (over: Partial<Parameters<typeof siteVerdict>[0]>) =>
      siteVerdict({
        row,
        scope: null,
        granted: all,
        cmsPlan: "yes",
        blocked: false,
        ...over,
      }).deny.write;
    expect(
      verdict({ scope: [], granted: new Set(), cmsPlan: "no", blocked: true }),
    ).toBe("project_not_allowed");
    expect(verdict({ granted: new Set(), cmsPlan: "no", blocked: true })).toBe(
      "forbidden",
    );
    expect(verdict({ cmsPlan: "no", blocked: true })).toBe(
      "feature_not_in_plan",
    );
    expect(verdict({ blocked: true })).toBe("org_blocked");
    expect(verdict({})).toBeNull();
  });

  it("checks no scope for a site with no project", () => {
    const verdict = siteVerdict({
      row: { ...row, projectId: null, project: null },
      scope: [],
      granted: all,
      cmsPlan: "yes",
      blocked: false,
    });
    expect(verdict.allowed.read).toBe(true);
    expect(verdict.project).toBeNull();
  });
});
