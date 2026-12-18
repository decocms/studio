/**
 * A user's own API keys read and deleted through Better Auth's adapter: the
 * same rows and the same owner check as its `/api-key/*` endpoints (a key is
 * the user's own or it is not found). Channel share keys are managed
 * org-wide, so they also have organization-scoped variants.
 *
 * Bearer principals Better Auth holds no session for (MCP OAuth access tokens
 * such as the Studio CLI's) need this because those endpoints require a
 * session. Listing goes through here for every caller that may list: Better
 * Auth's `/api-key/list` returns at most `defaultFindManyLimit` rows, so a user
 * with more keys than that would silently lose the rest. Lists are paged by
 * id, so one response never holds thousands of keys.
 */
import { APIError } from "better-auth/api";
import type {
  ApiKeyPage,
  BetterAuthInstance,
  ListApiKeysOptions,
  ListApiKeysResult,
} from "./studio-context";

type ApiKeyRow = ListApiKeysResult[number] & {
  key?: string;
  metadata?: unknown;
  permissions?: unknown;
};

export type ApiKeyRecord = ListApiKeysResult[number];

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

/** Keys per page when the caller doesn't say. */
export const API_KEY_PAGE_DEFAULT_LIMIT = 50;
/** The most keys one page returns. */
export const API_KEY_PAGE_MAX_LIMIT = 200;

/** Whether a key belongs on the page: the organization, then `match`. */
function accepts(key: ApiKeyRecord, options: ListApiKeysOptions): boolean {
  if (
    options.organizationId &&
    apiKeyOrganizationId(key) !== options.organizationId
  ) {
    return false;
  }
  return options.match ? options.match(key) : true;
}

function pageLimit(limit: number | undefined): number {
  const n = Number.isFinite(limit)
    ? Math.floor(limit as number)
    : API_KEY_PAGE_DEFAULT_LIMIT;
  return Math.min(Math.max(n, 1), API_KEY_PAGE_MAX_LIMIT);
}

/**
 * Adds the rows that belong on the page to `keys`, in order. True once `keys`
 * holds `limit` and another row that belongs was found after them, so there
 * is a next page.
 */
function fill(
  rows: ApiKeyRow[],
  keys: ApiKeyRecord[],
  limit: number,
  options: ListApiKeysOptions,
): boolean {
  for (const row of rows) {
    const key = toRecord(row);
    if (!accepts(key, options)) continue;
    if (keys.length === limit) return true;
    keys.push(key);
  }
  return false;
}

const pageOf = (keys: ApiKeyRecord[], hasMore: boolean): ApiKeyPage => ({
  keys: keys as ListApiKeysResult,
  nextCursor: hasMore ? (keys[keys.length - 1]?.id ?? null) : null,
});

type ApiKeyWhere = Parameters<
  Awaited<BetterAuthInstance["$context"]>["adapter"]["findMany"]
>[0]["where"];

/**
 * One page ordered by id: the first `limit` keys after the `cursor` id that
 * belong on it, among the rows `scope` selects. With `organizationId`, rows
 * are narrowed in the query (metadata is JSON text, so by substring) and then
 * matched exactly on the parsed metadata. When that match or `match` drops
 * rows, the next rows are read until the page is full or the rows run out.
 */
async function listApiKeys(
  auth: BetterAuthInstance,
  scope: NonNullable<ApiKeyWhere>,
  options: ListApiKeysOptions,
): Promise<ApiKeyPage> {
  const { adapter } = await auth.$context;
  const { organizationId } = options;
  const limit = pageLimit(options.limit);
  // One row past the page tells whether there is a next one.
  const batch = limit + 1;
  const keys: ApiKeyRecord[] = [];
  let after = options.cursor ?? undefined;
  for (;;) {
    const rows = await adapter.findMany<ApiKeyRow>({
      model: "apikey",
      where: [
        ...scope,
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
      limit: batch,
    });
    if (fill(rows, keys, limit, options)) return pageOf(keys, true);
    if (rows.length < batch) return pageOf(keys, false);
    after = rows[rows.length - 1]?.id;
  }
}

/** One page of the user's keys; see `listApiKeys`. */
export function listApiKeysForUser(
  auth: BetterAuthInstance,
  userId: string,
  options: ListApiKeysOptions = {},
): Promise<ApiKeyPage> {
  return listApiKeys(auth, [{ field: "referenceId", value: userId }], options);
}

/**
 * One page of the keys whose metadata names the organization, whoever created
 * them. Rows never carry the key hash, so this exposes metadata only.
 */
export function listApiKeysForOrganization(
  auth: BetterAuthInstance,
  organizationId: string,
  options: Omit<ListApiKeysOptions, "organizationId"> = {},
): Promise<ApiKeyPage> {
  return listApiKeys(auth, [], { ...options, organizationId });
}

/**
 * The same page cut from a list already read in full (Better Auth's
 * `/api-key/list`), for callers whose keys aren't read from the table.
 */
export function pageApiKeys(
  all: ListApiKeysResult,
  options: ListApiKeysOptions = {},
): ApiKeyPage {
  const { cursor } = options;
  const rows = [...(all as ApiKeyRow[])]
    .filter((row) => !cursor || row.id > cursor)
    .sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
  const keys: ApiKeyRecord[] = [];
  return pageOf(keys, fill(rows, keys, pageLimit(options.limit), options));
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
      { field: "referenceId", value: userId },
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
    { field: "referenceId", value: userId },
  ];
  const own = await adapter.findOne({ model: "apikey", where });
  if (!own) {
    throw new APIError("NOT_FOUND", { message: "API Key not found" });
  }
  await adapter.delete({ model: "apikey", where });
}

/** A key by id, or null when it doesn't exist or isn't the organization's. */
export async function getApiKeyForOrganization(
  auth: BetterAuthInstance,
  organizationId: string,
  keyId: string,
): Promise<ApiKeyRecord | null> {
  const { adapter } = await auth.$context;
  const row = await adapter.findOne<ApiKeyRow>({
    model: "apikey",
    where: [{ field: "id", value: keyId }],
  });
  if (!row) return null;
  const key = toRecord(row);
  return apiKeyOrganizationId(key) === organizationId ? key : null;
}

/** Deletes a key of the organization; any other is reported as not found. */
export async function deleteApiKeyForOrganization(
  auth: BetterAuthInstance,
  organizationId: string,
  keyId: string,
): Promise<void> {
  if (!(await getApiKeyForOrganization(auth, organizationId, keyId))) {
    throw new APIError("NOT_FOUND", { message: "API Key not found" });
  }
  const { adapter } = await auth.$context;
  await adapter.delete({
    model: "apikey",
    where: [{ field: "id", value: keyId }],
  });
}

export interface ApiKeyCreator {
  id: string;
  name: string | null;
  email: string | null;
}

/** Name and email of the users who created keys, in one query. */
export async function apiKeyCreators(
  auth: BetterAuthInstance,
  userIds: string[],
): Promise<Map<string, ApiKeyCreator>> {
  const ids = [...new Set(userIds)];
  if (ids.length === 0) return new Map();
  const { adapter } = await auth.$context;
  const users = await adapter.findMany<{
    id: string;
    name?: string | null;
    email?: string | null;
  }>({
    model: "user",
    where: [{ field: "id", value: ids, operator: "in" }],
    limit: ids.length,
  });
  return new Map(
    users.map((user) => [
      user.id,
      { id: user.id, name: user.name || null, email: user.email || null },
    ]),
  );
}
