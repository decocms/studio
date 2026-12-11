import { describe, expect, it } from "bun:test";
import { composeSandboxRef, refSlugSource } from "./sandbox-ref";

describe("composeSandboxRef", () => {
  it("composes agent ref from org + virtualMcp + branch", () => {
    expect(
      composeSandboxRef({
        orgId: "org_123",
        virtualMcpId: "vm_abc",
        branch: "deco/silver-fox",
      }),
    ).toBe("agent:org_123:vm_abc:deco/silver-fox");
  });

  it("preserves slashes and special chars in branch (no encoding)", () => {
    // refs are opaque routing keys, not URLs — encoding is the runner's job.
    expect(
      composeSandboxRef({
        orgId: "o",
        virtualMcpId: "v",
        branch: "feat/abc-123_x.y",
      }),
    ).toBe("agent:o:v:feat/abc-123_x.y");
  });

  it("adds a scoped run's key, and leaves every other ref as it was", () => {
    const base = { orgId: "org_1", virtualMcpId: "vm_2", branch: "thread:t_1" };
    expect(composeSandboxRef(base)).toBe("agent:org_1:vm_2:thread:t_1");
    expect(composeSandboxRef({ ...base, scope: "run-abc" })).toBe(
      "agent:org_1:vm_2:thread:t_1@run-abc",
    );
    expect(composeSandboxRef({ ...base, scope: "" })).toBe(
      composeSandboxRef(base),
    );
  });

  it("rejects empty agent fields", () => {
    expect(() =>
      composeSandboxRef({ orgId: "", virtualMcpId: "v", branch: "b" }),
    ).toThrow();
    expect(() =>
      composeSandboxRef({ orgId: "o", virtualMcpId: "", branch: "b" }),
    ).toThrow();
    expect(() =>
      composeSandboxRef({ orgId: "o", virtualMcpId: "v", branch: "" }),
    ).toThrow();
  });
});

describe("refSlugSource", () => {
  it("returns the branch of an agent ref", () => {
    expect(refSlugSource("agent:org_1:vm_2:deco/silver-fox")).toBe(
      "deco/silver-fox",
    );
  });

  it("keeps every segment past the third, so a branch may contain ':'", () => {
    // A thread-scoped branch is itself `thread:<threadId>/<connId>`; splitting
    // on ":" and taking parts[3] alone would truncate it to "thread".
    expect(refSlugSource("agent:o:v:thread:thrd_abc/conn_Def")).toBe(
      "thread:thrd_abc/conn_Def",
    );
  });

  it("returns '' for a ref in neither encoding", () => {
    expect(refSlugSource("legacy-opaque")).toBe("");
  });

  it("returns '' for a truncated agent ref", () => {
    expect(refSlugSource("agent:org:vmcp")).toBe("");
  });

  it("round-trips composeSandboxRef", () => {
    const branch = "thread:thrd_1/conn_2";
    expect(
      refSlugSource(
        composeSandboxRef({ orgId: "o", virtualMcpId: "v", branch }),
      ),
    ).toBe(branch);
  });
});
