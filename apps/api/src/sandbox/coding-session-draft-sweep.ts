/**
 * The reap side of `clearCodingSessionDraft`: a sandbox the provider reaped
 * while idle tells Studio nothing, so a sweep looks for them. It reads the
 * sandboxes recorded on Editor v8 projects (`metadata.sandboxMap`), asks the
 * provider whether each one still exists (`alive`: a paused sandbox does), and
 * clears the draft of each one that does not.
 *
 * Bounded per run (`limit` probes). What a run has seen is kept per pod, also
 * bounded: a sandbox found gone and settled is not looked at again, one found
 * alive waits `recheckMs` before its next probe, and the ones never seen go
 * first. A failed clear (the editor down) is retried on a later run. The
 * sandboxMap entry itself is left as it is: Studio's stale-entry path removes
 * it when someone opens that session again.
 */

import { sql, type Kysely } from "kysely";
import { isEditorV8Project } from "@decocms/shared/editor-v8";
import type { Database } from "@/storage/types";
import { readSandboxMap, resolveVm } from "@/tools/sandbox/sandbox-map";
import {
  type ClearCodingSessionDraftOptions,
  type CodingSessionDraftCleanup,
  type CodingSessionDraftTarget,
  clearCodingSessionDraft,
  codingSessionDraftTarget,
  type OpenOwnerEditor,
} from "./coding-session-draft-cleanup";

/** A recorded sandbox whose session may have wired a draft. */
export interface SweepCandidate {
  handle: string;
  target: CodingSessionDraftTarget;
}

export interface SweepProject {
  organizationId: string;
  orgSlug: string;
  metadata: unknown;
}

/** The sandboxes of `projects` whose branch and preview may name a draft. */
export function sweepCandidates(
  projects: readonly SweepProject[],
): SweepCandidate[] {
  return projects.flatMap((project) => {
    if (!isEditorV8Project(project.metadata as object | null)) return [];
    const map = readSandboxMap(
      (project.metadata ?? {}) as Record<string, unknown>,
    );
    return Object.entries(map).flatMap(([ownerId, branches]) =>
      Object.keys(branches ?? {}).flatMap((branch) => {
        const entry = resolveVm(map, ownerId, branch);
        const target = entry
          ? codingSessionDraftTarget({
              organizationId: project.organizationId,
              orgSlug: project.orgSlug,
              ownerId,
              branch,
              projectMetadata: project.metadata,
              previewUrl: entry.previewUrl,
            })
          : null;
        return entry && target ? [{ handle: entry.sandboxHandle, target }] : [];
      }),
    );
  });
}

/** What one pod remembers between runs. */
export interface SweepMemory {
  /** Sandboxes found gone whose clear settled. */
  settled: Set<string>;
  /** When each live sandbox was last probed (ms). */
  checkedAt: Map<string, number>;
}

export function createSweepMemory(): SweepMemory {
  return { settled: new Set(), checkedAt: new Map() };
}

const MEMORY_MAX = 5_000;

function remember<K>(store: Set<K> | Map<K, unknown>): void {
  while (store.size > MEMORY_MAX) {
    const oldest = store.keys().next().value;
    if (oldest === undefined) break;
    store.delete(oldest);
  }
}

/** Never seen first, then the longest unprobed; settled and recent ones out. */
export function nextProbes(
  candidates: readonly SweepCandidate[],
  memory: SweepMemory,
  now: number,
  limit: number,
  recheckMs: number,
): SweepCandidate[] {
  const seen = new Set<string>();
  return candidates
    .filter((c) => {
      if (seen.has(c.handle) || memory.settled.has(c.handle)) return false;
      seen.add(c.handle);
      const at = memory.checkedAt.get(c.handle);
      return at === undefined || now - at >= recheckMs;
    })
    .sort(
      (a, b) =>
        (memory.checkedAt.get(a.handle) ?? -1) -
        (memory.checkedAt.get(b.handle) ?? -1),
    )
    .slice(0, limit);
}

export interface SweepOutcome {
  probed: number;
  gone: number;
  cleared: number;
  failed: number;
}

/** A clear that another run cannot change. */
const SETTLED: ReadonlySet<CodingSessionDraftCleanup> = new Set([
  "cleared",
  "not-ours",
  "no-draft",
  "no-editor",
  "refused",
]);

/** One run. Never throws. */
export async function sweepCodingSessionDrafts(deps: {
  projects: () => Promise<SweepProject[]>;
  /** The provider's answer; a throw counts as alive. */
  alive: (handle: string) => Promise<boolean>;
  openEditor: OpenOwnerEditor;
  memory: SweepMemory;
  now?: number;
  limit?: number;
  recheckMs?: number;
  clearOptions?: ClearCodingSessionDraftOptions;
}): Promise<SweepOutcome> {
  const outcome: SweepOutcome = { probed: 0, gone: 0, cleared: 0, failed: 0 };
  let projects: SweepProject[];
  try {
    projects = await deps.projects();
  } catch (error) {
    console.warn(
      `[coding-session-draft-sweep] could not read projects: ${
        error instanceof Error ? error.message : String(error)
      }`,
    );
    return outcome;
  }
  const now = deps.now ?? Date.now();
  const probes = nextProbes(
    sweepCandidates(projects),
    deps.memory,
    now,
    deps.limit ?? 20,
    deps.recheckMs ?? 60 * 60 * 1000,
  );
  for (const { handle, target } of probes) {
    outcome.probed++;
    const alive = await deps.alive(handle).catch(() => true);
    if (alive) {
      deps.memory.checkedAt.delete(handle);
      deps.memory.checkedAt.set(handle, now);
      remember(deps.memory.checkedAt);
      continue;
    }
    outcome.gone++;
    const result = await clearCodingSessionDraft(
      target,
      deps.openEditor,
      deps.clearOptions,
    );
    if (result === "cleared") outcome.cleared++;
    if (SETTLED.has(result)) {
      deps.memory.checkedAt.delete(handle);
      deps.memory.settled.add(handle);
      remember(deps.memory.settled);
    } else {
      outcome.failed++;
    }
  }
  return outcome;
}

/** Editor v8 projects that record a sandbox, with their org's slug. */
export async function editorSandboxProjects(
  db: Kysely<Database>,
): Promise<SweepProject[]> {
  const rows = await db
    .selectFrom("connections")
    .innerJoin("organization", "organization.id", "connections.organization_id")
    .select([
      "connections.organization_id as organizationId",
      "organization.slug as orgSlug",
      "connections.metadata as metadata",
    ])
    .where("connections.connection_type", "=", "VIRTUAL")
    .where(sql<boolean>`connections.metadata::jsonb ->> 'editorV8' = 'true'`)
    .where(sql<boolean>`connections.metadata::jsonb ? 'sandboxMap'`)
    .execute();
  return rows.flatMap((row) =>
    row.orgSlug
      ? [
          {
            organizationId: row.organizationId,
            orgSlug: row.orgSlug,
            metadata:
              typeof row.metadata === "string"
                ? JSON.parse(row.metadata)
                : row.metadata,
          },
        ]
      : [],
  );
}
