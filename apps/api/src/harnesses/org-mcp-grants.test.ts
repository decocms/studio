import { describe, expect, it } from "bun:test";
import type { Permission } from "@/storage/types";
import { resolveRunCmsKeys } from "@/tools/task-board/task-run-context";
import {
  cmsKeyGrantsFor,
  connectionGrantsFor,
  selfToolGrantsFor,
} from "./org-mcp-grants";

describe("connectionGrantsFor", () => {
  const ids = ["conn_a", "conn_b"];

  it("gives an owner every candidate connection — they bypass the check anyway", () => {
    expect(
      connectionGrantsFor({
        role: "owner",
        roleStatements: [],
        connectionIds: ids,
      }),
    ).toEqual({ conn_a: ["*"], conn_b: ["*"] });
  });

  it("gives an admin the same, including through a comma-joined role", () => {
    expect(
      connectionGrantsFor({
        role: "billing-manager,admin",
        roleStatements: [],
        connectionIds: ids,
      }),
    ).toEqual({ conn_a: ["*"], conn_b: ["*"] });
  });

  it("gives a member nothing when no role grants a connection — as the proxy would", () => {
    expect(
      connectionGrantsFor({
        role: "user",
        roleStatements: [],
        connectionIds: ids,
      }),
    ).toEqual({});
  });

  it("keeps a partial grant partial", () => {
    expect(
      connectionGrantsFor({
        role: "support",
        roleStatements: [{ conn_a: ["VTEX_LIST_BRANDS", "VTEX_LIST_SKUS"] }],
        connectionIds: ids,
      }),
    ).toEqual({ conn_a: ["VTEX_LIST_BRANDS", "VTEX_LIST_SKUS"] });
  });

  it("unions across roles, and a wildcard subsumes named tools", () => {
    expect(
      connectionGrantsFor({
        role: "support,analyst",
        roleStatements: [{ conn_a: ["VTEX_LIST_BRANDS"] }, { conn_a: ["*"] }],
        connectionIds: ids,
      }),
    ).toEqual({ conn_a: ["*"] });
  });

  it("ignores grants for connections the run is not mounting", () => {
    expect(
      connectionGrantsFor({
        role: "support",
        roleStatements: [{ conn_elsewhere: ["*"], self: ["*"] }],
        connectionIds: ids,
      }),
    ).toEqual({});
  });
});

describe("connectionGrantsFor with scopes and denials", () => {
  const ids = ["conn_a", "conn_b"];

  it("gives every connection the connections scope covers, less its denials", () => {
    expect(
      connectionGrantsFor({
        role: "team",
        roleStatements: [
          { connections: ["*", "!conn_b"], conn_a: ["!DELETE"] },
        ],
        connectionIds: ids,
      }),
    ).toEqual({ conn_a: ["*", "!DELETE"] });
  });

  it("carries a per-tool denial into the key", () => {
    expect(
      connectionGrantsFor({
        role: "team",
        roleStatements: [{ conn_a: ["*", "!DELETE"] }],
        connectionIds: ids,
      }),
    ).toEqual({ conn_a: ["*", "!DELETE"] });
  });

  it("lets another role grant what one role denies", () => {
    expect(
      connectionGrantsFor({
        role: "team,ops",
        roleStatements: [
          { connections: ["*", "!conn_b"] },
          { conn_b: ["READ"] },
        ],
        connectionIds: ids,
      }),
    ).toEqual({ conn_a: ["*"], conn_b: ["READ"] });
  });
});

describe("selfToolGrantsFor", () => {
  const toolNames = [
    "TASK_ADD_REPO",
    "generate_image",
    "COLLECTION_VIRTUAL_MCP_LIST",
    "COLLECTION_VIRTUAL_MCP_DELETE",
  ];
  const runScoped = new Set(["TASK_ADD_REPO"]);

  it("gives an admin everything the run serves", () => {
    expect(
      selfToolGrantsFor({
        role: "admin",
        roleStatements: [],
        toolNames,
        runScoped,
      }),
    ).toEqual(toolNames);
  });

  // Without the cut a chat's key would let a read-only member delete agents.
  it("cuts a custom role down to basic usage plus its own grants", () => {
    expect(
      selfToolGrantsFor({
        role: "viewer",
        roleStatements: [{ self: ["MONITORING_STATS"] }],
        toolNames,
        runScoped,
      }),
    ).toEqual([
      "TASK_ADD_REPO",
      "generate_image",
      "COLLECTION_VIRTUAL_MCP_LIST",
    ]);
  });

  it("honors what the custom role grants under self", () => {
    expect(
      selfToolGrantsFor({
        role: "agent-admin",
        roleStatements: [{ self: ["COLLECTION_VIRTUAL_MCP_DELETE"] }],
        toolNames,
        runScoped,
      }),
    ).toContain("COLLECTION_VIRTUAL_MCP_DELETE");
    expect(
      selfToolGrantsFor({
        role: "everything",
        roleStatements: [{ self: ["*"] }],
        toolNames,
        runScoped,
      }),
    ).toEqual(toolNames);
  });

  it("gives the built-in user role its extra grants (agents:manage)", () => {
    expect(
      selfToolGrantsFor({
        role: "user",
        roleStatements: [],
        toolNames,
        runScoped,
      }),
    ).toEqual(toolNames);
  });

  it("keeps run-scoped tools whatever the role", () => {
    expect(
      selfToolGrantsFor({
        role: undefined,
        roleStatements: [],
        toolNames: ["TASK_ADD_REPO", "COLLECTION_VIRTUAL_MCP_DELETE"],
        runScoped,
      }),
    ).toEqual(["TASK_ADD_REPO"]);
  });
});

describe("cmsKeyGrantsFor", () => {
  const keys = [
    "CMS_READ",
    "CMS_WRITE",
    "editor:site.read",
    "editor:draft.write",
  ];

  it("gives an admin's run the keys its surface asks for", () => {
    expect(
      cmsKeyGrantsFor({
        role: "admin",
        roleStatements: [],
        projectScope: null,
        keys,
      }),
    ).toEqual(keys);
  });

  // Every member holds the CMS keys as basic usage, a custom role included.
  it("gives a member's run the same, whatever the role grants", () => {
    for (const role of ["user", "viewer"]) {
      expect(
        cmsKeyGrantsFor({
          role,
          roleStatements: role === "viewer" ? [{ self: [] }] : [],
          projectScope: null,
          keys,
        }),
      ).toEqual(keys);
    }
  });

  it("gives nothing when the surface asks for nothing", () => {
    expect(
      cmsKeyGrantsFor({
        role: "admin",
        roleStatements: [],
        projectScope: null,
        keys: [],
      }),
    ).toEqual([]);
  });

  // The CMS reads no project scope for an API key: the run would reach
  // sites its dispatcher cannot.
  it("gives nothing to a dispatcher scoped to some projects", () => {
    for (const projectScope of [["vmcp_a"], []]) {
      expect(
        cmsKeyGrantsFor({
          role: "editor",
          roleStatements: [{ projects: projectScope }],
          projectScope,
          keys,
        }),
      ).toEqual([]);
    }
  });

  // Not basic usage: a member's run gets an editor admin permission only
  // when the role lists it.
  it("keeps a non-default editor permission to roles that grant it", () => {
    const asked = [...keys, "editor:site.publish"];
    expect(
      cmsKeyGrantsFor({
        role: "user",
        roleStatements: [],
        projectScope: null,
        keys: asked,
      }),
    ).toEqual(keys);
    expect(
      cmsKeyGrantsFor({
        role: "admin",
        roleStatements: [],
        projectScope: null,
        keys: asked,
      }),
    ).toEqual(asked);
  });

  it("never adds a key the surface did not ask for", () => {
    expect(
      cmsKeyGrantsFor({
        role: "owner",
        roleStatements: [],
        projectScope: null,
        keys: ["CMS_READ"],
      }),
    ).toEqual(["CMS_READ"]);
  });
});

// What a chat run's key actually carries: the surface's ask
// (`resolveRunCmsKeys`) clamped to the dispatcher's own grant.
describe("a chat run's CMS keys", () => {
  const asked = resolveRunCmsKeys({ title: "Some chat" });
  const basic = [
    "CMS_READ",
    "CMS_WRITE",
    "editor:site.read",
    "editor:draft.write",
    "plp:read",
    "product-match:read",
    "analytics:settings.read",
  ];
  const never = [
    "analytics:settings.write",
    "CMS_PUBLISH",
    "editor:site.publish",
    "editor:release.rollback",
  ];

  it("carries editor:settings.write for an owner or admin", () => {
    for (const role of ["owner", "admin", "user,admin"]) {
      const keys = cmsKeyGrantsFor({
        role,
        roleStatements: [],
        projectScope: null,
        keys: asked,
      });
      expect(keys).toEqual([...basic, "editor:settings.write"]);
      for (const key of never) expect(keys).not.toContain(key);
    }
  });

  it("carries it for a custom role that lists it", () => {
    expect(
      cmsKeyGrantsFor({
        role: "site-manager",
        roleStatements: [{ self: ["editor:settings.write"] }],
        projectScope: null,
        keys: asked,
      }),
    ).toEqual([...basic, "editor:settings.write"]);
  });

  it("leaves it out for a member whose role does not grant it", () => {
    const members: [string, Permission[]][] = [
      ["user", []],
      ["viewer", [{ self: [] }]],
      ["viewer", [{ self: ["editor:site.publish"] }]],
    ];
    for (const [role, roleStatements] of members) {
      expect(
        cmsKeyGrantsFor({
          role,
          roleStatements,
          projectScope: null,
          keys: asked,
        }),
      ).toEqual(basic);
    }
  });

  it("carries nothing for a dispatcher scoped to some projects, even one whose role grants it", () => {
    expect(
      cmsKeyGrantsFor({
        role: "site-manager",
        roleStatements: [
          { self: ["editor:settings.write"], projects: ["vmcp_a"] },
        ],
        projectScope: ["vmcp_a"],
        keys: asked,
      }),
    ).toEqual([]);
  });
});
