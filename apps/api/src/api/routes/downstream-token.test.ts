import { describe, expect, test } from "bun:test";
import { handRegisteredGrant } from "./downstream-token";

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
        return "https://auth.example.com/token";
      },
    );
    expect(discovered).toEqual(["https://mcp.example.com/mcp"]);
    expect(grant).toEqual({
      clientSecret: "s3cret",
      tokenEndpoint: "https://auth.example.com/token",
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
        return "https://auth.example.com/token";
      }),
    ).toBeNull();
    expect(called).toBe(false);
  });
});
