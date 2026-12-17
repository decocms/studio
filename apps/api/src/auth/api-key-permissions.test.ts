import { describe, expect, it } from "bun:test";
import { role } from "better-auth/plugins/access";
import { buildWildcardPermission } from "../core/permission-wildcard";
import type { Permission } from "../storage/types";
import {
  checkApiKeyPermission,
  checkRolePermission,
  intersectPermission,
} from "./api-key-permissions";

describe("checkApiKeyPermission", () => {
  it("grants when the exact (resource, tool) is in the allowlist", () => {
    expect(
      checkApiKeyPermission(
        { self: ["ORGANIZATION_GET"] },
        { self: ["ORGANIZATION_GET"] },
      ),
    ).toBe(true);
  });

  it("denies a tool outside the allowlist (the escalation we block)", () => {
    expect(
      checkApiKeyPermission(
        { self: ["ORGANIZATION_GET"] },
        { self: ["API_KEY_CREATE"] },
      ),
    ).toBe(false);
  });

  it("denies when the resource is not granted at all", () => {
    expect(
      checkApiKeyPermission(
        { self: ["ORGANIZATION_GET"] },
        { conn_123: ["SEND_MESSAGE"] },
      ),
    ).toBe(false);
  });

  it("grants every tool for a resource with a wildcard", () => {
    expect(checkApiKeyPermission({ self: ["*"] }, { self: ["ANYTHING"] })).toBe(
      true,
    );
  });

  it("honors a wildcard `*` resource granting all tools (full key)", () => {
    expect(
      checkApiKeyPermission({ "*": ["*"] }, { conn_9: ["SEND_MESSAGE"] }),
    ).toBe(true);
    expect(checkApiKeyPermission({ "*": ["*"] }, { self: ["ANYTHING"] })).toBe(
      true,
    );
  });

  it("denies everything for an empty / absent allowlist (fail-closed)", () => {
    expect(checkApiKeyPermission({}, { self: ["ORGANIZATION_GET"] })).toBe(
      false,
    );
  });

  it("requires ALL requested tools to be covered", () => {
    expect(
      checkApiKeyPermission(
        { self: ["ORGANIZATION_GET"] },
        { self: ["ORGANIZATION_GET", "API_KEY_CREATE"] },
      ),
    ).toBe(false);
  });

  it("falls back to a `*` resource even when a narrower per-resource grant exists", () => {
    expect(
      checkApiKeyPermission(
        { conn_1: ["READ"], "*": ["*"] },
        { conn_1: ["WRITE"] },
      ),
    ).toBe(true);
  });

  it("unions a non-wildcard `*` resource's tools with the per-resource grant", () => {
    expect(
      checkApiKeyPermission(
        { conn_1: ["READ"], "*": ["WRITE"] },
        { conn_1: ["READ", "WRITE"] },
      ),
    ).toBe(true);
    expect(
      checkApiKeyPermission(
        { conn_1: ["READ"], "*": ["WRITE"] },
        { conn_1: ["DELETE"] },
      ),
    ).toBe(false);
  });

  it("lets a denied tool win over a wildcard", () => {
    const granted = { conn_1: ["*", "!DELETE"] };
    expect(checkApiKeyPermission(granted, { conn_1: ["READ"] })).toBe(true);
    expect(checkApiKeyPermission(granted, { conn_1: ["DELETE"] })).toBe(false);
    expect(
      checkApiKeyPermission(
        { conn_1: ["!DELETE"], "*": ["*"] },
        { conn_1: ["DELETE"] },
      ),
    ).toBe(false);
  });

  it("grants whole connections through the connections scope, never self", () => {
    const granted = {
      connections: ["*", "!conn_2"],
      self: ["ORGANIZATION_GET"],
    };
    expect(checkApiKeyPermission(granted, { conn_1: ["ANY_TOOL"] })).toBe(true);
    expect(checkApiKeyPermission(granted, { conn_2: ["ANY_TOOL"] })).toBe(
      false,
    );
    expect(checkApiKeyPermission(granted, { self: ["API_KEY_CREATE"] })).toBe(
      false,
    );
  });

  it("lets a connection's denied scope win over its own entry", () => {
    expect(
      checkApiKeyPermission(
        { connections: ["!conn_2"], conn_2: ["READ"] },
        { conn_2: ["READ"] },
      ),
    ).toBe(false);
  });

  it("keeps a connection entry's denials under the connections scope", () => {
    const granted = { connections: ["*"], conn_1: ["!DELETE"] };
    expect(checkApiKeyPermission(granted, { conn_1: ["READ"] })).toBe(true);
    expect(checkApiKeyPermission(granted, { conn_1: ["DELETE"] })).toBe(false);
  });
});

describe("checkApiKeyPermission as a subset check (a child allowlist)", () => {
  it("refuses a wildcard child of a parent with a denial", () => {
    expect(checkApiKeyPermission({ self: ["*", "!X"] }, { self: ["*"] })).toBe(
      false,
    );
  });

  it("accepts a wildcard child that carries the parent's denials", () => {
    expect(
      checkApiKeyPermission({ self: ["*", "!X"] }, { self: ["*", "!X"] }),
    ).toBe(true);
    expect(
      checkApiKeyPermission({ self: ["*", "!X"] }, { self: ["*", "!X", "!Y"] }),
    ).toBe(true);
  });

  it("refuses a `*` resource child of a narrower parent", () => {
    expect(checkApiKeyPermission({ self: ["*"] }, { "*": ["*"] })).toBe(false);
    expect(
      checkApiKeyPermission({ "*": ["*"], self: ["!X"] }, { "*": ["*"] }),
    ).toBe(false);
    expect(
      checkApiKeyPermission({ "*": ["*"], self: ["!X"] }, { "*": ["*", "!X"] }),
    ).toBe(true);
    expect(checkApiKeyPermission({ "*": ["*", "!X"] }, { self: ["*"] })).toBe(
      false,
    );
  });

  it("refuses a `*` resource child of a connections-only parent", () => {
    // The connections scope never covers `self`, which `*` would.
    expect(checkApiKeyPermission({ connections: ["*"] }, { "*": ["*"] })).toBe(
      false,
    );
  });

  it("checks a requested connections scope against the parent", () => {
    const parent = { connections: ["*", "!conn_2"] };
    expect(checkApiKeyPermission(parent, { connections: ["*"] })).toBe(false);
    expect(
      checkApiKeyPermission(parent, { connections: ["*", "!conn_2"] }),
    ).toBe(true);
    expect(checkApiKeyPermission(parent, { connections: ["conn_1"] })).toBe(
      true,
    );
    expect(
      checkApiKeyPermission({ conn_1: ["READ"] }, { connections: ["conn_1"] }),
    ).toBe(false);
    expect(
      checkApiKeyPermission(
        { connections: ["*"], conn_1: ["!DELETE"] },
        { connections: ["conn_1"] },
      ),
    ).toBe(false);
  });

  it("refuses one tool the parent lacks and accepts a strict subset", () => {
    const parent = { self: ["A", "B"], conn_1: ["READ"] };
    expect(checkApiKeyPermission(parent, { self: ["A", "C"] })).toBe(false);
    expect(checkApiKeyPermission(parent, { self: ["A"] })).toBe(true);
    expect(
      checkApiKeyPermission(parent, { self: ["B"], conn_1: ["READ"] }),
    ).toBe(true);
  });

  it("accepts denials in the child as narrowing", () => {
    expect(checkApiKeyPermission({ self: ["A"] }, { self: ["A", "!X"] })).toBe(
      true,
    );
  });

  it("refuses a list of nothing but denials (a tool named `!x`)", () => {
    expect(checkApiKeyPermission({ self: ["*"] }, { self: ["!X"] })).toBe(
      false,
    );
  });

  // The oracle is the call check itself: a child is covered exactly when
  // every call it allows, the parent allows too, including a resource and a
  // tool neither map names.
  it("agrees with checking every call the child would allow", () => {
    let seed = 7;
    const random = () => {
      seed = (seed * 1103515245 + 12345) % 2 ** 31;
      return seed / 2 ** 31;
    };
    const subset = <T>(items: readonly T[]) =>
      items.filter(() => random() < 0.35);
    const keys = ["self", "conn_a", "conn_b", "*", "connections"];
    const toolEntries = ["*", "A", "B", "!*", "!A", "!B"];
    const scopeEntries = ["*", "conn_a", "conn_b", "!conn_a", "!*"];
    const map = (): Permission =>
      Object.fromEntries(
        subset(keys).map((key) => [
          key,
          subset(key === "connections" ? scopeEntries : toolEntries),
        ]),
      );
    const calls = ["self", "conn_a", "conn_b", "conn_new"].flatMap((r) =>
      ["A", "B", "UNNAMED"].map((t) => ({ [r]: [t] })),
    );

    const mismatches: unknown[] = [];
    for (let i = 0; i < 20_000; i++) {
      const parent = map();
      const child = map();
      // Lists of nothing but denials are refused on purpose (see above).
      const pureDeny = Object.values(child).some(
        (list) => list.length > 0 && list.every((e) => e.startsWith("!")),
      );
      const expected =
        !pureDeny &&
        calls.every(
          (call) =>
            !checkApiKeyPermission(child, call) ||
            checkApiKeyPermission(parent, call),
        );
      if (checkApiKeyPermission(parent, child) !== expected) {
        mismatches.push({ parent, child, expected });
      }
    }
    expect(mismatches.slice(0, 5)).toEqual([]);
  });
});

describe("intersectPermission", () => {
  it("keeps what both maps allow, per resource", () => {
    expect(
      intersectPermission(
        { conn_a: ["*", "!X"], "*": ["SHARED"], connections: ["!conn_c"] },
        { conn_a: ["*", "!Y"], conn_b: ["SHARED", "OTHER"], conn_c: ["*"] },
      ),
    ).toEqual({ conn_a: ["*", "!Y", "!X"], conn_b: ["SHARED"] });
  });

  it("drops the reserved keys of the requested map", () => {
    expect(
      intersectPermission({ "*": ["*"] }, { "*": ["*"], connections: ["*"] }),
    ).toEqual({});
  });

  // Oracle: the result allows a call exactly when both maps do, and is always
  // grantable under `granted`.
  it("allows exactly the calls both maps allow", () => {
    let seed = 11;
    const random = () => {
      seed = (seed * 1103515245 + 12345) % 2 ** 31;
      return seed / 2 ** 31;
    };
    const subset = <T>(items: readonly T[]) =>
      items.filter(() => random() < 0.35);
    const toolEntries = ["*", "A", "B", "!*", "!A", "!B"];
    const scopeEntries = ["*", "conn_a", "conn_b", "!conn_a", "!*"];
    const map = (keys: string[]): Permission =>
      Object.fromEntries(
        subset(keys).map((key) => [
          key,
          subset(key === "connections" ? scopeEntries : toolEntries),
        ]),
      );
    const resources = ["self", "conn_a", "conn_b", "conn_new"];
    const calls = resources.flatMap((r) =>
      ["A", "B", "UNNAMED"].map((t) => ({ [r]: [t] })),
    );

    const mismatches: unknown[] = [];
    for (let i = 0; i < 20_000; i++) {
      const granted = map(["self", "conn_a", "conn_b", "*", "connections"]);
      const requested = map(["self", "conn_a", "conn_b"]);
      const result = intersectPermission(granted, requested);
      const exact = calls.every(
        (call) =>
          checkApiKeyPermission(result, call) ===
          (checkApiKeyPermission(granted, call) &&
            checkApiKeyPermission(requested, call)),
      );
      if (!exact || !checkApiKeyPermission(granted, result)) {
        mismatches.push({ granted, requested, result });
      }
    }
    expect(mismatches.slice(0, 5)).toEqual([]);
  });
});

describe("checkRolePermission", () => {
  it("ignores a `*` resource key", () => {
    expect(
      checkRolePermission({ "*": ["*"] }, { conn_9: ["SEND_MESSAGE"] }),
    ).toBe(false);
  });

  it("refuses a wildcard grant wider than a statement with a denial", () => {
    const statement = { self: ["*", "!API_KEY_CREATE"] };
    expect(checkRolePermission(statement, { self: ["*"] })).toBe(false);
    expect(
      checkRolePermission(statement, { self: ["*", "!API_KEY_CREATE"] }),
    ).toBe(true);
  });

  it("applies deny entries and the connections scope like a key", () => {
    const statement = { self: ["*", "!API_KEY_CREATE"], connections: ["*"] };
    expect(checkRolePermission(statement, { self: ["API_KEY_CREATE"] })).toBe(
      false,
    );
    expect(checkRolePermission(statement, { conn_9: ["SEND_MESSAGE"] })).toBe(
      true,
    );
  });

  // Roles stored before deny entries and the connections scope must get the
  // answer Better Auth gave them: its real `role().authorize()`, probed exact
  // then wildcard, OR-ed over a member's roles (`hasPermissionFn`). Callers
  // check one resource at a time (AccessControl), so requests do too.
  it("matches Better Auth for roles without deny entries or connections", () => {
    let seed = 1;
    const random = () => {
      seed = (seed * 1103515245 + 12345) % 2 ** 31;
      return seed / 2 ** 31;
    };
    const pick = <T>(items: readonly T[]) =>
      items[Math.floor(random() * items.length)] as T;
    const subset = <T>(items: readonly T[]) =>
      items.filter(() => random() < 0.4);
    const resources = ["self", "conn_a", "conn_b"] as const;
    const tools = ["A", "B", "*"] as const;
    const statement = (): Permission =>
      Object.fromEntries(
        subset([...resources, "*"]).map((resource) => [
          resource,
          subset(tools),
        ]),
      );
    const betterAuth = (statements: Permission[], requested: Permission) =>
      statements.some((one) => {
        const r = role(one);
        return (
          r.authorize(requested).success ||
          r.authorize(buildWildcardPermission(requested)).success
        );
      });

    const mismatches: unknown[] = [];
    for (let i = 0; i < 20_000; i++) {
      const statements = Array.from({ length: 1 + (i % 2) }, statement);
      const requested = {
        [pick(resources)]: [pick(tools), ...(random() < 0.3 ? ["B"] : [])],
      };
      const ours = statements.some((one) =>
        checkRolePermission(one, requested),
      );
      if (ours !== betterAuth(statements, requested)) {
        mismatches.push({ statements, requested, ours });
      }
    }
    expect(mismatches.slice(0, 5)).toEqual([]);
  });
});
