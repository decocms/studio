import { describe, expect, test } from "bun:test";
import { WellKnownOrgMCPId } from "@decocms/shared/sdk";
import type { StudioContext } from "../../core/studio-context";
import type { VirtualMCPEntity } from "../../tools/virtual/schema";
import { namespaceCode } from "@decocms/mcp-utils/aggregate";
import { codeAgentBoardConnection, virtualMcpExposedTools } from "./index";

type VmcpArg = Pick<
  VirtualMCPEntity,
  "organization_id" | "metadata" | "connections"
>;

function vmcp(overrides: Record<string, unknown> = {}): VmcpArg {
  return {
    organization_id: "org_1",
    metadata: { repository: { url: "https://github.com/acme/widget" } },
    connections: [{ connection_id: "conn_github" }],
    ...overrides,
  } as VmcpArg;
}

describe("codeAgentBoardConnection", () => {
  test("grafts a scoped SELF connection onto a coding agent", () => {
    const conn = codeAgentBoardConnection(vmcp());
    expect(conn).not.toBeNull();
    expect(conn?.connection_id).toBe(WellKnownOrgMCPId.SELF("org_1"));
    expect(conn?.selected_tools).toEqual([
      "TASK_BOARD_ITEM_LIST",
      "TASK_BOARD_ITEM_CREATE",
      "TASK_BOARD_ITEM_UPDATE",
      "TASK_BOARD_COMMENT_CREATE",
    ]);
    // Never REVIEW_DECISION or PROMOTE — an agent must not sign off on its own work.
    expect(conn?.selected_tools).not.toContain("TASK_BOARD_REVIEW_DECISION");
    expect(conn?.selected_tools).not.toContain(
      "TASK_BOARD_PROMOTE_TO_PRODUCTION",
    );
  });

  test("skips an agent without a github repo (no checkout, not a coding agent)", () => {
    expect(codeAgentBoardConnection(vmcp({ metadata: {} }))).toBeNull();
    expect(
      codeAgentBoardConnection(vmcp({ metadata: { repository: null } })),
    ).toBeNull();
  });

  test("skips a well-known agent that resolves with no organization", () => {
    expect(codeAgentBoardConnection(vmcp({ organization_id: "" }))).toBeNull();
  });

  test("does not double-graft when the agent already declares SELF", () => {
    const selfId = WellKnownOrgMCPId.SELF("org_1");
    const conn = codeAgentBoardConnection(
      vmcp({
        connections: [
          { connection_id: "conn_github" },
          { connection_id: selfId },
        ],
      }),
    );
    expect(conn).toBeNull();
  });
});

describe("virtualMcpExposedTools", () => {
  const ctx = (items: unknown[], agents: Record<string, unknown> = {}) =>
    ({
      storage: {
        connections: { list: async () => ({ items }) },
        virtualMcps: { findById: async (id: string) => agents[id] ?? null },
      },
    }) as unknown as StudioContext;

  test("follows the connections the agent surface adds at runtime", async () => {
    const agent = {
      ...vmcp({
        connections: [
          { connection_id: "conn_github", selected_tools: ["READ"] },
        ],
      }),
      id: "vmcp_1",
    } as VirtualMCPEntity;
    const exposed = await virtualMcpExposedTools(
      agent,
      ctx([
        { id: "conn_shared", status: "active", metadata: { orgShared: true } },
        { id: "conn_private", status: "active", metadata: {} },
        { id: "conn_github", status: "active", metadata: { orgShared: true } },
      ]),
    );
    expect(exposed).toEqual({
      conn_github: ["READ"],
      conn_shared: null,
      [WellKnownOrgMCPId.SELF("org_1")]: [
        "TASK_BOARD_ITEM_LIST",
        "TASK_BOARD_ITEM_CREATE",
        "TASK_BOARD_ITEM_UPDATE",
        "TASK_BOARD_COMMENT_CREATE",
      ],
      dev_vmcp_1: null,
    });
  });

  test("replaces a nested agent's row with its own connections", async () => {
    const nested = {
      id: "vmcp_inner",
      organization_id: "org_1",
      status: "active",
      metadata: {},
      connections: [
        { connection_id: "conn_x", selected_tools: null },
        { connection_id: "conn_y", selected_tools: ["ONLY"] },
      ],
    };
    const agent = {
      id: "vmcp_outer",
      organization_id: "org_1",
      metadata: {},
      connections: [
        {
          connection_id: "vmcp_inner",
          // The nested agent's aggregated names: `<code>_<tool>`.
          selected_tools: [
            `${namespaceCode("conn_x")}_READ`,
            `${namespaceCode("conn_y")}_OTHER`,
          ],
        },
        // A cycle back to the outer agent adds nothing.
        { connection_id: "vmcp_outer", selected_tools: null },
      ],
    } as VirtualMCPEntity;
    const exposed = await virtualMcpExposedTools(
      agent,
      ctx([], { vmcp_inner: nested, vmcp_outer: agent }),
    );
    expect(exposed).toEqual({ conn_x: ["READ"], dev_vmcp_outer: null });
  });
});
