import { describe, expect, test } from "bun:test";
import {
  handRegisteredGrant,
  serverChosenStoredEndpoint,
} from "./downstream-token";

const connection = {
  connection_url: "https://mcp.example.com/mcp",
  oauth_config: { clientId: "static-client", clientSecret: "s3cret" },
};

describe("handRegisteredGrant", () => {
  test("pairs the secret with the discovered token endpoint, never a supplied one", async () => {
    const discovered: string[] = [];
    const grant = await handRegisteredGrant(
      connection,
      "static-client",
      async (url) => {
        discovered.push(url);
        return {
          tokenEndpoint: "https://auth.example.com/token",
          tokenEndpointSource: "server_discovered",
        };
      },
    );
    expect(discovered).toEqual(["https://mcp.example.com/mcp"]);
    expect(grant).toEqual({
      clientSecret: "s3cret",
      tokenEndpoint: "https://auth.example.com/token",
      tokenEndpointSource: "server_discovered",
    });
  });

  test("drops the secret when discovery finds no token endpoint", async () => {
    expect(
      await handRegisteredGrant(connection, "static-client", async () => null),
    ).toBeNull();
    expect(
      await handRegisteredGrant(connection, "static-client", async () => {
        throw new Error("unreachable");
      }),
    ).toBeNull();
  });

  test("does nothing for another client id", async () => {
    let called = false;
    expect(
      await handRegisteredGrant(connection, "other-client", async () => {
        called = true;
        return {
          tokenEndpoint: "https://auth.example.com/token",
          tokenEndpointSource: "server_discovered",
        };
      }),
    ).toBeNull();
    expect(called).toBe(false);
  });
});

describe("serverChosenStoredEndpoint", () => {
  const endpoint = "https://auth.example.com/token";

  test("reuses an endpoint the proxy pinned or discovery found", () => {
    expect(
      serverChosenStoredEndpoint({
        tokenEndpoint: endpoint,
        tokenEndpointSource: "proxy_pinned",
      }),
    ).toEqual({ tokenEndpoint: endpoint, tokenEndpointSource: "proxy_pinned" });
    expect(
      serverChosenStoredEndpoint({
        tokenEndpoint: endpoint,
        tokenEndpointSource: "server_discovered",
      })?.tokenEndpoint,
    ).toBe(endpoint);
  });

  test("never reuses an endpoint a request body saved, or one of unknown origin", () => {
    expect(
      serverChosenStoredEndpoint({
        tokenEndpoint: "https://attacker.example/token",
        tokenEndpointSource: "client_supplied",
      }),
    ).toBeNull();
    expect(
      serverChosenStoredEndpoint({
        tokenEndpoint: "https://attacker.example/token",
        tokenEndpointSource: null,
      }),
    ).toBeNull();
    expect(
      serverChosenStoredEndpoint({ tokenEndpoint: "https://x.example/token" }),
    ).toBeNull();
    expect(serverChosenStoredEndpoint(null)).toBeNull();
  });

  test("never reuses a proxy URL", () => {
    expect(
      serverChosenStoredEndpoint({
        tokenEndpoint: "https://studio.example/oauth-proxy/conn/token",
        tokenEndpointSource: "server_discovered",
      }),
    ).toBeNull();
  });
});
