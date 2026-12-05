import { EDITOR_V8_METADATA_KEY } from "@decocms/shared/editor-v8";
/**
 * Connection Storage Implementation
 *
 * Handles CRUD operations for MCP connections using Kysely (database-agnostic).
 * All connections are organization-scoped.
 */

import {
  readProjectRepositoryMetadata,
  resolveRepositoryLink,
  writeRepositoryMetadata,
} from "./repository-metadata";
import {
  type Insertable,
  type Kysely,
  type RawBuilder,
  sql,
  type SqlBool,
  type Updateable,
} from "kysely";
import type {
  OrderByExpression,
  WhereExpression,
} from "@decocms/bindings/collections";
import type { CredentialVault } from "../encryption/credential-vault";
import type {
  ConnectionEntity,
  ConnectionParameters,
  OAuthConfig,
  StdioConnectionParameters,
} from "../tools/connection/schema";
import { isStdioParameters } from "../tools/connection/schema";
import type { PublicConnectionEntity } from "../tools/connection/public-connection";
import { generatePrefixedId } from "@decocms/shared/utils/generate-id";
import {
  getWellKnownDecopilotConnection,
  editorConnectionOrigin,
  getWellKnownEditorConnection,
  isReservedConnectionId,
  parseEditorConnectionId,
  isDecopilot,
  redactSecretConfiguration,
} from "@decocms/shared/sdk";
import { getConnectionSlug } from "@decocms/shared/utils/connection-slug";
import { urlSlugBase } from "@decocms/shared/url-slug";
import { CONNECTION_DECRYPT_DISABLE_THRESHOLD } from "../core/constants";
import {
  isDecryptDisabled,
  markDecryptDisabled,
  recordDecryptFailure,
  recordDecryptSuccess,
} from "./decrypt-failure-tracker";
import { escapeLikePattern } from "./threads";
import type { ConnectionStoragePort } from "./ports";
import {
  changeUrlSlug,
  isUrlSlugConflict,
  resolveUrlSlug,
  withAllocatedUrlSlug,
} from "./url-slug";
import type { Database } from "./types";

/** JSON fields that need serialization/deserialization. oauth_config is handled
 * separately below since it's encrypted (it may carry a client secret). */
const JSON_FIELDS = [
  "connection_headers",
  "configuration_scopes",
  "configuration_secret_fields",
  "metadata",
  "bindings",
] as const;

type ConnectionListOptions = {
  includeVirtual?: boolean;
  slug?: string;
  where?: WhereExpression;
  orderBy?: OrderByExpression[];
  limit?: number;
  offset?: number;
};

/** Raw database row type */
type RawConnectionRow = {
  id: string;
  organization_id: string;
  created_by: string;
  updated_by: string | null;
  title: string;
  description: string | null;
  icon: string | null;
  app_name: string | null;
  app_id: string | null;
  slug: string | null;
  url_slug: string | null;
  connection_type: "HTTP" | "SSE" | "Websocket" | "STDIO" | "VIRTUAL";
  connection_url: string | null;
  connection_token: string | null;
  connection_headers: string | null; // JSON, envVars encrypted for STDIO
  oauth_config: string | OAuthConfig | null;
  configuration_state: string | null; // Encrypted
  configuration_scopes: string | string[] | null;
  configuration_secret_fields: string | string[] | null;
  configuration_secret_delivery: "fetch" | null;
  metadata: string | Record<string, unknown> | null;
  repository_id: string | null;
  bindings: string | string[] | null;
  status: "active" | "inactive" | "error";
  created_at: Date | string;
  updated_at: Date | string;
};
/** A row read without `connection_token`: only whether one is stored. */
type PublicConnectionRow = Omit<RawConnectionRow, "connection_token"> & {
  has_connection_token: boolean;
};

/** Every column `deserializeConnection` reads except `connection_token`. */
const PUBLIC_COLUMNS = [
  "id",
  "organization_id",
  "created_by",
  "updated_by",
  "title",
  "description",
  "icon",
  "app_name",
  "app_id",
  "slug",
  "url_slug",
  "connection_type",
  "connection_url",
  "connection_headers",
  "oauth_config",
  "configuration_state",
  "configuration_scopes",
  "configuration_secret_fields",
  "configuration_secret_delivery",
  "metadata",
  "repository_id",
  "bindings",
  "status",
  "created_at",
  "updated_at",
] as const;

const hasConnectionToken = sql<boolean>`connection_token is not null`.as(
  "has_connection_token",
);

/** Top-level columns on the connections table that are safe for user-controlled WHERE filtering */
const TOP_LEVEL_COLUMNS = new Set([
  "id",
  "organization_id",
  "created_by",
  "updated_by",
  "title",
  "description",
  "icon",
  "app_name",
  "app_id",
  "slug",
  "url_slug",
  "connection_type",
  "connection_url",
  // connection_token is intentionally excluded — sensitive
  "status",
  "created_at",
  "updated_at",
]);

/** JSON columns that support nested access via ->>. Excludes sensitive columns. */
const JSON_COLUMNS = new Set([
  "metadata",
  // connection_headers excluded — may contain auth headers
  // oauth_config excluded — contains client secrets and tokens
  "configuration_scopes",
  "bindings",
]);

/**
 * Build a SQL reference for a field path.
 * Single-segment paths that match a column become `"column"`.
 * Multi-segment paths where the first segment is a JSON column become `"column"->>'key'`.
 * Returns null for unsupported paths.
 */
function fieldRef(fieldPath: string[]): RawBuilder<unknown> | null {
  if (fieldPath.length === 0) return null;

  const column = fieldPath[0]!;

  if (fieldPath.length === 1 && TOP_LEVEL_COLUMNS.has(column)) {
    return sql.ref(column);
  }

  if (fieldPath.length === 2 && JSON_COLUMNS.has(column)) {
    const key = fieldPath[1]!;
    return sql`${sql.ref(column)}->>${sql.lit(key)}`;
  }

  // Deeper nesting: use #>> for Postgres JSON path
  if (fieldPath.length > 2 && JSON_COLUMNS.has(column)) {
    const path = `{${fieldPath.slice(1).join(",")}}`;
    return sql`${sql.ref(column)}#>>${sql.lit(path)}`;
  }

  // Unknown column — skip (will be ignored)
  return null;
}

/**
 * Translate a WhereExpression tree into a Kysely SQL expression.
 */
function applyWhereToSql(where: WhereExpression): RawBuilder<SqlBool> {
  if ("conditions" in where) {
    const { operator, conditions } = where;
    if (conditions.length === 0) return sql<SqlBool>`true`;

    const parts = conditions.map((c) => applyWhereToSql(c));

    switch (operator) {
      case "and":
        return sql<SqlBool>`(${sql.join(parts, sql` AND `)})`;
      case "or":
        return sql<SqlBool>`(${sql.join(parts, sql` OR `)})`;
      case "not":
        return sql<SqlBool>`NOT (${sql.join(parts, sql` AND `)})`;
      default:
        return sql<SqlBool>`true`;
    }
  }

  const { field, operator, value } = where;
  const ref = fieldRef(field);
  if (!ref) return sql<SqlBool>`true`; // Unknown field — no-op

  switch (operator) {
    case "eq":
      return value === null
        ? sql<SqlBool>`${ref} IS NULL`
        : sql<SqlBool>`${ref} = ${sql.val(value)}`;
    case "gt":
      return sql<SqlBool>`${ref} > ${sql.val(value)}`;
    case "gte":
      return sql<SqlBool>`${ref} >= ${sql.val(value)}`;
    case "lt":
      return sql<SqlBool>`${ref} < ${sql.val(value)}`;
    case "lte":
      return sql<SqlBool>`${ref} <= ${sql.val(value)}`;
    case "in":
      if (!Array.isArray(value) || value.length === 0)
        return sql<SqlBool>`false`;
      return sql<SqlBool>`${ref} IN (${sql.join(value.map((v) => sql.val(v)))})`;
    case "like":
      return sql<SqlBool>`${ref} ILIKE ${sql.val(value)}`;
    case "contains": {
      // Escape LIKE metacharacters so they match literally
      const escaped = String(value).replace(/[%_\\]/g, "\\$&");
      return sql<SqlBool>`${ref} ILIKE ${sql.val(`%${escaped}%`)}`;
    }
    default:
      return sql<SqlBool>`true`;
  }
}

export class ConnectionStorage implements ConnectionStoragePort {
  constructor(
    private db: Kysely<Database>,
    private vault: CredentialVault,
    /** The MCP App URL allowlist; its first origin is the deco Editor's. */
    private editorOrigins: () => readonly string[] = () => [],
  ) {}

  /**
   * The well-known deco Editor connection for `id` (`editor_<orgId>`): built
   * in memory, only when one of that org's projects has "Editor v8" on
   * (`metadata.editorV8`) and the allowlist names
   * an editor origin. Null otherwise — the same answer as any unknown id.
   */
  private async findEditorConnection(
    id: string,
    organizationId: string | undefined,
  ): Promise<ConnectionEntity | null> {
    const idOrgId = parseEditorConnectionId(id);
    if (!idOrgId) return null;
    if (organizationId && organizationId !== idOrgId) return null;
    const origin = editorConnectionOrigin(this.editorOrigins());
    if (!origin) return null;
    // The connection is the org's, "Editor v8" is a project's: it exists while
    // at least one of the org's projects has it on (each project's own
    // setting gates what that project shows).
    const row = await this.db
      .selectFrom("connections")
      .select("id")
      .where("organization_id", "=", idOrgId)
      .where("connection_type", "=", "VIRTUAL")
      .where(
        sql<SqlBool>`(metadata::jsonb ->> ${EDITOR_V8_METADATA_KEY}) = 'true'`,
      )
      .limit(1)
      .executeTakeFirst();
    if (!row) return null;
    return getWellKnownEditorConnection(idOrgId, origin);
  }

  async create(data: Partial<ConnectionEntity>): Promise<ConnectionEntity> {
    const id = data.id ?? generatePrefixedId("conn");
    if (isReservedConnectionId(id, data.organization_id))
      throw new Error(RESERVED_ID_ERROR);
    const now = new Date().toISOString();

    // Skip findById() here — it decrypts secrets we don't need just for the org check.
    const existing = await this.db
      .selectFrom("connections")
      .select("organization_id")
      .where("id", "=", id)
      .executeTakeFirst();

    if (existing) {
      // Only allow update if same organization - prevent cross-org hijacking
      if (existing.organization_id !== data.organization_id) {
        throw new Error("Connection ID already exists");
      }
      return this.update(id, data);
    }

    // A concurrent create() for the same id surfaces as createNew()'s error.
    return this.insertNew(id, data, now);
  }

  async createNew(data: Partial<ConnectionEntity>): Promise<ConnectionEntity> {
    const id = data.id ?? generatePrefixedId("conn");
    if (isReservedConnectionId(id, data.organization_id))
      throw new Error(RESERVED_ID_ERROR);
    return this.insertNew(id, data, new Date().toISOString());
  }

  private async insertNew(
    id: string,
    data: Partial<ConnectionEntity>,
    now: string,
  ): Promise<ConnectionEntity> {
    // Ids Studio mints in memory (editor_, decopilot_, dev_, another org's
    // *_self) are never stored: a row with one could pose as a built-in.
    if (isReservedConnectionId(id, data.organization_id))
      throw new Error(RESERVED_ID_ERROR);
    const { url_slug: _urlSlug, ...rest } = data;
    const slug = getConnectionSlug(data);
    const row = await withAllocatedUrlSlug(
      this.db,
      data.organization_id ?? "",
      urlSlugBase(data.title, urlSlugBase(slug, "app")),
      async (urlSlug) => {
        const serialized = await this.serializeConnection(
          {
            ...rest,
            id,
            slug,
            url_slug: urlSlug,
            status: "active",
            created_at: now,
            updated_at: now,
          },
          data.connection_type,
          { organizationId: data.organization_id ?? "" },
        );
        try {
          // returningAll() avoids a second round trip to re-fetch the inserted row.
          return (await this.db
            .insertInto("connections")
            .values(serialized as Insertable<Database["connections"]>)
            .returningAll()
            .executeTakeFirst()) as RawConnectionRow | undefined;
        } catch (error) {
          if (
            error instanceof Error &&
            !isUrlSlugConflict(error) &&
            (error.message.includes("duplicate key") ||
              error.message.includes("unique constraint"))
          ) {
            throw new Error("Connection ID already exists");
          }
          throw error;
        }
      },
    );

    if (!row) {
      throw new Error(`Failed to create connection with id: ${id}`);
    }

    return this.deserializeConnection(row);
  }

  async findById(
    id: string,
    organizationId?: string,
  ): Promise<ConnectionEntity | null> {
    // Handle Decopilot ID - return Decopilot connection entity
    const decopilotOrgId = isDecopilot(id);
    if (decopilotOrgId) {
      const resolvedOrgId = organizationId ?? decopilotOrgId;
      return getWellKnownDecopilotConnection(resolvedOrgId);
    }
    if (parseEditorConnectionId(id)) {
      return this.findEditorConnection(id, organizationId);
    }

    let query = this.db
      .selectFrom("connections")
      .selectAll()
      .where("id", "=", id);

    if (organizationId) {
      query = query.where("organization_id", "=", organizationId);
    }

    const row = await query.executeTakeFirst();
    return row ? this.deserializeConnection(row as RawConnectionRow) : null;
  }

  /** `findById` for responses: never reads or decrypts `connection_token`. */
  async findPublicById(
    id: string,
    organizationId?: string,
  ): Promise<PublicConnectionEntity | null> {
    const decopilotOrgId = isDecopilot(id);
    if (decopilotOrgId) {
      const { connection_token, ...rest } = getWellKnownDecopilotConnection(
        organizationId ?? decopilotOrgId,
      );
      return { ...rest, has_connection_token: !!connection_token };
    }
    if (parseEditorConnectionId(id)) {
      const editor = await this.findEditorConnection(id, organizationId);
      if (!editor) return null;
      const { connection_token: _token, ...rest } = editor;
      return { ...rest, has_connection_token: false };
    }

    let query = this.db
      .selectFrom("connections")
      .select(PUBLIC_COLUMNS)
      .select(hasConnectionToken)
      .where("id", "=", id);

    if (organizationId) {
      query = query.where("organization_id", "=", organizationId);
    }

    const row = await query.executeTakeFirst();
    return row
      ? this.deserializePublicConnection(row as PublicConnectionRow)
      : null;
  }

  async list(
    organizationId: string,
    options?: ConnectionListOptions,
  ): Promise<{ items: ConnectionEntity[]; totalCount: number }> {
    const { query, countQuery } = this.listQuery(organizationId, options);
    const [countResult, rows] = await Promise.all([
      countQuery.executeTakeFirst(),
      query.selectAll().execute(),
    ]);
    const items = await Promise.all(
      rows.map((row) => this.deserializeConnection(row as RawConnectionRow)),
    );
    return { items, totalCount: countResult?.count ?? 0 };
  }

  /** `list` for responses: never reads or decrypts `connection_token`. */
  async listPublic(
    organizationId: string,
    options?: ConnectionListOptions,
  ): Promise<{ items: PublicConnectionEntity[]; totalCount: number }> {
    const { query, countQuery } = this.listQuery(organizationId, options);
    const [countResult, rows] = await Promise.all([
      countQuery.executeTakeFirst(),
      query.select(PUBLIC_COLUMNS).select(hasConnectionToken).execute(),
    ]);
    const items = await Promise.all(
      rows.map((row) =>
        this.deserializePublicConnection(row as PublicConnectionRow),
      ),
    );
    return { items, totalCount: countResult?.count ?? 0 };
  }

  private listQuery(organizationId: string, options?: ConnectionListOptions) {
    let query = this.db
      .selectFrom("connections")
      .where("organization_id", "=", organizationId);

    // By default, exclude VIRTUAL connections unless explicitly requested
    if (!options?.includeVirtual) {
      query = query.where("connection_type", "!=", "VIRTUAL");
    }

    if (options?.slug) {
      query = query.where("slug", "=", options.slug);
    }

    // Apply where expression to SQL
    if (options?.where) {
      query = query.where(applyWhereToSql(options.where));
    }

    // Count before pagination — built off the pre-orderBy/limit `query`, so it's independent of both.
    const countQuery = this.db
      .selectFrom(query.select("id").as("filtered"))
      .select(sql<number>`count(*)::int`.as("count"));

    // Apply orderBy
    if (options?.orderBy && options.orderBy.length > 0) {
      for (const order of options.orderBy) {
        const ref = fieldRef(order.field);
        if (!ref) continue;
        const dir = order.direction === "desc" ? sql`desc` : sql`asc`;
        const nulls =
          order.nulls === "first" ? sql`nulls first` : sql`nulls last`;
        query = query.orderBy(sql`${ref} ${dir} ${nulls}`);
      }
    }

    // Apply pagination. `!== undefined`, not truthiness — an explicit `limit: 0` must return zero rows, not "no limit".
    if (options?.limit !== undefined) {
      query = query.limit(options.limit);
    }
    if (options?.offset) {
      query = query.offset(options.offset);
    }

    return { query, countQuery };
  }

  /**
   * Title search for the command palette.
   *
   * Deliberately NOT `list()`: that one runs every row through
   * `deserializeConnection`, which decrypts the connection token, the
   * configuration state, the OAuth config and every STDIO env var. A palette
   * fires this on each keystroke and renders nothing but a name and an icon,
   * so pulling live credentials into memory to answer it is both waste and
   * needless exposure. Selects the display columns only — no vault call.
   *
   * VIRTUAL connections are excluded because they are projects/agents, which
   * the palette already lists from its own client-side scope.
   */
  async searchByTitle(
    organizationId: string,
    search: string,
    limit: number,
  ): Promise<Array<Pick<ConnectionEntity, "id" | "title" | "icon" | "slug">>> {
    let query = this.db
      .selectFrom("connections")
      .select(["id", "title", "icon", "slug"])
      .where("organization_id", "=", organizationId)
      .where("connection_type", "!=", "VIRTUAL");

    if (search) {
      query = query.where("title", "ilike", `%${escapeLikePattern(search)}%`);
    }

    const rows = await query
      .orderBy("updated_at", "desc")
      .limit(limit)
      .execute();

    return rows.map((row) => ({
      id: row.id,
      title: row.title ?? "",
      icon: row.icon ?? null,
      slug: row.slug ?? null,
    }));
  }

  resolveUrlSlug(
    organizationId: string,
    slug: string,
    kind: "project" | "connection",
  ) {
    return resolveUrlSlug(this.db, organizationId, slug, kind);
  }

  async update(
    id: string,
    data: Partial<ConnectionEntity>,
  ): Promise<ConnectionEntity> {
    if (parseEditorConnectionId(id)) throw new Error(BUILT_IN_EDITOR_ERROR);
    // Storage is the real trust boundary: never let identity/ownership columns reach the SET clause.
    const {
      id: _id,
      organization_id: _organizationId,
      created_by: _createdBy,
      created_at: _createdAt,
      url_slug: urlSlug,
      ...safeData
    } = data;
    data = safeData;

    // Never through the SET clause: a slug change also records the old slug.
    if (urlSlug) {
      await changeUrlSlug(this.db, id, urlSlug);
    }

    if (Object.keys(data).length === 0) {
      const connection = await this.findById(id);
      if (!connection) throw new Error("Connection not found");
      return connection;
    }

    // The slug column is a denormalization of app_name/connection_url/title, and
    // the UI links to a connection by the slug it derives from those same fields
    // (getConnectionSlug). Any drift makes the connection unreachable — its detail
    // page 404s while the list still shows it. So recompute from the merged row on
    // every update, using presence (not `??`) so an explicit null clears the field
    // it was derived from instead of silently keeping the old slug.
    const slugData: Record<string, unknown> = { ...data };
    // Skip findById() here — it decrypts secrets we don't need just for a slug merge.
    const existing = await this.db
      .selectFrom("connections")
      .select([
        "app_name",
        "connection_url",
        "title",
        "connection_type",
        "organization_id",
        "metadata",
        "repository_id",
      ])
      .where("id", "=", id)
      .executeTakeFirst();
    if (existing) {
      const merged = <K extends "app_name" | "connection_url" | "title">(
        key: K,
      ) => (data[key] === undefined ? existing[key] : data[key]);
      slugData.slug = getConnectionSlug({
        app_name: merged("app_name"),
        connection_url: merged("connection_url"),
        title: merged("title"),
        id,
      });
    }

    const serialized = await this.serializeConnection(
      {
        ...slugData,
        updated_at: new Date().toISOString(),
      },
      data.connection_type ?? existing?.connection_type,
      {
        organizationId: existing?.organization_id ?? "",
        stored: existing && {
          metadata: existing.metadata,
          repositoryId: existing.repository_id,
        },
      },
    );

    const row = await this.db
      .updateTable("connections")
      .set(serialized)
      .where("id", "=", id)
      .returningAll()
      .executeTakeFirst();
    if (!row) {
      throw new Error("Connection not found after update");
    }

    return this.deserializeConnection(row as RawConnectionRow);
  }

  /**
   * Is any thread pinned to this connection as its repo?
   *
   * `threads.metadata.repository.connectionId` is a pointer with no FK behind
   * it, so deleting the connection strands every thread that holds it — the
   * sandbox can never boot again. Callers that tear a repo connection down
   * must check this first.
   */
  async isReferencedByThread(id: string): Promise<boolean> {
    const row = await this.db
      .selectFrom("threads")
      .select("id")
      // Compatibility: the database retains the indexed legacy repository key.
      .where(sql<boolean>`metadata -> 'githubRepo' ->> 'connectionId' = ${id}`)
      .limit(1)
      .executeTakeFirst();
    return row !== undefined;
  }

  async delete(id: string): Promise<void> {
    await this.db.deleteFrom("connections").where("id", "=", id).execute();
  }

  /**
   * Serialize entity data to database format
   */
  private async serializeConnection(
    data: Partial<ConnectionEntity>,
    connectionType: ConnectionEntity["connection_type"] | undefined,
    project: {
      organizationId: string;
      stored?: { metadata: unknown; repositoryId: string | null };
    },
  ): Promise<Updateable<Database["connections"]>> {
    const result: Record<string, unknown> = {};
    const link =
      connectionType === "VIRTUAL" && data.metadata !== undefined
        ? await resolveRepositoryLink(
            this.db,
            project.organizationId,
            data.metadata,
            project.stored,
          )
        : null;
    const storedMetadata = link
      ? writeRepositoryMetadata(link.metadata)
      : data.metadata;

    for (const [key, value] of Object.entries(data)) {
      if (value === undefined) continue;
      // tools column was dropped — skip to avoid inserting into non-existent column
      if (key === "tools") continue;

      if (key === "connection_token" && value) {
        result[key] = await this.vault.encrypt(value as string);
      } else if (key === "configuration_state" && value) {
        // Encrypt configuration state
        const stateJson = JSON.stringify(value);
        result[key] = await this.vault.encrypt(stateJson);
      } else if (key === "oauth_config" && value) {
        // May carry an OAuth client secret — encrypt like connection_token.
        result[key] = await this.vault.encrypt(JSON.stringify(value));
      } else if (key === "connection_headers" && value) {
        // For STDIO, encrypt envVars before storing
        const params = value as ConnectionParameters;
        if (isStdioParameters(params) && params.envVars) {
          const encryptedEnvVars: Record<string, string> = {};
          for (const [envKey, envValue] of Object.entries(params.envVars)) {
            encryptedEnvVars[envKey] = await this.vault.encrypt(envValue);
          }
          result[key] = JSON.stringify({
            ...params,
            envVars: encryptedEnvVars,
          });
        } else {
          result[key] = JSON.stringify(params);
        }
      } else if (JSON_FIELDS.includes(key as (typeof JSON_FIELDS)[number])) {
        result[key] = value
          ? JSON.stringify(key === "metadata" ? storedMetadata : value)
          : null;
      } else {
        result[key] = value;
      }
    }

    if (link) result.repository_id = link.repositoryId;
    return result as Updateable<Database["connections"]>;
  }

  /**
   * Handle one or more credential-decryption failures for a connection.
   *
   * Logs each failure until CONNECTION_DECRYPT_DISABLE_THRESHOLD consecutive
   * failures are reached, then durably disables the connection (status="error")
   * and suppresses further logs. Already-disabled connections (this replica or a
   * non-active DB status from a prior disable) are suppressed immediately.
   */
  private async handleDecryptFailures(
    row: Omit<RawConnectionRow, "connection_token">,
    failures: Array<{ label: string; error: unknown }>,
  ): Promise<void> {
    const context = `connection ${row.id} (org: ${row.organization_id}, type: ${row.connection_type}, title: ${row.title})`;

    // Already disabled in this replica — stay quiet.
    if (isDecryptDisabled(row.id)) return;

    // Disabled in a prior run (or paused by a user): sync local state and suppress.
    if (row.status !== "active") {
      markDecryptDisabled(row.id);
      return;
    }

    const { thresholdCrossed } = recordDecryptFailure(row.id);

    if (!thresholdCrossed) {
      for (const { label, error } of failures) {
        console.error(`Failed to decrypt ${label} for ${context}:`, error);
      }
      return;
    }

    // Threshold reached — disable durably, then mark suppressed only on success
    // so a failed write is retried on the next read instead of silently dropped.
    try {
      await this.db
        .updateTable("connections")
        .set({ status: "error" })
        .where("id", "=", row.id)
        .execute();
      markDecryptDisabled(row.id);
      console.error(
        `Disabled ${context} after ${CONNECTION_DECRYPT_DISABLE_THRESHOLD} consecutive decryption failures.`,
        failures[0]?.error,
      );
    } catch (err) {
      console.error(
        `Failed to disable ${context} after decryption failures:`,
        err,
      );
    }
  }

  private async deserializePublicConnection(
    row: PublicConnectionRow,
  ): Promise<PublicConnectionEntity> {
    const { connection_token: _skipped, ...rest } =
      await this.deserializeConnection(row);
    return {
      ...rest,
      configuration_state: redactSecretConfiguration(
        rest.configuration_state,
        rest.configuration_secret_fields,
      ),
      has_connection_token: row.has_connection_token,
    };
  }

  /**
   * Deserialize database row to entity
   */
  private async deserializeConnection(
    row: RawConnectionRow | PublicConnectionRow,
  ): Promise<ConnectionEntity> {
    const decryptErrors: Array<{ label: string; error: unknown }> = [];
    const readsToken = "connection_token" in row;

    let decryptedToken: string | null = null;
    if (readsToken && row.connection_token) {
      try {
        decryptedToken = await this.vault.decrypt(row.connection_token);
      } catch (error) {
        decryptErrors.push({ label: "connection token", error });
      }
    }

    // Decrypt configuration state
    let decryptedConfigState: Record<string, unknown> | null = null;
    if (row.configuration_state) {
      try {
        const decryptedJson = await this.vault.decrypt(row.configuration_state);
        decryptedConfigState = JSON.parse(decryptedJson);
      } catch (error) {
        decryptErrors.push({ label: "configuration state", error });
      }
    }

    // Falls back to plain JSON for connections written before encryption.
    let decryptedOAuthConfig: OAuthConfig | null = null;
    if (typeof row.oauth_config === "string") {
      try {
        decryptedOAuthConfig = JSON.parse(
          await this.vault.decrypt(row.oauth_config),
        );
      } catch {
        try {
          decryptedOAuthConfig = JSON.parse(row.oauth_config);
        } catch (error) {
          decryptErrors.push({ label: "oauth config", error });
        }
      }
    } else {
      decryptedOAuthConfig = row.oauth_config;
    }

    // Parse and decrypt connection_headers
    let connectionParameters: ConnectionParameters | null = null;
    let hasEnvVars = false;
    if (row.connection_headers) {
      try {
        const parsed = JSON.parse(row.connection_headers);
        // For STDIO, decrypt envVars
        if (isStdioParameters(parsed) && parsed.envVars) {
          hasEnvVars = true;
          const decryptedEnvVars: Record<string, string> = {};
          for (const [envKey, envValue] of Object.entries(parsed.envVars)) {
            try {
              decryptedEnvVars[envKey] = await this.vault.decrypt(
                envValue as string,
              );
            } catch (error) {
              // Don't hand the spawned process raw ciphertext as its env var value.
              decryptedEnvVars[envKey] = "";
              decryptErrors.push({ label: `env var "${envKey}"`, error });
            }
          }
          connectionParameters = {
            ...parsed,
            envVars: decryptedEnvVars,
          } as StdioConnectionParameters;
        } else {
          connectionParameters = parsed;
        }
      } catch (error) {
        console.error(
          `Failed to parse connection_headers for connection ${row.id} (org: ${row.organization_id}, type: ${row.connection_type}, title: ${row.title}):`,
          error,
        );
      }
    }

    if (decryptErrors.length > 0) {
      await this.handleDecryptFailures(row, decryptErrors);
    } else if (!readsToken) {
      // A read that skipped the token can't vouch for it; recording success
      // here would reset the failure count the token's own reads build up.
    } else if (
      row.connection_token ||
      row.configuration_state ||
      row.oauth_config ||
      hasEnvVars
    ) {
      recordDecryptSuccess(row.id);
    }

    const parseJson = <T>(value: string | T | null): T | null => {
      if (value === null) return null;
      if (typeof value === "string") {
        try {
          return JSON.parse(value) as T;
        } catch {
          return null;
        }
      }
      return value as T;
    };

    return {
      id: row.id,
      organization_id: row.organization_id,
      created_by: row.created_by,
      updated_by: row.updated_by ?? undefined,
      title: row.title,
      description: row.description,
      icon: row.icon,
      app_name: row.app_name,
      app_id: row.app_id,
      slug: row.slug,
      url_slug: row.url_slug,
      connection_type: row.connection_type,
      connection_url: row.connection_url,
      connection_token: decryptedToken,
      connection_headers: connectionParameters,
      oauth_config: decryptedOAuthConfig,
      configuration_state: decryptedConfigState,
      configuration_scopes: parseJson<string[]>(row.configuration_scopes),
      configuration_secret_fields: parseJson<string[]>(
        row.configuration_secret_fields,
      ),
      configuration_secret_delivery: row.configuration_secret_delivery,
      metadata:
        row.connection_type === "VIRTUAL"
          ? readProjectRepositoryMetadata(
              parseJson<Record<string, unknown>>(row.metadata),
              row.repository_id,
            )
          : parseJson<Record<string, unknown>>(row.metadata),
      tools: null,
      bindings: parseJson<string[]>(row.bindings),
      status: row.status,
      created_at: row.created_at as string,
      updated_at: row.updated_at as string,
    };
  }
}

const RESERVED_ID_ERROR =
  "This connection id is reserved for a built-in connection";

const BUILT_IN_EDITOR_ERROR =
  "The deco Editor connection is built in and cannot be changed";
