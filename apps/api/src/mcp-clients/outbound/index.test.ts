import { describe, expect, test } from "bun:test";
import type { StudioContext } from "@/core/studio-context";
import type { ConnectionEntity } from "@/tools/connection/schema";
import { getSettings, setGlobalSettings } from "../../settings";
import { createClientPool } from "./client-pool";
import { createOutboundClient } from "./index";

const METADATA_URL = "http://169.254.169.254/latest/meta-data/";
const BLOCKED = "URLs targeting private networks are not allowed";

function remoteConnection(
  connection_type: "HTTP" | "SSE",
  connection_url: string,
): ConnectionEntity {
  return {
    id: "conn_ssrf",
    organization_id: "org_ssrf",
    connection_type,
    connection_url,
  } as ConnectionEntity;
}

// Only the pool is exercised: the guard must throw before headers or a transport are built.
function poolOnlyContext(): StudioContext {
  return {
    connectionId: undefined,
    getOrCreateClient: createClientPool(),
  } as unknown as StudioContext;
}

describe("createOutboundClient", () => {
  for (const type of ["HTTP", "SSE"] as const) {
    test(`refuses a stored ${type} URL that targets cloud metadata`, async () => {
      await expect(
        createOutboundClient(
          remoteConnection(type, METADATA_URL),
          poolOnlyContext(),
        ),
      ).rejects.toThrow(BLOCKED);
    });
  }

  test("exempts only the exact operator-configured MCP URL, not other paths on its origin", async () => {
    const original = getSettings();
    setGlobalSettings({
      ...original,
      planDiagnosisMcpUrl: "http://10.0.0.7/mcp",
    });
    try {
      await expect(
        createOutboundClient(
          remoteConnection("HTTP", "http://10.0.0.7/admin"),
          poolOnlyContext(),
        ),
      ).rejects.toThrow(BLOCKED);

      // The exact URL passes the guard and gets as far as building headers.
      const exact = createOutboundClient(
        remoteConnection("HTTP", "http://10.0.0.7/mcp"),
        poolOnlyContext(),
      );
      await expect(exact).rejects.toThrow();
      await expect(exact).rejects.not.toThrow(BLOCKED);
    } finally {
      setGlobalSettings(original);
    }
  });
});
