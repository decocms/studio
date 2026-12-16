import { describe, expect, it } from "bun:test";
import type { StudioContext } from "@/core/studio-context";
import type { ConnectionEntity } from "@/tools/connection/schema";
import { clientFromConnection } from "./client";

describe("clientFromConnection", () => {
  it("doesn't call a connection that was turned off", async () => {
    let calls = 0;
    const server = Bun.serve({
      port: 0,
      fetch: () => {
        calls++;
        return new Response(null, { status: 500 });
      },
    });
    try {
      const connection = {
        id: "conn_off",
        organization_id: "org_example",
        connection_type: "HTTP",
        connection_url: `http://127.0.0.1:${server.port}/mcp`,
        status: "inactive",
      } as ConnectionEntity;
      await expect(
        clientFromConnection(connection, {} as StudioContext, true),
      ).rejects.toThrow("Connection inactive: conn_off");
      expect(calls).toBe(0);
    } finally {
      server.stop(true);
    }
  });
});
