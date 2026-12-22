import { describe, expect, test } from "bun:test";
import { CHANNEL_WORKER_SOURCES } from "@/settings";
import { isNativeSource, NATIVE_SOURCES } from "@/storage/channels";
import { inventory, listedActions } from "../action-binding";
import { nativeProviderOf } from "./index";
import { jiraProvider } from "./jira";

describe("native providers", () => {
  test("every native source has a provider, and no worker", () => {
    for (const source of NATIVE_SOURCES) {
      expect(nativeProviderOf(source), source).toBeDefined();
      expect(CHANNEL_WORKER_SOURCES as readonly string[]).not.toContain(source);
    }
  });

  test("a worker's source, or an unknown one, has none", () => {
    for (const source of [...CHANNEL_WORKER_SOURCES, "constructor", ""]) {
      expect(nativeProviderOf(source), source).toBeUndefined();
      expect(isNativeSource(source), source).toBe(false);
    }
  });

  test("jira is native, on the org's integration, and lists its setup, send and read actions, each one inventoried", async () => {
    expect(nativeProviderOf("jira")).toBe(jiraProvider);
    expect(jiraProvider).toMatchObject({
      source: "jira",
      runtime: "native",
      credential: "org-integration",
    });
    const tools = (await jiraProvider.listTools()).map((t) => t.name);
    expect(tools).toEqual([
      "list_boards",
      "save_board_selection",
      "backfill_board",
      "webhook_setup",
      "disconnect",
      "send_message",
      "transition_issue",
      "assign_issue",
      "edit_labels",
      "create_issue",
      "add_remote_link",
      "list_transitions",
      "list_statuses",
      "search_issues",
    ]);
    expect(listedActions("jira", await jiraProvider.listTools())).toHaveLength(
      tools.length,
    );
    // And every inventoried action is one it has.
    expect([...tools].sort()).toEqual(
      inventory()
        .filter(({ source }) => source === "jira")
        .map(({ tool }) => tool)
        .sort(),
    );
    await expect(
      jiraProvider.callTool({
        ctx: null as never,
        target: { organizationId: "org_example", connectionId: "chan_example" },
        tool: "get_issue",
        args: {},
        actor: { viewer: "member@example.com" },
        signal: new AbortController().signal,
      }),
    ).rejects.toThrow("unknown action");
  });

  test("jira's inventory and its tools come from one list of actions", async () => {
    const tools = await jiraProvider.listTools();
    expect(Object.keys(jiraProvider.actions)).toEqual(tools.map((t) => t.name));
    for (const tool of tools) {
      expect(tool.description, tool.name).toBeTruthy();
      expect(tool.inputSchema, tool.name).toMatchObject({ type: "object" });
    }
  });
});
