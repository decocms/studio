import { describe, expect, it, test } from "bun:test";
import {
  StudioPackAgentId,
  editorConnectionOrigin,
  getEditorConnectionId,
  getWellKnownEditorConnection,
  isReservedConnectionId,
  isWellKnownEditorConnection,
  parseEditorConnectionId,
  getWellKnownReportVirtualMCP,
  isStudioPackAgent,
} from "./constants";

describe("StudioPackAgentId", () => {
  test("generates org-scoped manager ids", () => {
    expect(StudioPackAgentId.API_KEY_MANAGER("org_xyz")).toBe(
      "studio-api-key-manager_org_xyz",
    );
  });
});

describe("isStudioPackAgent", () => {
  test("recognises every studio-pack manager id", () => {
    expect(isStudioPackAgent("studio-automation-manager_org_xyz")).toBe(true);
    expect(isStudioPackAgent("studio-connection-manager_org_xyz")).toBe(true);
    expect(isStudioPackAgent("studio-api-key-manager_org_xyz")).toBe(true);
    expect(isStudioPackAgent("studio-store-manager_org_xyz")).toBe(true);
    expect(isStudioPackAgent("studio-usage-manager_org_xyz")).toBe(true);
  });

  test("does not recognise the retired Agent Manager", () => {
    expect(isStudioPackAgent("studio-agent-manager_org_xyz")).toBe(false);
  });

  test("rejects unrelated ids", () => {
    expect(isStudioPackAgent(null)).toBe(false);
    expect(isStudioPackAgent(undefined)).toBe(false);
    expect(isStudioPackAgent("vir_abc")).toBe(false);
    // Retired: its tools are Super Agent built-ins now.
    expect(isStudioPackAgent("studio-task-manager_org_xyz")).toBe(false);
    // Retired with the brand context it managed.
    expect(isStudioPackAgent("studio-brand-manager_org_xyz")).toBe(false);
    expect(isStudioPackAgent("decopilot_org_xyz")).toBe(false);
  });
});

describe("getWellKnownReportVirtualMCP", () => {
  test("pins the Reports agent to the org sidebar", () => {
    expect(getWellKnownReportVirtualMCP("org_xyz", "conn_xyz").pinned).toBe(
      true,
    );
  });
});

describe("deco Editor well-known connection", () => {
  it("round-trips its id and never matches other ids", () => {
    const id = getEditorConnectionId("org_1");
    expect(id).toBe("editor_org_1");
    expect(parseEditorConnectionId(id)).toBe("org_1");
    expect(parseEditorConnectionId("conn_abc")).toBeNull();
    expect(parseEditorConnectionId("org_1_self")).toBeNull();
  });

  it("takes its origin only from the allowlist's first plain https origin", () => {
    expect(editorConnectionOrigin(undefined)).toBeNull();
    expect(editorConnectionOrigin([])).toBeNull();
    expect(editorConnectionOrigin(["https://editor.decocms.com"])).toBe(
      "https://editor.decocms.com",
    );
    expect(editorConnectionOrigin(["https://editor.decocms.com/"])).toBeNull();
    expect(editorConnectionOrigin(["http://editor.decocms.com"])).toBeNull();
    expect(editorConnectionOrigin(["http://localhost:8787"])).toBe(
      "http://localhost:8787",
    );
    expect(editorConnectionOrigin(["not a url"])).toBeNull();
  });

  it("carries no credential and points at <origin>/mcp", () => {
    const c = getWellKnownEditorConnection("org_1", "https://e.example");
    expect(c.connection_url).toBe("https://e.example/mcp");
    expect(c.connection_token).toBeNull();
    expect(c.connection_headers).toBeNull();
    expect(c.oauth_config).toBeNull();
    expect((c.metadata as Record<string, unknown>).isFixed).toBe(true);
  });
});

describe("reserved connection ids and the editor brand", () => {
  test("ids Studio mints in memory are reserved", () => {
    for (const id of [
      "editor_org_1",
      "decopilot_org_1",
      "dev_vmcp_1",
      "org_1_self",
    ]) {
      expect(isReservedConnectionId(id)).toBe(true);
    }
    for (const id of [
      "conn_abc",
      "org_1_dev-assets",
      "org_1_registry",
      "my-editor",
    ]) {
      expect(isReservedConnectionId(id)).toBe(false);
    }
  });

  test("an org may store its own <org>_self (seedOrgDb), not another org's", () => {
    expect(isReservedConnectionId("org_1_self", "org_1")).toBe(false);
    expect(isReservedConnectionId("org_2_self", "org_1")).toBe(true);
    expect(isReservedConnectionId("org_1_self", null)).toBe(true);
    expect(isReservedConnectionId("editor_org_1", "org_1")).toBe(true);
  });

  test("only the built entity is branded; spread keeps it, JSON drops it", () => {
    const e = getWellKnownEditorConnection(
      "org_1",
      "https://editor.decocms.com",
    );
    expect(isWellKnownEditorConnection(e)).toBe(true);
    expect(isWellKnownEditorConnection({ ...e })).toBe(true);
    expect(isWellKnownEditorConnection(JSON.parse(JSON.stringify(e)))).toBe(
      false,
    );
    expect(isWellKnownEditorConnection({ id: "editor_org_1" })).toBe(false);
  });
});
