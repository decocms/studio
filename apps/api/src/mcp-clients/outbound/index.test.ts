import { describe, expect, test } from "bun:test";
import type { StudioContext } from "@/core/studio-context";
import type { ConnectionEntity } from "@/tools/connection/schema";
import { createClientPool } from "./client-pool";
import { createOutboundClient } from "./index";

const METADATA_URL = "http://169.254.169.254/latest/meta-data/";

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

describe("createOutboundClient", () => {
  for (const type of ["HTTP", "SSE"] as const) {
    test(`refuses a stored ${type} URL that targets cloud metadata`, async () => {
      // Only the pool is exercised: the guard must throw before headers or a transport are built.
      const ctx = {
        connectionId: undefined,
        getOrCreateClient: createClientPool(),
      } as unknown as StudioContext;

      await expect(
        createOutboundClient(remoteConnection(type, METADATA_URL), ctx),
      ).rejects.toThrow("URLs targeting private networks are not allowed");
    });
  }
});
