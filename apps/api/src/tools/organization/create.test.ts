import { describe, expect, it } from "bun:test";
import type { StudioContext } from "../../core/studio-context";
import { authorizeOrganizationCreate, ORGANIZATION_CREATE } from "./create";

describe("ORGANIZATION_CREATE", () => {
  it("rejects a description over 500 characters", () => {
    const result = ORGANIZATION_CREATE.inputSchema.safeParse({
      slug: "acme",
      name: "Acme",
      description: "x".repeat(501),
    });

    expect(result.success).toBe(false);
  });

  it("accepts a description at the 500 character limit", () => {
    const result = ORGANIZATION_CREATE.inputSchema.safeParse({
      slug: "acme",
      name: "Acme",
      description: "x".repeat(500),
    });

    expect(result.success).toBe(true);
  });
});

describe("authorizeOrganizationCreate", () => {
  /** A context whose `access.check` refuses (no role in the path's org). */
  const ctx = (opts: {
    userId?: string;
    apiKey?: boolean;
    scopes?: string[];
  }) => {
    const calls: string[] = [];
    const c = {
      auth: { user: opts.userId ? { id: opts.userId } : undefined },
      boundAuth: {
        isApiKeyPrincipal: opts.apiKey,
        oauthToolScopes: opts.scopes ? new Set(opts.scopes) : undefined,
      },
      access: {
        grant: () => calls.push("grant"),
        check: async () => {
          calls.push("check");
          throw new Error("Access denied to: ORGANIZATION_CREATE");
        },
      },
    } as unknown as StudioContext;
    return { c, calls };
  };

  it("lets any signed-in person create one, whatever their org role", async () => {
    const { c, calls } = ctx({ userId: "u1" });
    expect(await authorizeOrganizationCreate(c)).toBe("u1");
    expect(calls).toEqual(["grant"]);
  });

  it("allows an OAuth token scoped to the tool", async () => {
    const { c, calls } = ctx({ userId: "u1", scopes: ["ORGANIZATION_CREATE"] });
    expect(await authorizeOrganizationCreate(c)).toBe("u1");
    expect(calls).toEqual(["grant"]);
  });

  it("requires a user", async () => {
    const { c, calls } = ctx({});
    await expect(authorizeOrganizationCreate(c)).rejects.toThrow(
      "User ID required",
    );
    expect(calls).toEqual([]);
  });

  it("keeps the regular check for API keys and other OAuth scopes", async () => {
    for (const opts of [
      { userId: "u1", apiKey: true },
      { userId: "u1", scopes: ["ORGANIZATION_LIST"] },
    ]) {
      const { c, calls } = ctx(opts);
      await expect(authorizeOrganizationCreate(c)).rejects.toThrow(
        "Access denied",
      );
      expect(calls).toEqual(["check"]);
    }
  });
});
