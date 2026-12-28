import { describe, expect, it } from "bun:test";
import { BASIC_USAGE_TOOLS } from "@decocms/shared/tools/registry-metadata";
import { assignableAdminRole, botRolePermission } from "./bot-role";

describe("assignableAdminRole", () => {
  it("grants the built-in roles and bot", () => {
    for (const viaToken of [true, false]) {
      expect(assignableAdminRole("user", viaToken)).toBe("user");
      expect(assignableAdminRole("admin", viaToken)).toBe("admin");
      expect(assignableAdminRole("bot", viaToken)).toBe("bot");
    }
  });

  it("never grants owner through the shared token", () => {
    expect(assignableAdminRole("owner", true)).toBeUndefined();
    expect(assignableAdminRole("owner", false)).toBe("owner");
  });

  it("rejects anything else", () => {
    for (const role of [undefined, "", "Owner", "user,owner", ["user"], 1]) {
      expect(assignableAdminRole(role, false)).toBeUndefined();
    }
  });
});

describe("botRolePermission", () => {
  const self = botRolePermission().self ?? [];

  it("reads monitoring and the data lake, manages automations, and posts in channels", () => {
    for (const tool of [
      "MONITORING_STATS",
      "MONITORING_LOGS_LIST",
      "CUSTOMER_LAKE_QUERY",
      "AUTOMATION_CREATE",
      "AUTOMATION_RUN",
      "CHANNELS_CONNECTION_LIST",
      "CHANNELS_CONVERSATION_LIST",
      "CHANNELS_ACTION_SEND",
    ])
      expect(self).toContain(tool);
  });

  it("browses the registry and creates a connection to send its connect link", () => {
    for (const tool of [
      "REGISTRY_ITEM_SEARCH",
      "REGISTRY_ITEM_GET",
      "COLLECTION_REGISTRY_APP_LIST",
      "COLLECTION_REGISTRY_APP_GET",
      "COLLECTION_CONNECTIONS_CREATE",
    ])
      expect(self).toContain(tool);
  });

  it("grants nothing that manages the org, its people or its secrets", () => {
    expect(self).not.toContain("*");
    for (const tool of [
      "ORGANIZATION_MEMBER_ADD",
      "ORGANIZATION_MEMBER_UPDATE_ROLE",
      "COLLECTION_CONNECTIONS_UPDATE",
      "COLLECTION_CONNECTIONS_DELETE",
      "REPORTS_SETUP",
      "API_KEY_CREATE",
      "CHANGE_REQUEST_MERGE",
    ])
      expect(self).not.toContain(tool);
  });

  it("leaves the basic-usage floor to AccessControl", () => {
    expect(self.some((tool) => BASIC_USAGE_TOOLS.has(tool))).toBe(false);
  });
});
