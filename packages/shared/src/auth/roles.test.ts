import { describe, expect, it } from "bun:test";
import {
  canAssignRole,
  hasAdminRole,
  hasBotRole,
  isRoleList,
  isSingleRole,
  isValidRoleName,
  roleNameFromLabel,
  rolesOf,
} from "./roles.ts";

describe("canAssignRole", () => {
  it("owner can assign any role", () => {
    expect(canAssignRole("owner", "owner")).toBe(true);
    expect(canAssignRole("owner", "admin")).toBe(true);
    expect(canAssignRole("owner", "user")).toBe(true);
    expect(canAssignRole("owner", "custom-role")).toBe(true);
  });

  it("admin can assign non-owner roles", () => {
    expect(canAssignRole("admin", "admin")).toBe(true);
    expect(canAssignRole("admin", "user")).toBe(true);
    expect(canAssignRole("admin", "custom-role")).toBe(true);
  });

  it("admin cannot assign owner role", () => {
    expect(canAssignRole("admin", "owner")).toBe(false);
  });

  it("user role cannot assign any role", () => {
    expect(canAssignRole("user", "user")).toBe(false);
    expect(canAssignRole("user", "admin")).toBe(false);
    expect(canAssignRole("user", "owner")).toBe(false);
  });

  it("undefined caller role cannot assign any role", () => {
    expect(canAssignRole(undefined, "user")).toBe(false);
    expect(canAssignRole(undefined, "owner")).toBe(false);
  });

  // Regression for #3388: a member's caller role is the org plugin's
  // default "member" string, not the built-in "user" role. canAssignRole
  // must deny it just like any other non-admin/owner role — a member must
  // not be able to self-promote to admin by calling
  // ORGANIZATION_MEMBER_UPDATE_ROLE against their own member row.
  it("plain member role cannot self-promote to admin or owner", () => {
    expect(canAssignRole("member", "admin")).toBe(false);
    expect(canAssignRole("member", "owner")).toBe(false);
    expect(canAssignRole("member", "member")).toBe(false);
  });

  // Better Auth's organization plugin supports multi-role members, and
  // callers forward the whole role array to it. An admin must not be able
  // to smuggle "owner" in alongside an allowed role by relying on a caller
  // that only validates the first array entry.
  it("admin cannot assign owner by hiding it in a multi-role array", () => {
    expect(canAssignRole("admin", ["user", "owner"])).toBe(false);
    expect(canAssignRole("admin", ["owner", "user"])).toBe(false);
    expect(canAssignRole("admin", ["user", "admin"])).toBe(true);
  });

  // Better Auth joins the array with "," before storing it, so an entry that
  // itself holds a comma becomes several roles once stored.
  it("refuses a role entry that holds a comma", () => {
    expect(canAssignRole("admin", ["user,owner"])).toBe(false);
    expect(canAssignRole("admin", ["admin,owner"])).toBe(false);
    expect(canAssignRole("admin", ["user", "admin,owner"])).toBe(false);
    expect(canAssignRole("admin", "user,owner")).toBe(false);
    expect(canAssignRole("admin", ["support, owner"])).toBe(false);
    expect(canAssignRole("admin", "support, owner")).toBe(false);
    expect(canAssignRole("admin", ["user,admin"])).toBe(false);
    expect(canAssignRole("owner", ["admin,owner"])).toBe(false);
  });

  it("refuses empty or padded role entries", () => {
    expect(canAssignRole("admin", [" owner"])).toBe(false);
    expect(canAssignRole("admin", ["owner "])).toBe(false);
    expect(canAssignRole("admin", ["user", ""])).toBe(false);
    expect(canAssignRole("admin", [" "])).toBe(false);
    expect(canAssignRole("admin", ",")).toBe(false);
    expect(canAssignRole("owner", [" admin"])).toBe(false);
  });

  it("still allows a normal multi-role assignment", () => {
    expect(canAssignRole("admin", ["user", "billing-manager"])).toBe(true);
    expect(canAssignRole("owner", ["owner", "billing-manager"])).toBe(true);
  });

  it("owner can assign a multi-role array, empty array is denied", () => {
    expect(canAssignRole("owner", ["admin", "owner"])).toBe(true);
    expect(canAssignRole("admin", [])).toBe(false);
    expect(canAssignRole("owner", [])).toBe(false);
  });

  // Better Auth's `parseRoles` joins an assigned role array with "," before
  // storing `member.role`, so a multi-role owner/admin's OWN role — the
  // `callerRole` here — can arrive as that same comma-joined string, not just
  // as a lone "owner"/"admin". A caller check that only does `=== "owner"`
  // would wrongly deny a legitimate multi-role owner/admin.
  it("recognizes a multi-role caller from a comma-joined callerRole", () => {
    expect(canAssignRole("owner,billing-manager", "admin")).toBe(true);
    expect(canAssignRole("admin,billing-manager", "user")).toBe(true);
    expect(canAssignRole("admin,billing-manager", "owner")).toBe(false);
    expect(canAssignRole("billing-manager,user", "admin")).toBe(false);
  });
});

describe("isSingleRole", () => {
  it("accepts one role name", () => {
    expect(isSingleRole("owner")).toBe(true);
    expect(isSingleRole("billing-manager")).toBe(true);
  });

  it("rejects commas, padding, and empty names", () => {
    expect(isSingleRole("user,owner")).toBe(false);
    expect(isSingleRole("support, owner")).toBe(false);
    expect(isSingleRole(" owner")).toBe(false);
    expect(isSingleRole("owner ")).toBe(false);
    expect(isSingleRole("")).toBe(false);
    expect(isSingleRole(",")).toBe(false);
  });
});

describe("isRoleList", () => {
  it("accepts one role or several joined by commas", () => {
    expect(isRoleList("owner")).toBe(true);
    expect(isRoleList("bot,bot-extras")).toBe(true);
  });

  it("rejects empty or padded entries", () => {
    expect(isRoleList("")).toBe(false);
    expect(isRoleList(" owner")).toBe(false);
    expect(isRoleList("user, owner")).toBe(false);
    expect(isRoleList("user,,owner")).toBe(false);
    expect(isRoleList("user,")).toBe(false);
  });
});

describe("hasAdminRole", () => {
  it("recognizes a plain admin/owner role", () => {
    expect(hasAdminRole("owner")).toBe(true);
    expect(hasAdminRole("admin")).toBe(true);
  });

  it("denies non-admin roles", () => {
    expect(hasAdminRole("user")).toBe(false);
    expect(hasAdminRole("member")).toBe(false);
    expect(hasAdminRole(undefined)).toBe(false);
  });

  // Same comma-joined multi-role string canAssignRole's callerRole handles —
  // an exact-match check must not deny a legitimate multi-role owner/admin.
  it("recognizes an admin/owner role inside a comma-joined multi-role string", () => {
    expect(hasAdminRole("admin,billing-manager")).toBe(true);
    expect(hasAdminRole("billing-manager,owner")).toBe(true);
    expect(hasAdminRole("billing-manager,user")).toBe(false);
  });
});

describe("rolesOf", () => {
  it("splits Better Auth's comma-joined multi-role value", () => {
    expect(rolesOf("admin, billing-manager")).toEqual([
      "admin",
      "billing-manager",
    ]);
  });

  it("is empty for a member with no role", () => {
    expect(rolesOf(undefined)).toEqual([]);
    expect(rolesOf("")).toEqual([]);
  });
});

describe("hasBotRole", () => {
  it("finds bot in a single or comma-joined role", () => {
    expect(hasBotRole("bot")).toBe(true);
    expect(hasBotRole("bot,bot-extras")).toBe(true);
    expect(hasBotRole("admin, bot")).toBe(true);
  });

  it("doesn't match bot-extras alone, other roles or nothing", () => {
    for (const role of ["bot-extras", "robot", "user", "", null, undefined]) {
      expect(hasBotRole(role)).toBe(false);
    }
  });
});

describe("isValidRoleName", () => {
  it("accepts lower-case letters, digits, hyphens and underscores", () => {
    for (const name of ["support", "support-agents", "tier_2", "7days"]) {
      expect(isValidRoleName(name)).toBe(true);
    }
    expect(isValidRoleName("a".repeat(100))).toBe(true);
  });

  it("refuses a comma, which would join several roles in member.role", () => {
    expect(isValidRoleName("x,owner")).toBe(false);
    expect(isValidRoleName("support,admin")).toBe(false);
  });

  it("refuses spaces, upper case, a leading separator and long names", () => {
    for (const name of [
      "",
      "support agents",
      "Support",
      "-support",
      "_support",
      " support",
      "a".repeat(101),
      "suporte-técnico",
    ]) {
      expect(isValidRoleName(name)).toBe(false);
    }
  });

  it("refuses Object.prototype member names", () => {
    for (const name of ["constructor", "__proto__", "toString", "valueOf"]) {
      expect(isValidRoleName(name)).toBe(false);
    }
  });
});

describe("roleNameFromLabel", () => {
  it("turns a typed label into a valid role name", () => {
    expect(roleNameFromLabel("Support Agents")).toBe("support-agents");
    expect(roleNameFromLabel("  Suporte Técnico ")).toBe("suporte-tecnico");
    expect(roleNameFromLabel("x,owner")).toBe("x-owner");
    expect(roleNameFromLabel("Tier_2 / Ops!")).toBe("tier_2-ops");
    expect(roleNameFromLabel("-- Lead --")).toBe("lead");
  });

  it("keeps a name that is already valid", () => {
    for (const name of ["support-agents", "bot-extras", "tier_2"]) {
      expect(roleNameFromLabel(name)).toBe(name);
    }
  });

  it("is empty when nothing in the label can be kept", () => {
    expect(roleNameFromLabel("")).toBe("");
    expect(roleNameFromLabel("!!!")).toBe("");
  });

  it("never produces more than 100 characters or a trailing hyphen", () => {
    const name = roleNameFromLabel(`${"a".repeat(99)} b`);
    expect(name).toBe("a".repeat(99));
    expect(isValidRoleName(roleNameFromLabel("A ".repeat(80)))).toBe(true);
  });
});
