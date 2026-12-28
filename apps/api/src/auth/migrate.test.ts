import { describe, expect, it } from "bun:test";
import { getAuthTables } from "better-auth/db";
import { hasPendingChanges } from "./migrate";
import { MCP_OAUTH_TABLES } from "./mcp-oauth";
import { schemaPlugins } from "./schema-options";

describe("hasPendingChanges", () => {
  it("runs a plan that only adds indexes", () => {
    expect(
      hasPendingChanges({
        toBeCreated: [],
        toBeAdded: [],
        toBeAddedIndexes: [{ table: "apikey" }],
      }),
    ).toBe(true);
  });

  it("skips an empty plan", () => {
    expect(
      hasPendingChanges({
        toBeCreated: [],
        toBeAdded: [],
        toBeAddedIndexes: [],
      }),
    ).toBe(false);
  });
});

describe("schemaPlugins", () => {
  const tables = getAuthTables({ plugins: schemaPlugins() });

  it("keeps API keys on the existing userId column", () => {
    expect(tables.apikey?.fields.referenceId?.fieldName).toBe("userId");
    expect(tables.apikey?.fields.configId?.defaultValue).toBe("default");
  });

  it("puts the OAuth provider's tokens and consents in their own tables", () => {
    expect(tables.oauthClient?.modelName).toBe(MCP_OAUTH_TABLES.client);
    expect(tables.oauthAccessToken?.modelName).toBe(
      MCP_OAUTH_TABLES.accessToken,
    );
    expect(tables.oauthRefreshToken?.modelName).toBe(
      MCP_OAUTH_TABLES.refreshToken,
    );
    expect(tables.oauthConsent?.modelName).toBe(MCP_OAUTH_TABLES.consent);
  });

  it("never reuses a table name of the removed mcp() plugin", () => {
    const names = Object.values(tables).map((table) => table.modelName);
    for (const legacy of [
      "oauthApplication",
      "oauthAccessToken",
      "oauthConsent",
    ]) {
      expect(names).not.toContain(legacy);
    }
  });
});
