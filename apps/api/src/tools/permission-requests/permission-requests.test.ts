import { describe, expect, it } from "bun:test";
import { checkRolePermission } from "../../auth/api-key-permissions";
import { PERMISSION_REQUEST_CREATE, requestedPermissions } from "./index";

const parse = (input: Record<string, unknown>) =>
  PERMISSION_REQUEST_CREATE.inputSchema.safeParse({
    kind: "temporary_grant",
    reason: "Read yesterday's orders",
    ...input,
  });

const messages = (input: Record<string, unknown>) => {
  const result = parse(input);
  expect(result.success).toBe(false);
  return result.error?.issues.map((issue) => issue.message) ?? [];
};

describe("PERMISSION_REQUEST_CREATE input", () => {
  it("accepts named tools on Studio and on a connection", () => {
    expect(
      parse({
        permissions: {
          self: ["CONNECTION_TOOL_CALL"],
          conn_abc123: ["VTEX_LIST_ORDERS", "VTEX_GET_ORDER"],
        },
      }).success,
    ).toBe(true);
  });

  it("accepts whole connections, alone or next to named tools", () => {
    expect(parse({ whole_connections: ["conn_abc123"] }).success).toBe(true);
    expect(
      parse({
        permissions: { self: ["CONNECTION_TOOL_CALL"] },
        whole_connections: ["conn_abc123", "conn_def456"],
      }).success,
    ).toBe(true);
  });

  it("explains a * entry and points to whole_connections", () => {
    const [message] = messages({ permissions: { conn_abc123: ["*"] } });
    expect(message).toContain("CONNECTION_TOOLS_SEARCH");
    expect(message).toContain("whole_connections");
  });

  it("never takes a wildcard over Studio or over every connection", () => {
    expect(parse({ permissions: { self: ["*"] } }).success).toBe(false);
    expect(parse({ permissions: { "*": ["X"] } }).success).toBe(false);
    expect(parse({ permissions: { connections: ["*"] } }).success).toBe(false);
    expect(parse({ permissions: { conn_abc123: ["!X"] } }).success).toBe(false);
    for (const id of ["self", "*", "connections", "conn_*", ""]) {
      expect(parse({ whole_connections: [id] }).success).toBe(false);
    }
  });

  it("asks for something, with an example of what to send", () => {
    const [empty] = messages({});
    expect(empty).toContain("whole_connections");
    expect(empty).toContain("VTEX_LIST_ORDERS");
    expect(messages({ permissions: {} })).toEqual([empty as string]);
  });

  it("counts resources across both fields, a repeated one once", () => {
    const ids = Array.from({ length: 11 }, (_, i) => `conn_${i}`);
    const [tooMany] = messages({
      permissions: Object.fromEntries(ids.slice(0, 6).map((id) => [id, ["A"]])),
      whole_connections: ids.slice(6),
    });
    expect(tooMany).toContain("at most 10");
    expect(
      parse({
        permissions: { conn_0: ["A"] },
        whole_connections: ids.slice(0, 10),
      }).success,
    ).toBe(true);
  });
});

describe("PERMISSION_REQUEST_CREATE description", () => {
  it("asks for CMS_READ with CMS_PUBLISH to publish", () => {
    expect(PERMISSION_REQUEST_CREATE.description).toContain(
      '{"self": ["CMS_READ", "CMS_PUBLISH"]}',
    );
    expect(PERMISSION_REQUEST_CREATE.description).not.toContain(
      '{"self": ["CMS_PUBLISH"]}',
    );
  });
});

describe("requestedPermissions", () => {
  it("stores a whole connection as * over any tools named for it", () => {
    expect(
      requestedPermissions({
        permissions: { self: ["CONNECTION_TOOL_CALL"], conn_a: ["X"] },
        whole_connections: ["conn_a", "conn_b"],
      }),
    ).toEqual({
      self: ["CONNECTION_TOOL_CALL"],
      conn_a: ["*"],
      conn_b: ["*"],
    });
  });

  it("only someone holding the whole connection can grant it", () => {
    const asked = requestedPermissions({ whole_connections: ["conn_a"] });
    expect(checkRolePermission({ conn_a: ["X", "Y"] }, asked)).toBe(false);
    expect(checkRolePermission({ conn_b: ["*"] }, asked)).toBe(false);
    expect(checkRolePermission({ conn_a: ["*"] }, asked)).toBe(true);
    expect(checkRolePermission({ connections: ["conn_a"] }, asked)).toBe(true);
    expect(checkRolePermission({ connections: ["*", "!conn_a"] }, asked)).toBe(
      false,
    );
  });
});
