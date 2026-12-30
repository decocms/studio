/**
 * Where the built-in Dex answers: its catch-all trigger's effective map, as
 * AUTOMATION_DEX_CHANNELS_GET shows it and AUTOMATION_DEX_CHANNELS_SET
 * changes it. The default is `DEX_DEFAULT_EVENTS`, in code; an org stores
 * only its `overrides` in the trigger's params, per source and event and
 * per connection (`catchAllOffered`, `channel-message.ts`).
 */
import {
  CHANNEL_TRIGGER,
  DEX_DEFAULT_EVENTS,
  DexCatchAllParamsSchema,
  type DexOverrides,
  DexOverridesSchema,
  dexEventOn,
} from "@decocms/shared/automations/channel-trigger";
import type { Kysely } from "kysely";
import { CHANNEL_WORKER_SOURCES } from "@/settings/types";
import {
  type ChannelConnection,
  isNativeSource,
  NATIVE_SOURCES,
} from "@/storage/channels";
import type { Database } from "@/storage/types";
import { sourceEvents } from "@/tools/channels/trigger-events";
import { DEX_SYSTEM_KEY } from "./builtin";

/** Every channel source, as `CHANNEL_SOURCES` lists them. */
const SOURCES: readonly string[] = [
  ...CHANNEL_WORKER_SOURCES,
  ...NATIVE_SOURCES,
];

/** The events of `source` the catch-all can take: its conversational ones. */
export function dexSourceEvents(source: string): string[] {
  return sourceEvents(source)
    .filter((e) => e.conversational)
    .map((e) => e.type);
}

/** One change: on, off, or `null` to clear the entry back to the default. */
export type DexChannelChange =
  | { source: string; event_type: string; on: boolean | null }
  | { connection_id: string; on: boolean | null };

/** The overrides with `changes` applied in order; an emptied map is
 *  dropped, so clearing every entry leaves `{}`. */
export function applyDexChanges(
  overrides: DexOverrides,
  changes: readonly DexChannelChange[],
): DexOverrides {
  const sources: Record<string, Record<string, boolean>> = {};
  for (const [source, events] of Object.entries(overrides.sources ?? {})) {
    sources[source] = { ...events };
  }
  const connections: Record<string, boolean> = {
    ...(overrides.connections ?? {}),
  };
  for (const change of changes) {
    if ("connection_id" in change) {
      if (change.on === null) delete connections[change.connection_id];
      else connections[change.connection_id] = change.on;
      continue;
    }
    const events = Object.hasOwn(sources, change.source)
      ? sources[change.source]!
      : {};
    if (change.on === null) delete events[change.event_type];
    else events[change.event_type] = change.on;
    if (Object.keys(events).length > 0) sources[change.source] = events;
    else delete sources[change.source];
  }
  return {
    ...(Object.keys(sources).length > 0 ? { sources } : {}),
    ...(Object.keys(connections).length > 0 ? { connections } : {}),
  };
}

/** Why `change` can't be stored, or null. A source must be a channel
 *  source and the event one of its conversational ones; a connection set
 *  on or off must be the org's (`connections`). Clearing is always fine. */
export function dexChangeRefusal(
  change: DexChannelChange,
  connections: readonly Pick<ChannelConnection, "id">[],
): string | null {
  if ("connection_id" in change) {
    if (change.on === null) return null;
    return connections.some((c) => c.id === change.connection_id)
      ? null
      : `Connection ${change.connection_id} is not a channel connection of this organization (CHANNELS_CONNECTION_LIST).`;
  }
  if (!SOURCES.includes(change.source)) {
    return `Unknown channel source "${change.source}": one of ${SOURCES.join(", ")}.`;
  }
  const events = dexSourceEvents(change.source);
  return events.includes(change.event_type)
    ? null
    : `Dex answers ${change.source} on ${events.join(", ")}, not "${change.event_type}".`;
}

const isWorker = (source: string) => !isNativeSource(source);

const workerWarning = (what: string, source: string) =>
  `${what} is on for Dex, but ${source} is a worker channel: its worker still answers what is said to its bot itself until the group hand-over to Studio ships, so both Dex and the worker answer there.`;

/** What the tools return: every source's events and every connection
 *  entry, each with whether Dex takes it and where that comes from. */
export interface DexChannelsView {
  sources: {
    source: string;
    event_type: string;
    on: boolean;
    /** What `DEX_DEFAULT_EVENTS` says. */
    default: boolean;
    /** The org's entry: true or false, or null to follow the default. */
    override: boolean | null;
  }[];
  connections: {
    connection_id: string;
    on: boolean;
    /** Null when the connection is gone. */
    name: string | null;
    source: string | null;
    virtual: boolean | null;
  }[];
  warnings: string[];
}

/** The effective map of `overrides`, with `connections` the org's. `added`:
 *  the starters people added to Dex (`isAddedDexTrigger`), for their
 *  warnings. */
export function dexChannelsView(
  overrides: DexOverrides,
  connections: readonly ChannelConnection[],
  added: readonly { connection_id: string | null }[] = [],
): DexChannelsView {
  const warnings: string[] = [];
  const sources = SOURCES.flatMap((source) =>
    dexSourceEvents(source).map((eventType) => {
      const events = overrides.sources?.[source];
      const override =
        events && Object.hasOwn(events, eventType) ? events[eventType]! : null;
      const on = dexEventOn(overrides, source, eventType);
      if (on && override === true && isWorker(source)) {
        warnings.push(workerWarning(`${source} ${eventType}`, source));
      }
      return {
        source,
        event_type: eventType,
        on,
        default: DEX_DEFAULT_EVENTS[source]?.[eventType] ?? false,
        override,
      };
    }),
  );
  const entries = Object.entries(overrides.connections ?? {}).map(
    ([id, on]) => {
      const found = connections.find((c) => c.id === id);
      if (on && found && isWorker(found.source)) {
        warnings.push(
          workerWarning(`Connection ${found.name ?? id}`, found.source),
        );
      }
      return {
        connection_id: id,
        on,
        // As the app names a connection (`channelConnectionLabel`).
        name: found
          ? (found.name ?? (found.virtual ? found.source : found.external_id))
          : null,
        source: found?.source ?? null,
        virtual: found?.virtual ?? null,
      };
    },
  );
  for (const { connection_id: id } of added) {
    const found = connections.find((c) => c.id === id);
    if (found && isWorker(found.source)) {
      warnings.push(
        workerWarning(
          `A starter on connection ${found.name ?? id}`,
          found.source,
        ),
      );
    }
  }
  return { sources, connections: entries, warnings };
}

/** The org's Dex built-in and its catch-all trigger (no connection). */
export interface DexCatchAll {
  automationId: string;
  active: boolean;
  triggerId: string;
  params: Record<string, unknown>;
  overrides: DexOverrides;
}

function readParams(params: string | null): Record<string, unknown> {
  try {
    const value: unknown = JSON.parse(params ?? "{}");
    return value && typeof value === "object" && !Array.isArray(value)
      ? (value as Record<string, unknown>)
      : {};
  } catch {
    return {};
  }
}

function overridesOf(params: Record<string, unknown>): DexOverrides {
  const parsed = DexOverridesSchema.safeParse(params.overrides ?? {});
  return parsed.success ? parsed.data : {};
}

/** The org's Dex catch-all, or null when the org has no Dex built-in (Dex
 *  isn't a member). `lock` holds the trigger row for an update. */
export async function findDexCatchAll(
  db: Kysely<Database>,
  organizationId: string,
  lock = false,
): Promise<DexCatchAll | null> {
  let q = db
    .selectFrom("automation_triggers as t")
    .innerJoin("automations as a", "a.id", "t.automation_id")
    .select(["a.id as automation_id", "a.active", "t.id", "t.params"])
    .where("a.organization_id", "=", organizationId)
    .where("a.system_key", "=", DEX_SYSTEM_KEY)
    .where("t.type", "=", CHANNEL_TRIGGER)
    .where("t.connection_id", "is", null)
    .orderBy("t.created_at")
    .limit(1);
  if (lock) q = q.forUpdate();
  const row = await q.executeTakeFirst();
  if (!row) return null;
  const params = readParams(row.params);
  return {
    automationId: row.automation_id,
    active: row.active,
    triggerId: row.id,
    params,
    overrides: overridesOf(params),
  };
}

/**
 * Apply `changes` to the org's Dex catch-all under a lock on its row, and
 * return it as stored. Throws when the org has no Dex built-in, or the
 * result doesn't fit `DexOverridesSchema`. Each change is checked by the
 * caller (`dexChangeRefusal`).
 */
export async function setDexOverrides(
  db: Kysely<Database>,
  organizationId: string,
  changes: readonly DexChannelChange[],
): Promise<DexCatchAll> {
  return db.transaction().execute(async (trx) => {
    const found = await findDexCatchAll(trx, organizationId, true);
    if (!found) {
      throw new Error(
        "This organization has no Dex built-in: Dex isn't a member here.",
      );
    }
    const overrides = DexOverridesSchema.parse(
      applyDexChanges(found.overrides, changes),
    );
    const { overrides: _old, ...rest } = found.params;
    const params =
      Object.keys(overrides).length > 0 ? { ...rest, overrides } : rest;
    // The trigger keeps parsing as Dex's (`conversationTriggerConfig`).
    DexCatchAllParamsSchema.parse(params);
    await trx
      .updateTable("automation_triggers")
      .set({ params: JSON.stringify(params) })
      .where("id", "=", found.triggerId)
      .execute();
    return { ...found, params, overrides };
  });
}
