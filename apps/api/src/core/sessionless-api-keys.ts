/**
 * API key list and delete for bearer principals Better Auth holds no session
 * for (MCP OAuth access tokens such as the Studio CLI's, Studio JWTs). Its
 * `/api-key/list` and `/api-key/delete` endpoints require a session, so these
 * mirror them through Better Auth's own adapter: the same rows, the same
 * owner check (a key is the user's own or it is not found).
 */
import { APIError } from "better-auth/api";
import type { BetterAuthInstance, ListApiKeysResult } from "./studio-context";

type ApiKeyRow = ListApiKeysResult[number] & {
  key?: string;
  metadata?: unknown;
  permissions?: unknown;
};

/** Better Auth stores both as JSON text; older rows hold metadata stringified twice. */
function parseJson(value: unknown): unknown {
  let parsed = value;
  for (let depth = 0; depth < 2 && typeof parsed === "string"; depth++) {
    try {
      parsed = JSON.parse(parsed);
    } catch {
      return null;
    }
  }
  return parsed ?? null;
}

export async function listApiKeysForUser(
  auth: BetterAuthInstance,
  userId: string,
): Promise<ListApiKeysResult> {
  const { adapter } = await auth.$context;
  const rows = await adapter.findMany<ApiKeyRow>({
    model: "apikey",
    where: [{ field: "userId", value: userId }],
  });
  return rows.map(({ key: _hash, ...row }) => ({
    ...row,
    metadata: parseJson(row.metadata),
    permissions: parseJson(row.permissions),
  })) as ListApiKeysResult;
}

/** Deletes the user's own key; anyone else's is reported as not found. */
export async function deleteApiKeyForUser(
  auth: BetterAuthInstance,
  userId: string,
  keyId: string,
): Promise<void> {
  const { adapter } = await auth.$context;
  const where = [
    { field: "id", value: keyId },
    { field: "userId", value: userId },
  ];
  const own = await adapter.findOne({ model: "apikey", where });
  if (!own) {
    throw new APIError("NOT_FOUND", { message: "API Key not found" });
  }
  await adapter.delete({ model: "apikey", where });
}
