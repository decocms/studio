import { cmsRequestSignal } from "./request-deadline";
import {
  adoptBlockLoad,
  blockIsLoaded,
  blocksAreLoaded,
  parseBlocksResult,
  type BlockLoadSnapshot,
} from "./block-load";
/**
 * Studio's hosted CMS (`backend.source === "github"`) reads only the index
 * plus the blocks a view opens (design "Studio reads only the index plus the
 * blocks a view opens"; contract §5):
 *
 * - `cms.index` (polled with the schema and the changes) answers every
 *   name's version and small metadata (`type`, `path`, `refs`) and, for the
 *   names the draft holds, their draft version and editor. It is kept in
 *   `KEYS.contentIndex`; the draft versions are what a save's `ifMatch`
 *   carries.
 * - `KEYS.decofile` holds only the bodies loaded so far. `ensureHostedBlocks`
 *   loads the ones a view opens, through `cms.blocks` (50 names a call).
 * - List views see {@link listingOf}: every name of the index, an unloaded
 *   one as a stub carrying only its type, path and direct references
 *   (`INDEX_STUB`, {@link indexStubRefs}). A stub is never saved
 *   ({@link stubNames}); a helper that scans bodies reads a stub's
 *   references instead of its (absent) body.
 */

import {
  INDEX_STUB,
  INDEX_STUB_REFS,
  isIndexStub,
  isBlockBody,
} from "./block-body";
export { isIndexStub, indexStubRefs, stubNames } from "./block-body";

import type { QueryClient } from "@tanstack/react-query";
import { hashKey, useQuery, useQueryClient } from "@tanstack/react-query";
import { useEffect, useState, useSyncExternalStore } from "react";
import {
  type BatchCall,
  type BatchOutcome,
  ContentProtocolError,
  ErrorCode,
} from "@decocms/blocks/protocol";
import { DRAFT_TOMBSTONE_VERSION } from "@decocms/shared/blocks-major";
import { exponentialBackoffWithJitter } from "@decocms/shared/std";
import { KEYS } from "@/lib/query-keys";
import { keepContentBookkeeping } from "@/components/sections-editor/content-bookkeeping";

/** One name of the overlaid index (latest ⊕ draft), as `cms.index` answers it. */
export interface HostedIndexEntry {
  version: string;
  meta?: { type?: string; path?: string; refs?: string[] };
}

/** A name the draft holds. */
export interface HostedDraftEntry {
  operation: "set" | "delete";
  version: string;
  editor: { userId: string; at: number } | null;
}

/** `cms.index`'s answer, as `KEYS.contentIndex` keeps it. */
export interface ContentIndex {
  revision: string;
  resolvedRef: string | null;
  sequence: number;
  entries: Record<string, HostedIndexEntry>;
  draft: Record<string, HostedDraftEntry>;
}

export type CmsIndexResult =
  | { notModified: true; revision: string }
  | ({ notModified: false } & ContentIndex);

export interface CmsBlocksResult {
  blocks: Record<string, Record<string, unknown>>;
  versions: Record<string, string>;
  missing: string[];
}

/** One call of a hosted batch: a protocol method or a Studio one. */
export type HostedCall =
  | BatchCall
  | { method: "cms.index"; params?: { ifNoneMatch?: string } }
  | { method: "cms.blocks"; params: { names: string[] } };

/** The hosted draft's endpoint, for calls the protocol client doesn't know. */
export interface HostedRpc {
  batch(calls: HostedCall[]): Promise<BatchOutcome[]>;
}

/** `cms.blocks`'s limit of names per call. */
const BLOCKS_PER_CALL = 50;
/** The protocol's limit of calls per batch. */
const CALLS_PER_BATCH = 10;

/** A JSON-RPC client of the hosted draft's endpoint (`/api/cms/:site/drafts/:name/rpc`). */
export function createHostedRpc(
  endpoint: string,
  doFetch: (request: Request) => Promise<Response> = (request) =>
    fetch(request),
): HostedRpc {
  let nextId = 1;
  return {
    async batch(calls) {
      const ids = calls.map(() => nextId++);
      const response = await doFetch(
        new Request(endpoint, {
          method: "POST",
          headers: { "content-type": "application/json" },
          credentials: "include",
          signal: cmsRequestSignal(),
          body: JSON.stringify(
            calls.map((c, i) => ({
              jsonrpc: "2.0",
              id: ids[i],
              method: c.method,
              params: c.params ?? {},
            })),
          ),
        }),
      );
      if (!response.ok) {
        throw new ContentProtocolError(
          ErrorCode.Unavailable,
          `the hosted CMS answered ${response.status}`,
        );
      }
      const answers = (await response.json()) as Array<{
        id: number;
        result?: unknown;
        error?: { code: number; message: string; data?: unknown };
      }>;
      const byId = new Map(
        (Array.isArray(answers) ? answers : []).map((a) => [a.id, a]),
      );
      return ids.map((id): BatchOutcome => {
        const answer = byId.get(id);
        if (!answer) {
          return {
            ok: false,
            error: new ContentProtocolError(
              ErrorCode.InternalError,
              "no response for this call",
            ),
          };
        }
        return answer.error
          ? { ok: false, error: ContentProtocolError.from(answer.error) }
          : { ok: true, result: answer.result };
      });
    },
  };
}

/**
 * Each index entry's stub, the same object while the entry is (a save or a
 * poll replaces only the entries that changed): the views that derive from
 * a listing per block redo only the blocks that changed.
 */
const stubsByEntry = new WeakMap<HostedIndexEntry, Record<string, unknown>>();

function stubOf(entry: HostedIndexEntry): Record<string, unknown> {
  let stub = stubsByEntry.get(entry);
  if (!stub) {
    stub = {
      [INDEX_STUB]: true,
      ...(entry.meta?.type ? { __resolveType: entry.meta.type } : {}),
      ...(entry.meta?.path !== undefined ? { path: entry.meta.path } : {}),
      ...(entry.meta?.refs?.length
        ? { [INDEX_STUB_REFS]: entry.meta.refs }
        : {}),
    };
    stubsByEntry.set(entry, stub);
  }
  return stub;
}

/**
 * Every name of the index, for list views: a loaded body as it is, any
 * other as a stub with its raw type, path and direct references. Index
 * order.
 */
export function listingOf(
  index: ContentIndex | undefined,
  loaded: Record<string, unknown> | undefined,
): Record<string, unknown> {
  if (!index) return loaded ?? {};
  const out: Record<string, unknown> = {};
  for (const [name, entry] of Object.entries(index.entries)) {
    if (loaded && Object.hasOwn(loaded, name)) {
      out[name] = loaded[name];
      continue;
    }
    out[name] = stubOf(entry);
  }
  // A block saved here and not yet in a polled index.
  for (const [name, body] of Object.entries(loaded ?? {})) {
    if (!Object.hasOwn(out, name)) out[name] = body;
  }
  if (!loaded) return out;
  // An index that moved only versions (a save's answer, a poll) lists the
  // same blocks: the listing stays the same object, so its readers don't
  // render again.
  const last = listings.get(loaded);
  if (last && sameEntries(last, out)) return last;
  listings.set(loaded, out);
  return out;
}

/** The last listing of each loaded set of bodies (see {@link listingOf}). */
const listings = new WeakMap<
  Record<string, unknown>,
  Record<string, unknown>
>();

/** The same names in the same order, each with the same value. */
function sameEntries(
  a: Record<string, unknown>,
  b: Record<string, unknown>,
): boolean {
  const aKeys = Object.keys(a);
  const bKeys = Object.keys(b);
  if (aKeys.length !== bKeys.length) return false;
  return aKeys.every((key, i) => key === bKeys[i] && a[key] === b[key]);
}

/** The names `name`'s body references directly, as the index says. */
function refsOf(index: ContentIndex | undefined, name: string): string[] {
  return index?.entries[name]?.meta?.refs ?? [];
}

/** `name`'s version in the draft alone: what a hosted `ifMatch` carries. */
export function draftVersionIn(
  index: ContentIndex,
  name: string,
): string | null {
  return Object.hasOwn(index.draft, name)
    ? (index.draft[name]?.version ?? null)
    : null;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === "object" && !Array.isArray(value);
}

function collectTypes(value: unknown, out: Set<string>) {
  if (Array.isArray(value)) {
    for (const item of value) collectTypes(item, out);
    return;
  }
  if (!isRecord(value)) return;
  for (const [key, inner] of Object.entries(value)) {
    if (key === "__resolveType" && typeof inner === "string") out.add(inner);
    else collectTypes(inner, out);
  }
}

/**
 * The index meta of a body this editor just saved (the server's
 * `blockMeta`), so a list shows a new page's path before the next poll.
 */
function indexMetaOf(
  body: unknown,
  names: ReadonlySet<string>,
): HostedIndexEntry["meta"] {
  if (!isRecord(body)) return undefined;
  const meta: NonNullable<HostedIndexEntry["meta"]> = {};
  if (typeof body.__resolveType === "string") meta.type = body.__resolveType;
  if (typeof body.path === "string") meta.path = body.path;
  const found = new Set<string>();
  collectTypes(body, found);
  const refs = [...found].filter((n) => names.has(n)).sort();
  if (refs.length > 0) meta.refs = refs;
  return Object.keys(meta).length > 0 ? meta : undefined;
}

/**
 * A save's answer, kept in the index: each set name's new draft version
 * and entry (meta from its body), each deleted name gone from the entries
 * with its tombstone in the draft.
 */
export function adoptSaveIntoIndex(
  queryClient: QueryClient,
  cacheKey: string,
  versions: Record<string, string | null>,
  bodies: Record<string, unknown>,
) {
  keepContentBookkeeping(queryClient);
  queryClient.setQueryData<ContentIndex>(
    KEYS.contentIndex(cacheKey),
    (index) => {
      if (!index) return index;
      const entries = { ...index.entries };
      const draft = { ...index.draft };
      const names = new Set([...Object.keys(entries), ...Object.keys(bodies)]);
      for (const [name, version] of Object.entries(versions)) {
        const editor = draft[name]?.editor ?? null;
        if (version === null || version === DRAFT_TOMBSTONE_VERSION) {
          delete entries[name];
          draft[name] = {
            operation: "delete",
            version: DRAFT_TOMBSTONE_VERSION,
            editor,
          };
          continue;
        }
        const meta = indexMetaOf(bodies[name], names);
        entries[name] = { version, ...(meta ? { meta } : {}) };
        draft[name] = { operation: "set", version, editor };
      }
      return { ...index, entries, draft };
    },
  );
}

/**
 * The draft's copy of one block, as a refused save carried it, kept in the
 * index: its draft entry and, the index being latest overlaid with the
 * draft, its entry (version, and meta from the body; none for a deletion).
 * The next poll then finds the index as the editor holds it, and doesn't
 * take the change the refusal already showed for a new one.
 */
export function adoptDraftCopyIntoIndex(
  queryClient: QueryClient,
  cacheKey: string,
  name: string,
  stored: { block: unknown; version: string } | null,
) {
  queryClient.setQueryData<ContentIndex>(
    KEYS.contentIndex(cacheKey),
    (index) => {
      if (!index) return index;
      const draft = { ...index.draft };
      const entries = { ...index.entries };
      if (stored === null) delete draft[name];
      else {
        draft[name] = {
          operation: stored.block === null ? "delete" : "set",
          version: stored.version,
          editor: draft[name]?.editor ?? null,
        };
        if (stored.block === null) delete entries[name];
        else {
          const names = new Set([...Object.keys(entries), name]);
          const meta = indexMetaOf(stored.block, names);
          entries[name] = {
            version: stored.version,
            ...(meta ? { meta } : {}),
          };
        }
      }
      return { ...index, entries, draft };
    },
  );
}

const loadsByClient = new WeakMap<QueryClient, Map<string, Promise<void>>>();

/**
 * Loads the bodies of `names` that the editor doesn't hold at the index's
 * version, through `cms.blocks` (50 names a call, 10 calls a request), into
 * `KEYS.decofile` with their versions in `KEYS.contentVersions`. A name
 * already loading joins that load; a name the index doesn't have is skipped
 * (it can't be read). A block being saved keeps the editor's copy.
 */
export async function ensureHostedBlocks(
  queryClient: QueryClient,
  rpc: HostedRpc,
  cacheKey: string,
  names: readonly string[],
  saving: ReadonlySet<string> = new Set(),
): Promise<void> {
  const index = queryClient.getQueryData<ContentIndex>(
    KEYS.contentIndex(cacheKey),
  );
  if (!index)
    throw new ContentProtocolError(
      ErrorCode.Unavailable,
      "The CMS index is not loaded yet",
    );
  let loading = loadsByClient.get(queryClient);
  if (!loading) {
    loading = new Map();
    loadsByClient.set(queryClient, loading);
  }
  const loaded =
    queryClient.getQueryData<Record<string, unknown>>(
      KEYS.decofile(cacheKey),
    ) ?? {};
  const versions =
    queryClient.getQueryData<Record<string, string>>(
      KEYS.contentVersions(cacheKey),
    ) ?? {};
  const waits: Promise<void>[] = [];
  const wanted: string[] = [];
  for (const name of new Set(names)) {
    const entry = index.entries[name];
    if (!entry || saving.has(name)) continue;
    if (isBlockBody(loaded[name]) && versions[name] === entry.version) continue;
    const running = loading.get(`${cacheKey}\0${name}`);
    if (running) waits.push(running);
    else wanted.push(name);
  }
  if (wanted.length > 0) {
    const load = loadBlocks(queryClient, rpc, cacheKey, wanted);
    for (const name of wanted) {
      const key = `${cacheKey}\0${name}`;
      loading.set(key, load);
      void load
        .catch(() => {})
        .finally(() => {
          if (loading.get(key) === load) loading.delete(key);
        });
    }
    waits.push(load);
  }
  await Promise.all(waits);
  const held = blockLoadSnapshot(queryClient, cacheKey);
  if (
    names.some(
      (name) =>
        held.index?.entries[name] &&
        !saving.has(name) &&
        !blockIsLoaded(held, name),
    )
  ) {
    throw new ContentProtocolError(
      ErrorCode.Unavailable,
      "A CMS block changed while loading; try again",
    );
  }
}

/**
 * A block's whole body, to copy it into another block. The hosted listing
 * holds an index stub for every block not opened yet, and a stub is never
 * saved, so its body is loaded first. Undefined when the block doesn't
 * exist (or the index no longer has it).
 */
export async function loadBlockBody(
  queryClient: QueryClient,
  rpc: HostedRpc | null | undefined,
  cacheKey: string,
  listed: Record<string, unknown> | undefined,
  name: string,
): Promise<Record<string, unknown> | undefined> {
  if (!rpc) {
    const value = listed?.[name];
    return isRecord(value) && !isIndexStub(value) ? value : undefined;
  }
  await ensureHostedBlocks(queryClient, rpc, cacheKey, [name]);
  const held = blockLoadSnapshot(queryClient, cacheKey);
  return held.index?.entries[name] && blockIsLoaded(held, name)
    ? (held.blocks[name] as Record<string, unknown>)
    : undefined;
}

function blockLoadSnapshot(
  queryClient: QueryClient,
  cacheKey: string,
): BlockLoadSnapshot {
  return {
    index: queryClient.getQueryData<ContentIndex>(KEYS.contentIndex(cacheKey)),
    blocks:
      queryClient.getQueryData<Record<string, unknown>>(
        KEYS.decofile(cacheKey),
      ) ?? {},
    versions:
      queryClient.getQueryData<Record<string, string>>(
        KEYS.contentVersions(cacheKey),
      ) ?? {},
  };
}

async function loadBlocks(
  queryClient: QueryClient,
  rpc: HostedRpc,
  cacheKey: string,
  names: string[],
): Promise<void> {
  const started = blockLoadSnapshot(queryClient, cacheKey);
  const chunks: string[][] = [];
  for (let i = 0; i < names.length; i += BLOCKS_PER_CALL) {
    chunks.push(names.slice(i, i + BLOCKS_PER_CALL));
  }
  for (let i = 0; i < chunks.length; i += CALLS_PER_BATCH) {
    const batch = chunks.slice(i, i + CALLS_PER_BATCH);
    const outcomes = await rpc.batch(
      batch.map((chunk) => ({
        method: "cms.blocks",
        params: { names: chunk },
      })),
    );
    if (outcomes.length !== batch.length)
      throw new ContentProtocolError(
        ErrorCode.InternalError,
        "Incomplete CMS batch response",
      );
    for (const [position, outcome] of outcomes.entries()) {
      if (!outcome.ok) throw outcome.error;
      const result = parseBlocksResult(outcome.result, batch[position]!);
      const current = blockLoadSnapshot(queryClient, cacheKey);
      const adopted = adoptBlockLoad(started, current, result);
      keepContentBookkeeping(queryClient);
      if (adopted.blocks !== current.blocks)
        queryClient.setQueryData(KEYS.decofile(cacheKey), adopted.blocks);
      if (adopted.versions !== current.versions)
        queryClient.setQueryData(
          KEYS.contentVersions(cacheKey),
          adopted.versions,
        );
      if (adopted.refreshIndex) {
        void queryClient.invalidateQueries(
          { queryKey: KEYS.decofile(cacheKey), exact: true },
          { cancelRefetch: false },
        );
        throw new ContentProtocolError(
          ErrorCode.Unavailable,
          "The CMS index changed while loading blocks; try again",
        );
      }
    }
  }
}

/** The project's index as the last `cms.index` answered it (watched, never fetched). */
export function useContentIndex(cacheKey: string): ContentIndex | undefined {
  const { data } = useQuery<ContentIndex>({
    queryKey: KEYS.contentIndex(cacheKey),
    enabled: false,
    queryFn: async () => {
      throw new Error("the content index is set by the poll");
    },
    staleTime: Number.POSITIVE_INFINITY,
  });
  return data;
}

/**
 * The bodies `KEYS.decofile` holds now, watched in the query cache. Not a
 * `useQuery` observer: an observer's options become the query's, so one
 * here would replace the decofile's own queryFn (useDecofile's, which reads
 * the content), and the next refetch (a sync, a refused save's re-read)
 * would answer with this one's instead.
 */
function useHeldData<T>(
  queryClient: QueryClient,
  queryKey: readonly unknown[],
): T | undefined {
  const queryHash = hashKey(queryKey);
  return useSyncExternalStore(
    (onChange) =>
      queryClient.getQueryCache().subscribe((event) => {
        if (event.query.queryHash === queryHash) onChange();
      }),
    () => queryClient.getQueryData<T>(queryKey),
  );
}

/** Where a view's {@link useEnsureHostedBlocks} load stands. */
export interface HostedBlocksLoad {
  /** Every name wanted that the index has is loaded (always, off hosted). */
  ready: boolean;
  /** The last load failed; it is tried again on its own, or with `retry`. */
  failed: boolean;
  /** Try the load again now. */
  retry: () => void;
}

/** The longest wait before a failed load is tried again on its own. */
const RETRY_CAP_MS = 30_000;

/** The wait the server asked for (`-32008` `data.retryAfterMs`), if any. */
function retryAfterOf(error: unknown): number | undefined {
  if (!(error instanceof ContentProtocolError)) return undefined;
  const after = (error.data as { retryAfterMs?: unknown } | null)?.retryAfterMs;
  return typeof after === "number" && after > 0 ? after : undefined;
}

/**
 * Loads `names` (and the names their bodies reference directly, when
 * `withRefs`) once the index is read, and again when the index moves their
 * versions. A failed load (design "Failures": a failed read is retried by
 * the next one that needs it) is tried again on its own, after the wait the
 * server asked for or with backoff, and says so (`failed`) meanwhile.
 */
export function useEnsureHostedBlocks(
  rpc: HostedRpc | null | undefined,
  cacheKey: string,
  names: readonly string[],
  options?: { withRefs?: boolean; listing?: Record<string, unknown> },
): HostedBlocksLoad {
  const queryClient = useQueryClient();
  const index = useContentIndex(cacheKey);
  const loaded = useHeldData<Record<string, unknown>>(
    queryClient,
    KEYS.decofile(cacheKey),
  );
  const versions = useHeldData<Record<string, string>>(
    queryClient,
    KEYS.contentVersions(cacheKey),
  );
  const withRefs = options?.withRefs ?? false;
  const wantedSet = new Set(names);
  if (withRefs) {
    for (const name of names) {
      for (const ref of refsOf(index, name)) wantedSet.add(ref);
    }
  }
  const wanted = [...wantedSet].filter((name) => !!index?.entries[name]).sort();
  const held: BlockLoadSnapshot = {
    index,
    blocks: loaded ?? {},
    versions: versions ?? {},
  };
  const pending = wanted.some((name) => !blockIsLoaded(held, name));
  const key = JSON.stringify(
    wanted.map((name) => [
      name,
      index?.entries[name]?.version,
      blockIsLoaded(held, name),
    ]),
  );
  // The failures of the load of `key` so far, and the attempt to run.
  const [failure, setFailure] = useState<{
    key: string;
    count: number;
    retryAfterMs: number | undefined;
  } | null>(null);
  const [attempt, setAttempt] = useState(0);
  const failures = failure?.key === key ? failure : null;
  // oxlint-disable-next-line ban-use-effect/ban-use-effect -- loads what the view opens when the index names it
  useEffect(() => {
    if (!rpc || !key) return;
    let current = true;
    // `key` carries the names wanted and their versions.
    const names = (JSON.parse(key) as Array<[string, string, boolean]>).map(
      ([name]) => name,
    );
    ensureHostedBlocks(queryClient, rpc, cacheKey, names).then(
      () => {
        if (current) setFailure((f) => (f?.key === key ? null : f));
      },
      (error: unknown) => {
        if (!current) return;
        setFailure((f) => ({
          key,
          count: (f?.key === key ? f.count : 0) + 1,
          retryAfterMs: retryAfterOf(error),
        }));
      },
    );
    return () => {
      current = false;
    };
  }, [rpc, queryClient, cacheKey, key, attempt]);
  // oxlint-disable-next-line ban-use-effect/ban-use-effect -- a timer that tries a failed load again
  useEffect(() => {
    if (!failures) return;
    const wait = Math.min(
      RETRY_CAP_MS,
      failures.retryAfterMs ??
        exponentialBackoffWithJitter(
          RETRY_CAP_MS,
          1000,
          failures.count - 1,
          2,
          0.5,
        ),
    );
    const timer = setTimeout(() => setAttempt((n) => n + 1), wait);
    return () => clearTimeout(timer);
  }, [failures]);
  return {
    ready: !rpc || blocksAreLoaded(held, [...wantedSet], options?.listing),
    failed: !!rpc && pending && failures !== null,
    retry: () => setAttempt((n) => n + 1),
  };
}
