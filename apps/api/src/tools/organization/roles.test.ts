import { describe, expect, it } from "bun:test";
import { applyRoleChange } from "./roles";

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
});
