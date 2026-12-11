import { describe, expect, test } from "bun:test";
import { CHANNEL_WORKER_SOURCES } from "@/settings";
import { isNativeSource, NATIVE_SOURCES } from "@/storage/channels";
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

  test("jira has no actions yet, and refuses any", async () => {
    expect(nativeProviderOf("jira")).toBe(jiraProvider);
    expect(await jiraProvider.listTools()).toEqual([]);
    await expect(
      jiraProvider.callTool(
        null as never,
        { organizationId: "org_example", connectionId: "chan_example" },
        "get_issue",
        {},
        { viewer: "member@example.com" },
      ),
    ).rejects.toThrow("unknown action");
  });
});
