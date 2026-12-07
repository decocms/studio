/**
 * A user's own API keys read and deleted through Better Auth's adapter: the
 * same rows and the same owner check as its `/api-key/*` endpoints (a key is
 * the user's own or it is not found).
 *
 * Bearer principals Better Auth holds no session for (MCP OAuth access tokens
 * such as the Studio CLI's) need this because those endpoints require a
 * session. Listing goes through here for every caller that may list: Better
 * Auth's `/api-key/list` returns at most `defaultFindManyLimit` rows, so a user
 * with more keys than that would silently lose the rest.
 */
import { APIError } from "better-auth/api";
import type { BetterAuthInstance, ListApiKeysResult } from "./studio-context";

type ApiKeyRow = ListApiKeysResult[number] & {
  key?: string;
  metadata?: unknown;
  permissions?: unknown;
};

export type ApiKeyRecord = ListApiKeysResult[number];

/** Rows read per query while listing; every page is read. */
export const API_KEY_PAGE_SIZE = 500;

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

function toRecord({ key: _hash, ...row }: ApiKeyRow): ApiKeyRecord {
  return {
    ...row,
    metadata: parseJson(row.metadata),
    permissions: parseJson(row.permissions),
  } as ApiKeyRecord;
}

/** The organization id a key's metadata names, if any. */
function apiKeyOrganizationId(key: { metadata?: unknown }): string | undefined {
  const metadata = key.metadata;
  if (typeof metadata !== "object" || metadata === null) return undefined;
  const organization = (metadata as { organization?: unknown }).organization;
  if (typeof organization !== "object" || organization === null) {
    return undefined;
  }
  const id = (organization as { id?: unknown }).id;
  return typeof id === "string" ? id : undefined;
}

export interface ListApiKeysOptions {
  /** Only keys whose metadata names this organization. */
  organizationId?: string;
  /** Rows per query; defaults to {@link API_KEY_PAGE_SIZE}. */
  pageSize?: number;
}

/**
 * All of the user's keys, read in pages ordered by id, each page starting
 * after the last id of the previous one, so none is dropped.
 * With `organizationId`, rows are narrowed in the query (metadata is JSON
 * text, so by substring) and then matched exactly on the parsed metadata.
 */
export async function listApiKeysForUser(
  auth: BetterAuthInstance,
  userId: string,
  options: ListApiKeysOptions = {},
): Promise<ListApiKeysResult> {
  const { adapter } = await auth.$context;
  const { organizationId, pageSize = API_KEY_PAGE_SIZE } = options;
  const keys: ApiKeyRecord[] = [];
  let after: string | undefined;
  for (;;) {
    const rows = await adapter.findMany<ApiKeyRow>({
      model: "apikey",
      where: [
        { field: "userId", value: userId },
        ...(organizationId
          ? [
              {
                field: "metadata",
                operator: "contains" as const,
                value: organizationId,
              },
            ]
          : []),
        ...(after
          ? [{ field: "id", operator: "gt" as const, value: after }]
          : []),
      ],
      sortBy: { field: "id", direction: "asc" },
      limit: pageSize,
    });
    for (const row of rows) {
      const key = toRecord(row);
      if (organizationId && apiKeyOrganizationId(key) !== organizationId) {
        continue;
      }
      keys.push(key);
    }
    if (rows.length < pageSize) break;
    after = rows[rows.length - 1]?.id;
  }
  return keys as ListApiKeysResult;
}

/** The user's own key by id, or null when it doesn't exist or isn't theirs. */
export async function getApiKeyForUser(
  auth: BetterAuthInstance,
  userId: string,
  keyId: string,
): Promise<ApiKeyRecord | null> {
  const { adapter } = await auth.$context;
  const row = await adapter.findOne<ApiKeyRow>({
    model: "apikey",
    where: [
      { field: "id", value: keyId },
      { field: "userId", value: userId },
    ],
  });
  return row ? toRecord(row) : null;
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
