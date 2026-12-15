import { afterEach, describe, expect, test } from "bun:test";
import { getSettings, setGlobalSettings } from "@/settings";
import {
  clientMetadataDocumentOrigin,
  createOAuthClientMetadataRoutes,
} from "./oauth-client-metadata";

const PATH = "/api/_oauth/client-metadata.json";

describe("OAuth client ID metadata document", () => {
  const originalSettings = getSettings();
  afterEach(() => setGlobalSettings(originalSettings));

  function fetchDocument(
    baseUrl: string | undefined,
    oauthClientIdMetadataDocument = true,
  ) {
    setGlobalSettings({
      ...originalSettings,
      baseUrl,
      oauthClientIdMetadataDocument,
    });
    return createOAuthClientMetadataRoutes().request(
      `http://10.0.0.5:3000${PATH}`,
    );
  }

  test("is public JSON whose client_id is its own URL on BASE_URL", async () => {
    const res = await fetchDocument("https://studio.example.com/");

    expect(res.status).toBe(200);
    expect(res.headers.get("content-type")).toContain("application/json");
    expect(res.headers.get("cache-control")).toBe("public, max-age=3600");
    expect(await res.json()).toEqual({
      client_id: `https://studio.example.com${PATH}`,
      client_name: "@decocms/studio MCP client",
      client_uri: "https://studio.example.com",
      redirect_uris: ["https://studio.example.com/oauth/callback"],
      grant_types: ["authorization_code", "refresh_token"],
      response_types: ["code"],
      token_endpoint_auth_method: "none",
    });
  });

  test("is not published when the operator turns it off", async () => {
    expect(
      (await fetchDocument("https://studio.example.com", false)).status,
    ).toBe(404);
  });

  test("is not published without a public HTTPS BASE_URL", async () => {
    for (const baseUrl of [
      undefined,
      "http://studio.example.com",
      "https://localhost:3000",
      "https://studio.localhost",
      "https://127.0.0.1",
    ]) {
      expect((await fetchDocument(baseUrl)).status).toBe(404);
    }
  });
});

describe("clientMetadataDocumentOrigin", () => {
  test("drops any path from BASE_URL", () => {
    expect(
      clientMetadataDocumentOrigin({
        baseUrl: "https://studio.example.com/app/",
        oauthClientIdMetadataDocument: true,
      }),
    ).toBe("https://studio.example.com");
  });
});
