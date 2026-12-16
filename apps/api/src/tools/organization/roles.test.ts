import { describe, expect, it } from "bun:test";
import { applyRoleChange, dropUnknownStudioTools } from "./roles";

describe("applyRoleChange", () => {
  it("adds tools, keeps the rest of the role, and sorts each list", () => {
    expect(
      applyRoleChange(
        { self: ["MONITORING_STATS"], conn_a: ["X"], models: ["c:m"] },
        { self: ["CHANNELS_MESSAGE_LIST", "MONITORING_STATS"] },
        {},
      ),
    ).toEqual({
      self: ["CHANNELS_MESSAGE_LIST", "MONITORING_STATS"],
      conn_a: ["X"],
      models: ["c:m"],
    });
  });

  it("removes tools and drops a resource left empty", () => {
    expect(
      applyRoleChange(
        { self: ["A", "B"], conn_a: ["X"] },
        {},
        { self: ["A"], conn_a: ["X"], conn_missing: ["Y"] },
      ),
    ).toEqual({ self: ["B"] });
  });

  it("lifts a denial of a tool it adds", () => {
    expect(
      applyRoleChange({ conn_a: ["*", "!X", "!Y"] }, { conn_a: ["X"] }, {}),
    ).toEqual({ conn_a: ["!Y", "*", "X"] });
  });

  it("refuses to take a tool out of a list that grants everything", () => {
    expect(() =>
      applyRoleChange({ conn_a: ["*"] }, {}, { conn_a: ["X"] }),
    ).toThrow("grants every tool");
  });

  it("keeps empty reserved scopes, which mean none rather than all", () => {
    const scoped = {
      self: ["A"],
      projects: [],
      models: [],
      connections: [],
    };
    expect(applyRoleChange(scoped, { self: ["B"] }, {})).toEqual({
      ...scoped,
      self: ["A", "B"],
    });
    expect(applyRoleChange(scoped, {}, { self: ["A"] })).toEqual({
      projects: [],
      models: [],
      connections: [],
    });
    expect(
      applyRoleChange({ self: ["A"], projects: [] }, { self: ["B"] }, {}),
    ).toEqual({ self: ["A", "B"], projects: [] });
  });

  it("drops only the lists this call emptied", () => {
    expect(
      applyRoleChange(
        { self: ["A"], conn_a: ["X"], conn_empty: [] },
        {},
        { conn_a: ["X"], conn_empty: ["Y"] },
      ),
    ).toEqual({ self: ["A"], conn_empty: [] });
  });

  it("refuses to take a tool off a connection the connections list grants whole", () => {
    for (const connections of [["*"], ["conn_a"]]) {
      expect(() =>
        applyRoleChange(
          { conn_a: ["X", "Y"], connections },
          {},
          { conn_a: ["X"] },
        ),
      ).toThrow("grants every tool");
      expect(() =>
        applyRoleChange({ connections }, {}, { conn_a: ["X"] }),
      ).toThrow("grants every tool");
    }
    // Another connection, or one the list denies, can still be edited.
    expect(
      applyRoleChange(
        { conn_a: ["X", "Y"], connections: ["conn_b"] },
        {},
        { conn_a: ["X"] },
      ),
    ).toEqual({ conn_a: ["Y"], connections: ["conn_b"] });
    expect(
      applyRoleChange(
        { conn_a: ["X", "Y"], connections: ["*", "!conn_a"] },
        {},
        { conn_a: ["X"] },
      ),
    ).toEqual({ conn_a: ["Y"], connections: ["*", "!conn_a"] });
    // `self` is never covered by the connections list.
    expect(
      applyRoleChange(
        { self: ["A", "B"], connections: ["*"] },
        {},
        { self: ["A"] },
      ),
    ).toEqual({ self: ["B"], connections: ["*"] });
  });
});

describe("dropUnknownStudioTools", () => {
  it("drops self entries naming tools Studio doesn't have, denials included", () => {
    expect(
      dropUnknownStudioTools({
        self: ["MONITORING_STATS", "OLD_TOOL", "!OLD_DENIED"],
        conn_a: ["OLD_TOOL"],
      }),
    ).toEqual({
      permission: { self: ["MONITORING_STATS"], conn_a: ["OLD_TOOL"] },
      removed: ["OLD_TOOL", "!OLD_DENIED"],
    });
  });

  it("drops self when nothing is left and keeps a wildcard", () => {
    expect(
      dropUnknownStudioTools({ self: ["OLD_TOOL"], models: ["*:*"] }),
    ).toEqual({ permission: { models: ["*:*"] }, removed: ["OLD_TOOL"] });
    const all = { self: ["*", "!MONITORING_STATS"] };
    expect(dropUnknownStudioTools(all)).toEqual({
      permission: all,
      removed: [],
    });
  });
});
