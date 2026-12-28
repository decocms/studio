import { describe, expect, it } from "bun:test";
import {
  assertNewRoleName,
  assertRoleList,
  assertSingleRoleEntries,
} from "./role-entries";

describe("assertSingleRoleEntries", () => {
  it("accepts one role or several single roles", () => {
    expect(() => assertSingleRoleEntries("admin")).not.toThrow();
    expect(() => assertSingleRoleEntries(["admin"])).not.toThrow();
    expect(() =>
      assertSingleRoleEntries(["user", "billing-manager"]),
    ).not.toThrow();
  });

  it("leaves a missing role to the endpoint", () => {
    expect(() => assertSingleRoleEntries(undefined)).not.toThrow();
  });

  it("refuses an entry that holds a comma", () => {
    expect(() => assertSingleRoleEntries(["user,owner"])).toThrow();
    expect(() => assertSingleRoleEntries(["admin,owner"])).toThrow();
    expect(() => assertSingleRoleEntries("user,owner")).toThrow();
    expect(() => assertSingleRoleEntries("support, owner")).toThrow();
    expect(() => assertSingleRoleEntries(["support, owner"])).toThrow();
  });

  it("refuses empty, padded, and non-string entries", () => {
    expect(() => assertSingleRoleEntries([])).toThrow();
    expect(() => assertSingleRoleEntries([""])).toThrow();
    expect(() => assertSingleRoleEntries([" owner"])).toThrow();
    expect(() => assertSingleRoleEntries(["user", 1])).toThrow();
  });
});

describe("assertRoleList", () => {
  it("accepts a stored role list", () => {
    expect(() => assertRoleList("owner")).not.toThrow();
    expect(() => assertRoleList("bot,bot-extras")).not.toThrow();
  });

  it("refuses empty or padded entries", () => {
    expect(() => assertRoleList("")).toThrow();
    expect(() => assertRoleList(" owner")).toThrow();
    expect(() => assertRoleList("user, owner")).toThrow();
    expect(() => assertRoleList("user,,owner")).toThrow();
  });
});

describe("assertNewRoleName", () => {
  it("accepts a valid name, in the case Better Auth lower-cases", () => {
    expect(() => assertNewRoleName("support")).not.toThrow();
    expect(() => assertNewRoleName("Billing-Manager")).not.toThrow();
  });

  it("leaves a missing name to the endpoint", () => {
    expect(() => assertNewRoleName(undefined)).not.toThrow();
  });

  it("refuses commas, padding, and other characters", () => {
    expect(() => assertNewRoleName("user,owner")).toThrow();
    expect(() => assertNewRoleName("support, owner")).toThrow();
    expect(() => assertNewRoleName(" owner")).toThrow();
    expect(() => assertNewRoleName("")).toThrow();
    expect(() => assertNewRoleName("constructor")).toThrow();
    expect(() => assertNewRoleName(1)).toThrow();
  });
});
