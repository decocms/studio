import { type Kysely, type RawBuilder, sql } from "kysely";
import {
  RepositoryBindingSchema,
  type RepositoryBinding,
} from "@decocms/shared/sdk/types/virtual-mcp";
import { repositoryBindingKey } from "@decocms/shared/repository-binding";
import type { Database } from "./types";

type RepositoryMetadata = Record<string, unknown> & {
  repository?: RepositoryBinding | null;
  additionalRepositories?: RepositoryBinding[] | null;
};

// Database compatibility only: retain one physical spelling so older replicas
// can update or clear a binding without leaving a stale second copy behind.
const STORED_KEYS = {
  repository: "githubRepo",
  additionalRepositories: "githubRepos",
} as const;

export function repositoryMetadataStorageKey(key: string): string {
  return key === "repository" || key === "additionalRepositories"
    ? STORED_KEYS[key]
    : key;
}

function object(value: unknown): Record<string, unknown> | null {
  return value !== null && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

function binding(value: unknown): RepositoryBinding | null {
  const source = object(value);
  // Compatibility: early GitHub bindings predate the required URL. Only those
  // two-segment records can recover a host without guessing another provider.
  const legacyUrl =
    source &&
    source.url === undefined &&
    typeof source.owner === "string" &&
    /^[\w.-]+$/.test(source.owner) &&
    typeof source.name === "string" &&
    /^[\w.-]+$/.test(source.name)
      ? `https://github.com/${source.owner}/${source.name}`
      : undefined;
  const parsed = RepositoryBindingSchema.safeParse(
    legacyUrl ? { ...source, url: legacyUrl } : value,
  );
  if (!parsed.success) return null;
  try {
    return bindingForStorage(parsed.data) ?? null;
  } catch {
    return null;
  }
}

export function readRepositoryMetadata(
  value: unknown,
): RepositoryMetadata | null {
  const source = object(value);
  if (!source) return null;
  const result: RepositoryMetadata = { ...source };
  for (const [key, storedKey] of Object.entries(STORED_KEYS)) {
    delete result[storedKey];
    if (!(key in source) && !(storedKey in source)) continue;
    const stored = Object.hasOwn(source, key) ? source[key] : source[storedKey];
    if (key === "repository") {
      result.repository = binding(stored);
    } else {
      result.additionalRepositories =
        stored === null
          ? null
          : Array.isArray(stored)
            ? stored
                .map(binding)
                .filter((repo): repo is RepositoryBinding => repo !== null)
            : [];
    }
  }
  return result;
}

/**
 * A project's metadata as read from its row. `connections.repository_id` is
 * the repository reference; the id in the JSON binding is only the fallback
 * for rows whose column is NULL. The column names no repository by itself, so
 * it is ignored when the row has no binding. Without `releases`, which moved
 * to `project_drafts`.
 */
export function readProjectRepositoryMetadata(
  value: unknown,
  repositoryId: string | null | undefined,
): RepositoryMetadata | null {
  const metadata = readRepositoryMetadata(value);
  delete metadata?.releases;
  if (!repositoryId || !metadata?.repository) return metadata;
  return { ...metadata, repository: { ...metadata.repository, repositoryId } };
}

/**
 * The metadata a project write stores, with the row's `releases`: its drafts
 * from before `project_drafts` (migration 328). No read returns them, so a
 * write would drop them, and the previous release needs them after a rollback.
 */
export function keepStoredReleases(
  metadata: Record<string, unknown> | null,
  stored: unknown,
): Record<string, unknown> | null {
  const releases = object(parseStored(stored))?.releases;
  return releases === undefined ? metadata : { ...metadata, releases };
}

function bindingForStorage(
  value: unknown,
): RepositoryBinding | null | undefined {
  if (value === null || value === undefined) return value;
  const parsed = RepositoryBindingSchema.parse(value);
  const url = new URL(parsed.url);
  if (url.protocol !== "https:" && url.protocol !== "http:")
    throw new Error("Repository URL must use HTTP or HTTPS");
  // Persist identity, never credentials embedded in an imported clone URL.
  url.username = "";
  url.password = "";
  url.search = "";
  url.hash = "";
  return { ...parsed, url: url.toString() };
}

export function writeRepositoryMetadata(
  metadata: Record<string, unknown> | null | undefined,
): Record<string, unknown> | null {
  if (!metadata) return null;
  const result = { ...metadata };
  for (const [key, storedKey] of Object.entries(STORED_KEYS)) {
    // Compatibility is for stored rows only. Reject old client payloads so an
    // outdated browser cannot silently erase a binding during a metadata write.
    if (Object.hasOwn(metadata, storedKey))
      throw new Error(
        `Repository metadata must use ${key}; ${storedKey} is a database compatibility key`,
      );
    delete result[key];
    delete result[storedKey];
    if (!Object.hasOwn(metadata, key)) continue;
    const value = metadata[key];
    if (key === "repository") result[storedKey] = bindingForStorage(value);
    else if (value === null || value === undefined) result[storedKey] = value;
    else {
      if (!Array.isArray(value))
        throw new Error("Additional repositories must be an array");
      result[storedKey] = value.map((repo) => bindingForStorage(repo));
    }
  }
  return result;
}

function parseStored(value: unknown): unknown {
  if (typeof value !== "string") return value;
  try {
    return JSON.parse(value);
  } catch {
    return null;
  }
}

function bindingKey(value: unknown): string | null {
  const url = object(value)?.url;
  return typeof url === "string" ? repositoryBindingKey({ url }) : null;
}

/**
 * The `connections.repository_id` a project metadata write may store, and the
 * metadata to store beside it. The column is the only place a write puts the
 * id: the stored binding never carries `repositoryId`, whatever the caller
 * sent. Deploy only after every replica reads the id from the column
 * (`readProjectRepositoryMetadata`); a replica that reads it from the JSON
 * sees rows written here as unlinked.
 *
 * The id a caller sends is no foreign key, so it can name a repository that
 * was unlinked or belongs to another organization. Such an id is not stored.
 *
 * A binding without a usable id keeps the row's current reference while it
 * still names the stored repository, because clients rebuild metadata from
 * fields that do not always carry the id. For a row written before the column
 * existed, that reference is the id in its stored JSON: the write moves it to
 * the column when the repository still exists, so the row does not come out
 * unlinked.
 */
export async function resolveRepositoryLink<
  M extends Record<string, unknown> | null | undefined,
>(
  db: Kysely<Database>,
  organizationId: string,
  metadata: M,
  stored?: { metadata: unknown; repositoryId: string | null } | null,
): Promise<{ metadata: M; repositoryId: string | null }> {
  const incoming = object(metadata?.repository);
  if (!metadata || !incoming) return { metadata, repositoryId: null };
  const { repositoryId: id, ...unlinked } = incoming;
  const next = { ...metadata, repository: unlinked };
  const owned = async (candidate: unknown): Promise<string | null> => {
    if (typeof candidate !== "string" || candidate.length === 0) return null;
    const repository = await db
      .selectFrom("repositories")
      .select("id")
      .where("id", "=", candidate)
      .where("organization_id", "=", organizationId)
      .executeTakeFirst();
    return repository?.id ?? null;
  };
  const named = await owned(id);
  if (named) return { metadata: next, repositoryId: named };
  if (!stored) return { metadata: next, repositoryId: null };
  const key = bindingKey(incoming);
  const previous = readRepositoryMetadata(
    parseStored(stored.metadata),
  )?.repository;
  if (key === null || key !== bindingKey(previous))
    return { metadata: next, repositoryId: null };
  return {
    metadata: next,
    repositoryId: stored.repositoryId ?? (await owned(previous?.repositoryId)),
  };
}

/**
 * `metadata` (jsonb) without `repositoryId` wherever a binding names `id`,
 * under both the stored keys and the canonical ones mixed-format rows carry.
 */
export function stripRepositoryId(
  metadata: RawBuilder<unknown>,
  id: string,
): RawBuilder<unknown> {
  const path = (key: string) => sql.lit(`{${key},repositoryId}`);
  const single = (key: string) => sql`
    lateral (select case
      when prev.m #>> ${path(key)} = ${id} then prev.m #- ${path(key)}
      else prev.m end as m) `;
  const list = (key: string) => sql`
    lateral (select case
      when jsonb_typeof(prev.m -> ${sql.lit(key)}) = 'array' then
        jsonb_set(prev.m, ${sql.lit(`{${key}}`)}, (
          select coalesce(jsonb_agg(
            case when entry.value ->> 'repositoryId' = ${id}
              then entry.value - 'repositoryId' else entry.value end
            order by entry.position), '[]'::jsonb)
          from jsonb_array_elements(prev.m -> ${sql.lit(key)})
            with ordinality as entry(value, position)))
      else prev.m end as m) `;
  const steps = [
    ...Object.entries(STORED_KEYS).flatMap(([key, storedKey]) =>
      key === "repository"
        ? [single(key), single(storedKey)]
        : [list(key), list(storedKey)],
    ),
  ];
  // Each step reads the previous one's output, so `prev` is re-aliased per step.
  return steps.reduce<RawBuilder<unknown>>(
    (prev, step) =>
      sql`(select next.m from (select ${prev} as m) prev, ${step} next)`,
    metadata,
  );
}
