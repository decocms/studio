import { afterEach, describe, expect, test } from "bun:test";
import { getSettings, setGlobalSettings } from "@/settings";
import {
  createOAuthClientMetadataRoutes,
  studioPublicOrigin,
} from "./oauth-client-metadata";

const PATH = "/api/_oauth/client-metadata.json";

describe("OAuth client ID metadata document", () => {
  const originalSettings = getSettings();
  afterEach(() => setGlobalSettings(originalSettings));

  async function fetchDocument(requestUrl: string, baseUrl?: string) {
    setGlobalSettings({ ...originalSettings, baseUrl });
    return createOAuthClientMetadataRoutes().request(requestUrl);
  }

  test("is public JSON whose client_id is its own URL on BASE_URL", async () => {
    const res = await fetchDocument(
      `http://10.0.0.5:3000${PATH}`,
      "https://studio.example.com/",
    );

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

  test("without BASE_URL, uses the request host over HTTPS", async () => {
    const res = await fetchDocument(`http://studio.self-hosted.example${PATH}`);
    const doc = (await res.json()) as { client_id: string };
    expect(doc.client_id).toBe(`https://studio.self-hosted.example${PATH}`);
  });
});

describe("studioPublicOrigin", () => {
  test("keeps http for local hosts when BASE_URL is unset", () => {
    expect(studioPublicOrigin("http://localhost:3000/x", undefined)).toBe(
      "http://localhost:3000",
    );
    expect(studioPublicOrigin("http://tokyo.localhost/x", undefined)).toBe(
      "http://tokyo.localhost",
    );
  });

  test("drops any path from BASE_URL", () => {
    expect(
      studioPublicOrigin("http://pod/x", "https://studio.example.com/app/"),
    ).toBe("https://studio.example.com");
  });
});
