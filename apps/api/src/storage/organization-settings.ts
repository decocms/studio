import { sql, type Kysely } from "kysely";
import type {
  IngestionConsent,
  PlanObjective,
} from "@decocms/shared/organization/schema";
import type { Database, OrganizationSettings } from "./types";
import type { OrganizationSettingsStoragePort } from "./ports";

/**
 * jsonb columns come back as an already-parsed object from some drivers and
 * as a raw JSON string from others — normalize both to the parsed shape.
 */
function parseJsonColumn<T>(value: unknown): T | null {
  if (!value) return null;
  return (typeof value === "string" ? JSON.parse(value) : value) as T;
}

/** Stringify a JSON column's write value, or null when it's absent/empty. */
function toJsonColumn(value: unknown): string | null {
  return value ? JSON.stringify(value) : null;
}

/** Map a raw `organization_settings` row (from a select or a RETURNING clause) to the parsed shape. */
function mapRecord(record: {
  organizationId: string;
  voice_provider: string | null;
  voice_model: string | null;
  sidebar_items: unknown;
  coding_agent_mcp_excluded: unknown;
  simple_mode: unknown;
  default_home_agents: unknown;
  flags: unknown;
  submodule_credentials: unknown;
  plan_objective: unknown;
  ingestion_consent: unknown;
  createdAt: OrganizationSettings["createdAt"];
  updatedAt: OrganizationSettings["updatedAt"];
}): OrganizationSettings {
  return {
    organizationId: record.organizationId,
    voice_provider: record.voice_provider,
    voice_model: record.voice_model,
    sidebar_items: parseJsonColumn<OrganizationSettings["sidebar_items"]>(
      record.sidebar_items,
    ),
    coding_agent_mcp_excluded: parseJsonColumn<
      OrganizationSettings["coding_agent_mcp_excluded"]
    >(record.coding_agent_mcp_excluded),
    simple_mode: parseJsonColumn<OrganizationSettings["simple_mode"]>(
      record.simple_mode,
    ),
    default_home_agents: parseJsonColumn<
      OrganizationSettings["default_home_agents"]
    >(record.default_home_agents),
    flags: parseJsonColumn<OrganizationSettings["flags"]>(record.flags),
    submodule_credentials: parseJsonColumn<
      OrganizationSettings["submodule_credentials"]
    >(record.submodule_credentials),
    plan_objective: parseJsonColumn<OrganizationSettings["plan_objective"]>(
      record.plan_objective,
    ),
    ingestion_consent: parseJsonColumn<
      OrganizationSettings["ingestion_consent"]
    >(record.ingestion_consent),
    createdAt: record.createdAt,
    updatedAt: record.updatedAt,
  };
}

export class OrganizationSettingsStorage
  implements OrganizationSettingsStoragePort
{
  constructor(private readonly db: Kysely<Database>) {}

  async get(organizationId: string): Promise<OrganizationSettings | null> {
    const record = await this.db
      .selectFrom("organization_settings")
      .selectAll()
      .where("organizationId", "=", organizationId)
      .executeTakeFirst();

    return record ? mapRecord(record) : null;
  }

  async upsert(
    organizationId: string,
    data?: Partial<
      Pick<
        OrganizationSettings,
        | "sidebar_items"
        | "coding_agent_mcp_excluded"
        | "simple_mode"
        | "default_home_agents"
        | "flags"
        | "submodule_credentials"
      >
    >,
  ): Promise<OrganizationSettings> {
    const now = new Date().toISOString();
    const json = {
      sidebar_items: toJsonColumn(data?.sidebar_items),
      coding_agent_mcp_excluded: toJsonColumn(data?.coding_agent_mcp_excluded),
      simple_mode: toJsonColumn(data?.simple_mode),
      default_home_agents: toJsonColumn(data?.default_home_agents),
      flags: toJsonColumn(data?.flags),
      submodule_credentials: toJsonColumn(data?.submodule_credentials),
    };
    // RETURNING the write itself, instead of a follow-up SELECT, so a concurrent upsert can't make this call return someone else's write.
    const record = await this.db
      .insertInto("organization_settings")
      .values({
        organizationId,
        ...json,
        createdAt: now,
        updatedAt: now,
      })
      .onConflict((oc) =>
        oc.column("organizationId").doUpdateSet({
          sidebar_items: json.sidebar_items ?? undefined,
          coding_agent_mcp_excluded:
            json.coding_agent_mcp_excluded ?? undefined,
          simple_mode: json.simple_mode ?? undefined,
          default_home_agents: json.default_home_agents ?? undefined,
          // Flags shallow-merge atomically: keys in the update win, omitted
          // keys keep their stored value (explicit `false` persists — merge,
          // not spread-and-replace). Absent field skips the column.
          flags: json.flags
            ? sql<string>`coalesce("organization_settings"."flags", '{}'::jsonb) || ${json.flags}::jsonb`
            : undefined,
          submodule_credentials: json.submodule_credentials ?? undefined,
          updatedAt: now,
        }),
      )
      .returningAll()
      .executeTakeFirstOrThrow();

    return mapRecord(record);
  }

  /**
   * Write the store goal, or clear it with null. Its own method because
   * `upsert` skips nulls, and clearing the goal is a real edit.
   */
  async setPlanObjective(
    organizationId: string,
    objective: PlanObjective | null,
  ): Promise<OrganizationSettings> {
    const now = new Date().toISOString();
    const value = objective ? JSON.stringify(objective) : null;
    const record = await this.db
      .insertInto("organization_settings")
      .values({
        organizationId,
        plan_objective: value,
        createdAt: now,
        updatedAt: now,
      })
      .onConflict((oc) =>
        oc.column("organizationId").doUpdateSet({
          plan_objective: value,
          updatedAt: now,
        }),
      )
      .returningAll()
      .executeTakeFirstOrThrow();
    return mapRecord(record);
  }

  async setIngestionConsent(
    organizationId: string,
    consent: IngestionConsent,
  ): Promise<OrganizationSettings> {
    const now = new Date().toISOString();
    const value = JSON.stringify(consent);
    const record = await this.db
      .insertInto("organization_settings")
      .values({
        organizationId,
        ingestion_consent: value,
        createdAt: now,
        updatedAt: now,
      })
      .onConflict((oc) =>
        oc.column("organizationId").doUpdateSet({
          ingestion_consent: value,
          updatedAt: now,
        }),
      )
      .returningAll()
      .executeTakeFirstOrThrow();
    return mapRecord(record);
  }
}
