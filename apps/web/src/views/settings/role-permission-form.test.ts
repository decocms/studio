import { describe, expect, it } from "bun:test";
import { toggleListEntry } from "@decocms/shared/auth/permission-list";
import {
  buildPermission,
  type PermissionMap,
  permissionToFields,
  selfDeniedTools,
  selfGrantsAll,
  setSelfTools,
} from "./role-permission-form";

const roundTrip = (permission: PermissionMap) =>
  buildPermission(permissionToFields(permission), permission);

describe("buildPermission without edits", () => {
  const cases: Record<string, PermissionMap> = {
    empty: {},
    "all Studio tools but one": { self: ["*", "!API_KEY_CREATE"] },
    "a denial listed before *": { self: ["!API_KEY_CREATE", "*"] },
    "named Studio tools and a denial": {
      self: ["ORGANIZATION_GET", "!API_KEY_CREATE"],
    },
    "a connection under * with a denial": {
      conn_example: ["*", "!DELETE_ITEM"],
    },
    "a connection under *": { conn_example: ["*"] },
    "keys the form does not show": {
      "*": ["*"],
      "<org-id>_self": ["SOME_TOOL"],
      vir_example: ["*"],
    },
    "no models": { models: [] },
    "all models, spelled out": { models: ["*:*"] },
    "models the form can't parse": { models: ["aik_example:m1", "oddentry"] },
    "every project, spelled out": { projects: ["*"] },
    "no projects": { projects: [] },
    "every project but one": { projects: ["*", "!vir_example"] },
    "only some connections, whole": { connections: ["conn_example"] },
    "every connection but one": { connections: ["*", "!conn_other"] },
  };

  for (const [name, permission] of Object.entries(cases)) {
    it(`keeps ${name} as stored`, () => {
      expect(roundTrip(permission)).toEqual(permission);
    });
  }

  it("keeps a mixed role as stored", () => {
    const permission: PermissionMap = {
      self: ["*", "!API_KEY_CREATE", "!MEMBER_DELETE"],
      conn_example: ["*", "!DELETE_ITEM"],
      conn_other: ["LIST_ITEMS"],
      vir_example: ["*"],
      "*": ["*"],
      models: [],
      projects: ["*", "!vir_example"],
      connections: ["conn_example"],
    };
    expect(roundTrip(permission)).toEqual(permission);
  });

  it("starts a new role from an empty map", () => {
    expect(buildPermission(permissionToFields({}), {})).toEqual({});
  });
});

describe("permissionToFields", () => {
  it("shows Studio tool denials under an all-tools grant", () => {
    const fields = permissionToFields({ self: ["*", "!API_KEY_CREATE"] });
    expect(fields.allowAllStaticPermissions).toBe(true);
    expect(fields.staticPermissions).toEqual(["!API_KEY_CREATE"]);
  });

  it("reads an empty models list as no models, not all", () => {
    const fields = permissionToFields({ models: [] });
    expect(fields.allowAllModels).toBe(false);
    expect(fields.modelSet).toEqual({});
  });

  it("keeps connection lists as stored instead of expanding *", () => {
    expect(
      permissionToFields({ "*": ["*"], conn_example: ["*", "!X"] }).toolSet,
    ).toEqual({ "*": ["*"], conn_example: ["*", "!X"] });
  });
});

describe("buildPermission with edits", () => {
  const original: PermissionMap = {
    self: ["*", "!API_KEY_CREATE"],
    conn_example: ["*", "!DELETE_ITEM"],
    conn_other: ["LIST_ITEMS", "GET_ITEM"],
    vir_example: ["*"],
    models: ["aik_example:m1"],
    connections: ["conn_example"],
  };

  it("changes only the toggled tool's connection entry", () => {
    const fields = permissionToFields(original);
    fields.toolSet = {
      ...fields.toolSet,
      conn_other: toggleListEntry(fields.toolSet.conn_other ?? [], "GET_ITEM"),
    };
    expect(buildPermission(fields, original)).toEqual({
      ...original,
      conn_other: ["LIST_ITEMS"],
    });
  });

  it("turns a tool off under * with a denial and keeps the other one", () => {
    const fields = permissionToFields(original);
    fields.toolSet = {
      ...fields.toolSet,
      conn_example: toggleListEntry(
        fields.toolSet.conn_example ?? [],
        "UPDATE_ITEM",
      ),
    };
    expect(buildPermission(fields, original)).toEqual({
      ...original,
      conn_example: ["*", "!DELETE_ITEM", "!UPDATE_ITEM"],
    });
  });

  it("drops a connection the user cleared and nothing else", () => {
    const fields = permissionToFields(original);
    delete fields.toolSet.conn_other;
    const expected = { ...original };
    delete expected.conn_other;
    expect(buildPermission(fields, original)).toEqual(expected);
  });

  it("keeps Studio tool denials when another capability is granted", () => {
    const named: PermissionMap = {
      self: ["ORGANIZATION_GET", "!API_KEY_CREATE"],
    };
    const fields = permissionToFields(named);
    const next = setSelfTools(
      {
        allowAll: fields.allowAllStaticPermissions,
        entries: fields.staticPermissions,
      },
      ["MEMBER_LIST"],
      true,
      [],
    );
    fields.staticPermissions = next.entries;
    expect(buildPermission(fields, named)).toEqual({
      self: ["ORGANIZATION_GET", "!API_KEY_CREATE", "MEMBER_LIST"],
    });
  });

  it("writes an empty models list when every model is turned off", () => {
    const fields = permissionToFields(original);
    fields.modelSet = {};
    expect(buildPermission(fields, original)).toEqual({
      ...original,
      models: [],
    });
  });

  it("keeps unparsed model entries when models change", () => {
    const withOdd: PermissionMap = { models: ["aik_example:m1", "oddentry"] };
    const fields = permissionToFields(withOdd);
    fields.modelSet = { aik_example: ["m1", "m2"] };
    expect(buildPermission(fields, withOdd)).toEqual({
      models: ["aik_example:m1", "aik_example:m2", "oddentry"],
    });
  });

  it("replaces the connections scope only when its toggle changes", () => {
    const fields = permissionToFields(original);
    fields.allowAllConnections = true;
    fields.connectionExceptions = ["conn_other"];
    expect(buildPermission(fields, original)).toEqual({
      ...original,
      connections: ["*", "!conn_other"],
    });
  });

  it("saves edits on top of the map the last save stored", () => {
    const fields = permissionToFields(original);
    fields.allowAllProjects = false;
    fields.projectSet = ["vir_example"];
    const saved = buildPermission(fields, original);
    expect(saved).toEqual({ ...original, projects: ["vir_example"] });
    expect(buildPermission(fields, saved)).toEqual(saved);
  });
});

describe("Studio tool toggles", () => {
  const allTools = ["A", "B", "C"];

  it("counts a denial against an all-tools grant", () => {
    const state = { allowAll: true, entries: ["!B"] };
    expect(selfGrantsAll(state, ["A"])).toBe(true);
    expect(selfGrantsAll(state, ["A", "B"])).toBe(false);
    expect(selfDeniedTools(state)).toEqual(["B"]);
  });

  it("lifts the denial when an excluded capability is turned on", () => {
    expect(
      setSelfTools({ allowAll: true, entries: ["!B"] }, ["B"], true, allTools),
    ).toEqual({ allowAll: true, entries: [] });
  });

  it("names the remaining tools when one is turned off under all", () => {
    expect(
      setSelfTools({ allowAll: true, entries: ["!C"] }, ["A"], false, allTools),
    ).toEqual({ allowAll: false, entries: ["B", "!C"] });
  });

  it("removes only the named tools when not under all", () => {
    expect(
      setSelfTools(
        { allowAll: false, entries: ["A", "B", "!C"] },
        ["A"],
        false,
        allTools,
      ),
    ).toEqual({ allowAll: false, entries: ["B", "!C"] });
  });
});
