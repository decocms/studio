/**
 * Data layer for the org filesystem browser (the Library page). Talks the
 * org-scoped HTTP contract at `/api/:org/fs/:volume/*` directly (same-origin
 * session auth) — unlike most views this is NOT an MCP tool surface:
 * uploads/downloads move raw bytes, which the HTTP routes are built for.
 */

import {
  type QueryClient,
  useInfiniteQuery,
  useMutation,
  useQuery,
  useQueryClient,
} from "@tanstack/react-query";
import { useProjectContext } from "@/sdk";
import { KEYS } from "@/lib/query-keys";

export interface OrgFsEntry {
  /** Normalized in-volume path, no leading/trailing slash. */
  path: string;
  kind: "file" | "dir";
  size: number;
  updatedAt: string;
  contentHash?: string | null;
  /** The member who first wrote it. Agents write as the member they run for. */
  createdBy?: string;
  /** Dir follows the Claude Code skill format (contains SKILL.md). */
  hasSkill?: boolean;
  /** Dir is a brand folder (contains tokens.css or brand.md). */
  hasBrand?: boolean;
  /** This entry's own public flag (served to anyone with the link). */
  readPublic?: boolean;
  /** Public via own flag OR a published ancestor folder (inherited). What the
   *  UI should signal; `readPublic && !effectivePublic` never happens. */
  effectivePublic?: boolean;
  /** This entry's own share mode (private / public / password). */
  shareMode?: ShareMode;
}

export type ShareMode = "private" | "public" | "password";

/** A `/fs/recent` entry — cross-volume, so the volume rides along. */
export interface OrgFsRecentEntry extends OrgFsEntry {
  volume: string;
}

/**
 * Content marker for cache-busting previews. Prefer the content hash:
 * the sandbox mount's vfs write-back re-PUTs identical bytes seconds
 * after the deck fast-path mirror, bumping size-agnostic `updatedAt` —
 * a hash-keyed marker doesn't roll on that echo (no spurious iframe
 * reloads / stale-edit badges).
 */
export function entryMarker(entry: {
  size: number;
  updatedAt: string;
  contentHash?: string | null;
}): string {
  return entry.contentHash ?? `${entry.size}-${entry.updatedAt}`;
}

export function fsUrl(
  orgSlug: string,
  volume: string,
  op: string,
  params?: Record<string, string>,
): string {
  const qs = new URLSearchParams(params).toString();
  return `/api/${encodeURIComponent(orgSlug)}/fs/${encodeURIComponent(volume)}/${op}${qs ? `?${qs}` : ""}`;
}

async function fsFetch(
  url: string,
  init?: RequestInit,
  opts?: { allow404?: boolean },
): Promise<Response> {
  const res = await fetch(url, init);
  if (res.ok || (opts?.allow404 && res.status === 404)) return res;
  let detail = "";
  try {
    detail = ((await res.json()) as { error?: string }).error ?? "";
  } catch {
    // non-JSON body
  }
  throw new Error(detail || `HTTP ${res.status}`);
}

/** Read one directory without depending on React's project context. */
export async function fetchOrgFsList(
  orgSlug: string,
  volume: string,
  path: string,
): Promise<OrgFsEntry[]> {
  const res = await fsFetch(fsUrl(orgSlug, volume, "list", { path }));
  const body = (await res.json()) as { entries: OrgFsEntry[] };
  return body.entries.toSorted((a, b) =>
    a.kind !== b.kind
      ? a.kind === "dir"
        ? -1
        : 1
      : a.path.localeCompare(b.path),
  );
}

/** Children of `path` ("" = volume root), dirs first then by name. */
export function useOrgFsList(
  volume: string,
  path: string,
  opts?: { enabled?: boolean },
) {
  const { org } = useProjectContext();
  return useQuery({
    enabled: opts?.enabled ?? true,
    queryKey: KEYS.orgFsList(org.id, volume, path),
    // Keep the previous listing on screen while navigating into a dir —
    // but only within the same org+volume, so switching orgs (which
    // doesn't remount this hook) never flashes another org's file names.
    placeholderData: (previousData, previousQuery) =>
      previousQuery?.queryKey[1] === org.id &&
      previousQuery.queryKey[2] === volume
        ? previousData
        : undefined,
    queryFn: () => fetchOrgFsList(org.slug, volume, path),
  });
}

/** Metadata for one entry — null when absent. Imperative twin of {@link useOrgFsStat}. */
export async function fetchOrgFsStat(
  orgSlug: string,
  volume: string,
  path: string,
): Promise<OrgFsEntry | null> {
  const res = await fsFetch(
    fsUrl(orgSlug, volume, "stat", { path }),
    undefined,
    {
      allow404: true,
    },
  );
  if (res.status === 404) return null;
  return ((await res.json()) as { entry: OrgFsEntry }).entry;
}

/** Metadata for one entry — null when absent. Powers the Library preview. */
export function useOrgFsStat(
  volume: string | null,
  path: string,
  opts?: { refetchIntervalWhenAbsent?: number; staleTime?: number },
) {
  const { org } = useProjectContext();
  return useQuery({
    queryKey: KEYS.orgFsStat(org.id, volume ?? "", path),
    enabled: volume !== null,
    staleTime: opts?.staleTime,
    // Optional poll while the entry doesn't exist yet (e.g. the deck tab
    // waiting out the sandbox mount's write-back lag).
    refetchInterval: opts?.refetchIntervalWhenAbsent
      ? (query) =>
          query.state.data ? false : (opts.refetchIntervalWhenAbsent ?? false)
      : undefined,
    queryFn: () => fetchOrgFsStat(org.slug, volume ?? "", path),
  });
}

/**
 * Most recently written files across every volume, newest first — the
 * Library home's feed. The query key is limit-agnostic (single consumer);
 * mutations invalidate it alongside the volume prefix.
 */
export function useOrgFsRecent(limit = 60, opts?: { enabled?: boolean }) {
  const { org } = useProjectContext();
  return useQuery({
    queryKey: KEYS.orgFsRecent(org.id),
    enabled: opts?.enabled,
    queryFn: async () => {
      const res = await fsFetch(
        `/api/${encodeURIComponent(org.slug)}/fs/recent?limit=${limit}`,
      );
      return ((await res.json()) as { entries: OrgFsRecentEntry[] }).entries;
    },
  });
}

const VOLUME_FILES_PAGE = 200;

/** The chat a listed file came from. */
export interface OrgFsSourceThread {
  title: string;
  agentId: string;
}

/** A `/files` entry: the chat it came from, when there is one. */
export interface OrgFsVolumeFile extends OrgFsRecentEntry {
  sourceThreadId: string | null;
}

interface OrgFsVolumeFilesPage {
  entries: OrgFsVolumeFile[];
  threads: Record<string, OrgFsSourceThread>;
  next: string | null;
}

/** A volume's newest files at any depth, a page at a time. */
export function useOrgFsVolumeFiles(volume: string) {
  const { org } = useProjectContext();
  return useInfiniteQuery({
    queryKey: KEYS.orgFsVolumeFiles(org.id, volume),
    initialPageParam: null as string | null,
    queryFn: async ({ pageParam }) => {
      const params = new URLSearchParams({ limit: String(VOLUME_FILES_PAGE) });
      if (pageParam) params.set("before", pageParam);
      const res = await fsFetch(
        `/api/${encodeURIComponent(org.slug)}/fs/${encodeURIComponent(volume)}/files?${params}`,
      );
      return (await res.json()) as OrgFsVolumeFilesPage;
    },
    getNextPageParam: (lastPage) => lastPage.next ?? undefined,
  });
}

const SEARCH_LIMIT = 50;

/** Narrow a search to one volume and (optionally) one directory subtree. */
export interface OrgFsSearchScope {
  volume: string;
  /** In-volume directory to search under ("" = the whole volume). */
  prefix: string;
}

/**
 * Path search (case-insensitive substring), newest first — the Library's search
 * box. Cross-volume by default; `scope` narrows it to one volume + directory
 * subtree, which is what the Library does while you're inside a folder. Only
 * runs for non-empty queries; previous results stay on screen while a new
 * query loads.
 */
export function useOrgFsSearch(query: string, scope?: OrgFsSearchScope) {
  const { org } = useProjectContext();
  return useQuery({
    queryKey: KEYS.orgFsSearch(
      org.id,
      query,
      scope?.volume ?? "",
      scope?.prefix ?? "",
    ),
    enabled: query.length > 0,
    // Keep previous results on screen between keystrokes, but only within
    // the same org — switching orgs doesn't remount this hook, so without
    // this guard the new org's search box would flash the old org's results.
    placeholderData: (previousData, previousQuery) =>
      previousQuery?.queryKey[1] === org.id ? previousData : undefined,
    queryFn: async () => {
      const params = new URLSearchParams({
        q: query,
        limit: String(SEARCH_LIMIT),
      });
      if (scope) {
        params.set("volume", scope.volume);
        if (scope.prefix) params.set("prefix", scope.prefix);
      }
      const res = await fsFetch(
        `/api/${encodeURIComponent(org.slug)}/fs/search?${params}`,
      );
      return ((await res.json()) as { entries: OrgFsRecentEntry[] }).entries;
    },
  });
}

/** A skill folder (dir containing SKILL.md) in the org filesystem. */
export interface OrgFsSkill {
  volume: string;
  path: string;
}

/**
 * The attachable-skill set for agent knowledge — the SAME catalog the runtime
 * surfaces in `<available-skills>` (server-side `buildSkillCatalog`: the org's
 * home root, `home/skills/*`, and the deployment's public sets). Consuming the
 * shared `/fs/skills` endpoint keeps the picker and the run from ever drifting
 * on what counts (and where) as a skill.
 */
export function useOrgFsSkills(opts?: { enabled?: boolean }) {
  const { org } = useProjectContext();
  return useQuery({
    queryKey: KEYS.orgFsSkills(org.id),
    enabled: opts?.enabled,
    queryFn: async (): Promise<OrgFsSkill[]> => {
      const res = await fsFetch(
        `/api/${encodeURIComponent(org.slug)}/fs/skills`,
      );
      const { skills } = (await res.json()) as {
        skills: Array<{ volume: string; path: string }>;
      };
      return skills.map((s) => ({ volume: s.volume, path: s.path }));
    },
  });
}

/**
 * Full skill catalog entry as returned by `/fs/skills` (the SAME shape the
 * server's `buildSkillCatalog` emits). Unlike `OrgFsSkill` (attach picker,
 * volume+path only) this carries the display + resolution fields the chat
 * slash picker needs: the `id` the `skill` tool takes, the description shown
 * in the dropdown, and the `sandboxPath` referenced files live under.
 */
export interface OrgFsSkillCatalogEntry {
  id: string;
  name: string;
  description: string | null;
  source: string;
  volume: string;
  path: string;
  sandboxPath: string;
  /** Manual-only: the `skill` tool refuses it, only a person can invoke it. */
  disableModelInvocation: boolean;
}

/** Fetch the full skill catalog (used by the chat `/` picker, not react-query). */
export async function fetchOrgFsSkillCatalog(
  orgSlug: string,
): Promise<OrgFsSkillCatalogEntry[]> {
  const res = await fsFetch(`/api/${encodeURIComponent(orgSlug)}/fs/skills`);
  const { skills } = (await res.json()) as {
    skills: OrgFsSkillCatalogEntry[];
  };
  return skills;
}

/** react-query wrapper around {@link fetchOrgFsSkillCatalog} — same cache key
 *  the chat "/" picker uses (`KEYS.slashSkills`), so both surfaces share one
 *  fetch of the org's full skill catalog (home + public sets + synced repos). */
export function useOrgFsSkillCatalog() {
  const { org } = useProjectContext();
  return useQuery({
    queryKey: KEYS.slashSkills(org.id),
    queryFn: () => fetchOrgFsSkillCatalog(org.slug),
    // Same window as the picker: a build rescans home + every synced volume.
    staleTime: 60_000,
  });
}

/** Read a file's contents as UTF-8 text (org-fs `/read` endpoint). */
export async function fetchOrgFsText(
  orgSlug: string,
  volume: string,
  path: string,
): Promise<string> {
  const res = await fsFetch(fsUrl(orgSlug, volume, "read", { path }));
  return res.text();
}

/**
 * A file's text by byte URL, for the Library's card/preview surfaces.
 *
 * Absent or unreadable resolves to `null` rather than rejecting: an errored
 * query ignores `staleTime` and refetches on every mount and window focus, so
 * one missing `SKILL.md` in a folder of skill cards otherwise re-requests
 * (and re-logs) forever. `null` caches like any other answer.
 */
export function useFileText(url: string, opts?: { enabled?: boolean }) {
  return useQuery({
    queryKey: KEYS.fileText(url),
    enabled: opts?.enabled !== false && url !== "",
    staleTime: 60_000,
    retry: false,
    queryFn: async (): Promise<string | null> => {
      const res = await fetch(url, { credentials: "include" });
      return res.ok ? await res.text() : null;
    },
  });
}

/** A text file inside a skill folder, collected for inlining into chat. */
export interface OrgFsSkillFile {
  /** Path relative to the skill dir (e.g. "SKILL.md", "references/style.md"). */
  relPath: string;
  content: string;
}

// Markdown/text docs whose content we inline (bake into the message). Every
// other file — scripts, configs, binaries, assets — is left on disk and only
// its path is surfaced, so the agent knows what exists and where.
const SKILL_INLINE_EXTENSIONS = new Set([
  "md",
  "mdx",
  "markdown",
  "txt",
  "text",
]);
const SKILL_MAX_FILES = 25;
const SKILL_MAX_FILE_BYTES = 64 * 1024;
const SKILL_MAX_TOTAL_BYTES = 256 * 1024;
const SKILL_MAX_DEPTH = 4;

function isInlineDoc(path: string): boolean {
  const dot = path.lastIndexOf(".");
  if (dot === -1) return false;
  return SKILL_INLINE_EXTENSIONS.has(path.slice(dot + 1).toLowerCase());
}

/**
 * Walk a skill folder (bounded by depth/count/bytes) and split its files:
 * markdown/text docs are read and inlined (`files`, content baked in), every
 * other file — plus any doc that failed to read or blew a cap — is left on
 * disk and returned as a relative path in `omittedPaths`. Best-effort: a list
 * failure just skips that subtree.
 */
export async function fetchOrgFsSkillFiles(
  orgSlug: string,
  volume: string,
  dirPath: string,
): Promise<{ files: OrgFsSkillFile[]; omittedPaths: string[] }> {
  const prefix = dirPath ? `${dirPath}/` : "";
  const rel = (p: string) =>
    p.startsWith(prefix) ? p.slice(prefix.length) : p;

  const inlineCandidates: string[] = [];
  const omittedPaths: string[] = [];
  const queue: Array<{ path: string; depth: number }> = [
    { path: dirPath, depth: 0 },
  ];
  while (queue.length > 0) {
    const next = queue.shift();
    if (!next) break;
    let entries: OrgFsEntry[];
    try {
      const res = await fsFetch(
        fsUrl(orgSlug, volume, "list", { path: next.path }),
      );
      entries = ((await res.json()) as { entries: OrgFsEntry[] }).entries;
    } catch {
      continue;
    }
    for (const e of [...entries].sort((a, b) => a.path.localeCompare(b.path))) {
      if (e.kind === "dir") {
        if (next.depth < SKILL_MAX_DEPTH)
          queue.push({ path: e.path, depth: next.depth + 1 });
        continue;
      }
      if (
        isInlineDoc(e.path) &&
        e.size <= SKILL_MAX_FILE_BYTES &&
        inlineCandidates.length < SKILL_MAX_FILES
      ) {
        inlineCandidates.push(e.path);
      } else {
        omittedPaths.push(rel(e.path));
      }
    }
  }

  const contents = await Promise.all(
    inlineCandidates.map((p) =>
      fetchOrgFsText(orgSlug, volume, p).catch(() => null),
    ),
  );
  const files: OrgFsSkillFile[] = [];
  let total = 0;
  inlineCandidates.forEach((p, i) => {
    const content = contents[i];
    if (content == null || total + content.length > SKILL_MAX_TOTAL_BYTES) {
      omittedPaths.push(rel(p));
      return;
    }
    total += content.length;
    files.push({ relPath: rel(p), content });
  });

  // SKILL.md first, then alphabetical, so the rendered block is stable.
  files.sort((a, b) =>
    a.relPath === "SKILL.md"
      ? -1
      : b.relPath === "SKILL.md"
        ? 1
        : a.relPath.localeCompare(b.relPath),
  );
  omittedPaths.sort();
  return { files, omittedPaths };
}

/** The deployment's shared public skill sets (readonly volumes). */
export function useOrgFsPublicSets() {
  const { org } = useProjectContext();
  return useQuery({
    queryKey: KEYS.orgFsPublicSets(org.id),
    staleTime: 5 * 60_000,
    queryFn: async () => {
      const res = await fsFetch(
        `/api/${encodeURIComponent(org.slug)}/fs/public-sets`,
      );
      return ((await res.json()) as { sets: string[] }).sets;
    },
  });
}

/** Absolute share link for a file: `/f/:org/:volume/:path`, which redirects to
 *  the read proxy. Readable because the path keeps its `/` separators. */
export function shareFileUrl(orgSlug: string, volume: string, path: string) {
  const segments = [orgSlug, volume, ...path.split("/").filter(Boolean)];
  return `${window.location.origin}/f/${segments.map(encodeURIComponent).join("/")}`;
}

/** Same-origin byte URL for a file — usable as a download href. */
export function useOrgFsDownloadUrl(volume: string) {
  const { org } = useProjectContext();
  return (path: string) => fsUrl(org.slug, volume, "read", { path });
}

/**
 * A read address for an `<a download>`. The route shows Markdown as a page to
 * whoever opens it, and some browsers ask for a download the same way.
 */
export function downloadHref(readUrl: string): string {
  return `${readUrl}&download=1`;
}

/** Volume-late variant for cross-volume feeds (the Library recent grid). */
export function useOrgFsFileUrl() {
  const { org } = useProjectContext();
  return (volume: string, path: string) =>
    fsUrl(org.slug, volume, "read", { path });
}

/**
 * Write a text file body to a volume path (deck inline editing). Returns
 * the written entry (size/updatedAt) so callers can self-echo-suppress the
 * stat refresh. Invalidation is the CALLER's job — the deck editor needs
 * to record the entry BEFORE the stat query refetches.
 */
export function useOrgFsWriteText(volume: string) {
  const { org } = useProjectContext();
  return useMutation({
    mutationFn: async (input: {
      path: string;
      body: string;
      contentType?: string;
    }): Promise<OrgFsEntry> => {
      const res = await fsFetch(
        fsUrl(org.slug, volume, "file", { path: input.path }),
        {
          method: "PUT",
          headers: {
            "content-type": input.contentType ?? "text/html; charset=utf-8",
          },
          body: input.body,
        },
      );
      return ((await res.json()) as { entry: OrgFsEntry }).entry;
    },
  });
}

/** The version a conditional write must still find: a content hash, or nothing yet. */
export type OrgFsWriteExpect = { contentHash: string } | { absent: true };

export type OrgFsConditionalWrite =
  | { ok: true; entry: OrgFsEntry }
  | { ok: false; reason: "conflict" | "forbidden" };

/**
 * Write a text file only over the version the caller last saw. A plain
 * function, not a mutation hook, so a save scheduled before unmount still lands.
 */
export async function writeOrgFsTextIf(
  orgSlug: string,
  volume: string,
  path: string,
  body: string,
  expect: OrgFsWriteExpect | null,
  contentType = "text/markdown; charset=utf-8",
): Promise<OrgFsConditionalWrite> {
  const headers: Record<string, string> = { "content-type": contentType };
  if (expect && "absent" in expect) headers["if-none-match"] = "*";
  else if (expect) headers["if-match"] = `"${expect.contentHash}"`;
  const res = await fetch(fsUrl(orgSlug, volume, "file", { path }), {
    method: "PUT",
    headers,
    body,
  });
  if (res.status === 412) return { ok: false, reason: "conflict" };
  if (res.status === 403) return { ok: false, reason: "forbidden" };
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
  return {
    ok: true,
    entry: ((await res.json()) as { entry: OrgFsEntry }).entry,
  };
}

/**
 * Set a file/folder's share mode (private / public / password). Password mode
 * carries the new password (which rotates the node secret server-side).
 * Optimistically updates the cached `stat` so the dialog reacts instantly, then
 * revalidates (rolling back on error).
 */
export function useOrgFsSetShareMode(volume: string) {
  const { org } = useProjectContext();
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: async (input: {
      path: string;
      mode: ShareMode;
      password?: string;
    }): Promise<OrgFsEntry> => {
      const res = await fsFetch(
        fsUrl(org.slug, volume, "public", { path: input.path }),
        {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ mode: input.mode, password: input.password }),
        },
      );
      return ((await res.json()) as { entry: OrgFsEntry }).entry;
    },
    onMutate: async (input) => {
      const key = KEYS.orgFsStat(org.id, volume, input.path);
      await queryClient.cancelQueries({ queryKey: key });
      const previous = queryClient.getQueryData<OrgFsEntry | null>(key);
      // Flip effectivePublic too: with only readPublic updated, going private
      // leaves effectivePublic stale-true, so the dialog briefly reads as
      // inherited-public. The refetch corrects the rare case where a published
      // ancestor still covers it.
      const isPublic = input.mode !== "private";
      queryClient.setQueryData<OrgFsEntry | null>(key, (old) =>
        old
          ? {
              ...old,
              readPublic: isPublic,
              effectivePublic: isPublic,
              shareMode: input.mode,
            }
          : old,
      );
      return { key, previous };
    },
    onError: (_err, _input, ctx) => {
      if (ctx) queryClient.setQueryData(ctx.key, ctx.previous);
    },
    onSettled: (_data, _err, input) => {
      queryClient.invalidateQueries({
        queryKey: KEYS.orgFsStat(org.id, volume, input.path),
      });
      // Refresh the browser listings + feeds so public badges re-render.
      queryClient.invalidateQueries({
        queryKey: KEYS.orgFsVolume(org.id, volume),
      });
      queryClient.invalidateQueries({ queryKey: KEYS.orgFsRecent(org.id) });
      queryClient.invalidateQueries({ queryKey: KEYS.orgFsSearchRoot(org.id) });
    },
  });
}

/** What any write to a volume makes stale: its listings and usage, and the
 *  cross-volume feeds. */
export function invalidateOrgFsWrite(
  queryClient: QueryClient,
  orgId: string,
  volume: string,
): void {
  queryClient.invalidateQueries({ queryKey: KEYS.orgFsVolume(orgId, volume) });
  queryClient.invalidateQueries({ queryKey: KEYS.orgFsRecent(orgId) });
  queryClient.invalidateQueries({ queryKey: KEYS.orgFsSearchRoot(orgId) });
}

/** Upload/mkdir/delete/move; each invalidates the whole volume's listings+usage. */
export function useOrgFsMutations(volume: string) {
  const { org } = useProjectContext();
  const queryClient = useQueryClient();
  const invalidate = () => invalidateOrgFsWrite(queryClient, org.id, volume);

  const upload = useMutation({
    mutationFn: async (input: { dir: string; files: File[] }) => {
      // Independent PUTs (distinct paths, server creates parent dirs per
      // write) — run them concurrently instead of one round trip at a time.
      // Promise.allSettled (not Promise.all): Promise.all rejects as soon as
      // the first PUT fails, while the rest are still in flight — that would
      // invalidate the listing (and resolve the caller's catch) before those
      // uploads landed, silently dropping them from the refreshed view.
      const results = await Promise.allSettled(
        input.files.map((file) => {
          const path = input.dir ? `${input.dir}/${file.name}` : file.name;
          return fsFetch(fsUrl(org.slug, volume, "file", { path }), {
            method: "PUT",
            headers: {
              "content-type": file.type || "application/octet-stream",
            },
            body: file,
          });
        }),
      );
      const failure = results.find(
        (r): r is PromiseRejectedResult => r.status === "rejected",
      );
      if (failure) throw failure.reason;
    },
    // Settled, not success: one failure (quota, size) doesn't stop the rest
    // — the listing must still refresh once every upload has landed.
    onSettled: invalidate,
  });

  const mkdir = useMutation({
    mutationFn: async (path: string) => {
      await fsFetch(fsUrl(org.slug, volume, "dir", { path }), {
        method: "POST",
      });
    },
    onSuccess: invalidate,
  });

  const remove = useMutation({
    mutationFn: async (path: string) => {
      await fsFetch(fsUrl(org.slug, volume, "file", { path }), {
        method: "DELETE",
      });
    },
    onSuccess: invalidate,
  });

  const move = useMutation({
    mutationFn: async (input: { from: string; to: string }) => {
      await fsFetch(fsUrl(org.slug, volume, "move"), {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(input),
      });
    },
    onSuccess: invalidate,
  });

  return { upload, mkdir, remove, move };
}
