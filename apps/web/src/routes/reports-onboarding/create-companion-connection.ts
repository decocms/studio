import type { Client } from "@modelcontextprotocol/sdk/client/index.js";
import type { RegistryItem } from "@/components/store/types";
import { extractConnectionData } from "@/utils/extract-connection-data";
import { unwrapToolResult, type RegistryItemLike } from "./companions-core.ts";

/**
 * Installs a registry app as a new connection of the org and returns its id.
 * Null when the registry item names no way to connect (no remote URL and no
 * STDIO command): the same guard as use-install-from-registry.ts,
 * add-connection-dialog.tsx and connections.tsx, since an installable-looking
 * item can still lack one.
 */
export async function createCompanionConnection({
  selfClient,
  registryItem,
  orgId,
  userId,
}: {
  selfClient: Client;
  registryItem: RegistryItemLike;
  orgId: string;
  userId: string;
}): Promise<string | null> {
  const data = extractConnectionData(
    registryItem as unknown as RegistryItem,
    orgId,
    userId,
    { remoteIndex: 0 },
  );

  const isStdioConnection = data.connection_type === "STDIO";
  const hasUrl = Boolean(data.connection_url);
  const hasStdioConfig =
    isStdioConnection &&
    data.connection_headers &&
    typeof data.connection_headers === "object" &&
    "command" in data.connection_headers;
  if (!hasUrl && !hasStdioConfig) return null;

  const created = await selfClient.callTool({
    name: "COLLECTION_CONNECTIONS_CREATE",
    arguments: { data },
  });
  return unwrapToolResult<{ item: { id: string } }>(created).item.id;
}
