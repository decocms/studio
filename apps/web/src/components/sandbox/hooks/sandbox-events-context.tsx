import { useOptionalChatTask } from "@/components/chat/chat-context";
import { buildSandboxUrl } from "@/sdk/sandbox-url";
/**
 * Single SSE connection to studio's `/api/:org/sandbox/:virtualMcpId/:branch/events`, fanned out via context.
 *
 * Keyed on `(virtualMcpId, branch)` — studio derives the userId from the
 * authenticated session and composes the same claim handle a racing
 * SANDBOX_START would. The stream emits in two phases on one connection:
 *
 *   1. `event: phase` — `ClaimPhase` JSON for the pre-Ready lifecycle.
 *      Surfaces what's happening between SANDBOX_START posting a SandboxClaim
 *      and the daemon coming online (capacity wait, image pull, etc).
 *   2. Daemon events (`event: log|lifecycle|status|tasks|scripts|branch|reload`) —
 *      passthrough from the in-pod daemon's `/_sandbox/events`. Types
 *      come from `@decocms/sandbox/shared`.
 *
 *   3. `event: gone` — synthetic. Studio's upstream daemon fetch returned 404
 *      (sandbox handle missing → operator-evicted on idle TTL). Mapped to
 *      `notFound` which preview.tsx's self-heal flow turns into a SANDBOX_START.
 *
 * `ClaimPhase` is imported as a type-only reference from the canonical
 * server-side definition; `import type` is erased at build time, so the
 * web bundle does not pull in `@kubernetes/client-node` or any of the
 * runner's runtime code.
 */

import {
  createContext,
  useEffect,
  useRef,
  useState,
  type ReactNode,
} from "react";
import { createKeyedContext } from "@/lib/keyed-context";
import { useQueryClient } from "@tanstack/react-query";
import { useProjectContext, useVirtualMCP } from "@/sdk";
import { KEYS, invalidateVirtualMcpQueries } from "@/lib/query-keys";
import { exponentialBackoffWithJitter } from "@decocms/shared/std";

import type {
  ClaimFailureReason,
  ClaimPhase,
} from "@decocms/sandbox/provider/agent-sandbox";

export type { ClaimFailureReason, ClaimPhase };

import type {
  BranchMeta,
  DaemonEventName,
  DaemonEventPayload,
  DaemonStatus,
  LifecycleState,
} from "@decocms/sandbox/shared";
// One definition, shared with the daemon: it decides when to announce a draft
// version, Studio decides when to re-drive the CMS queries. They must agree.
export { isWorkingTreeReadyPhase } from "@decocms/sandbox/shared";
import { isWorkingTreeReadyPhase } from "@decocms/sandbox/shared";

export type { BranchMeta, DaemonStatus, LifecycleState };

export type ChunkHandler = (source: string, data: string) => void;
export type ReloadHandler = () => void;

export interface SandboxEventsValue {
  /**
   * Latest `ClaimPhase` from the lifecycle portion of the stream. Null until
   * the first phase arrives. Stays at `ready`/`failed` after a terminal
   * phase — callers that want to gate UI on "boot in progress" should pair
   * this with their own signal (e.g. SANDBOX_START in flight, previewUrl
   * present).
   */
  phase: ClaimPhase | null;
  /** Daemon's setup pipeline state. Drives retry UI. */
  lifecycle: LifecycleState;
  /** Daemon's operational state (running / paused / error). */
  status: DaemonStatus;
  /** Git metadata (branch, dirty, divergence). `unknown` until the first compute. */
  branch: BranchMeta;
  /** True after a `gone` event — handle gone, reprovision via SANDBOX_START. */
  notFound: boolean;
  /**
   * True once no daemon has answered for `DAEMON_UNREACHABLE_AFTER_MS`: a
   * paused VM, or a rebooted daemon that refuses the sandbox's token. Studio's
   * own `phase` events don't count, since Studio sends them before it reaches
   * the daemon. Cleared by the next daemon event.
   */
  unreachable: boolean;
  scripts: string[];
  activeProcesses: string[];
  getBuffer: (source: string) => string;
  hasData: (source: string) => boolean;
  subscribeChunks: (handler: ChunkHandler) => () => void;
  /** The preview's origin moved or came back — never a file edit. */
  subscribeReload: (handler: ReloadHandler) => () => void;
}

const DEFAULT_VALUE: SandboxEventsValue = {
  phase: null,
  lifecycle: { phase: "idle" },
  status: { state: "running" },
  branch: { kind: "unknown" },
  notFound: false,
  unreachable: false,
  scripts: [],
  activeProcesses: [],
  getBuffer: () => "",
  hasData: () => false,
  subscribeChunks: () => () => {},
  subscribeReload: () => () => {},
};

export const SandboxEventsContext =
  createContext<SandboxEventsValue>(DEFAULT_VALUE);

const BUFFER_BYTES = 16384;

class ChunkBuffer {
  private data = "";
  append(chunk: string) {
    this.data += chunk;
    if (this.data.length > BUFFER_BYTES) {
      this.data = this.data.slice(this.data.length - BUFFER_BYTES);
    }
  }
  get() {
    return this.data;
  }
  clear() {
    this.data = "";
  }
}

/**
 * How long the daemon may stay silent before the sandbox counts as
 * unreachable. Longer than a cold boot (which can pass 90 s), so a sandbox
 * that is still starting is never treated as stuck.
 */
export const DAEMON_UNREACHABLE_AFTER_MS = 150_000;
const UNREACHABLE_CHECK_MS = 5_000;

/**
 * Tracks how long the daemon has been silent across the Studio and direct
 * streams. Only daemon events (and `gone`) count as hearing it: Studio sends
 * `phase` before it ever reaches the daemon, so a paused VM still gets those.
 */
export class DaemonSilence {
  /** Since when no daemon answered; null while one is live. */
  private quietSince: number | null;
  private flagged = false;

  constructor(
    now: number,
    private readonly after: number = DAEMON_UNREACHABLE_AFTER_MS,
  ) {
    // A stream that never hears the daemon counts from the start.
    this.quietSince = now;
  }

  /** The daemon answered. Returns true when this clears an `unreachable`. */
  heard(): boolean {
    this.quietSince = null;
    const was = this.flagged;
    this.flagged = false;
    return was;
  }

  /** A stream dropped; the clock starts unless it already runs. */
  lost(now: number): void {
    this.quietSince ??= now;
  }

  /** Returns true once, when the silence first passes the threshold. */
  check(now: number): boolean {
    if (this.flagged || this.quietSince === null) return false;
    if (now - this.quietSince < this.after) return false;
    this.flagged = true;
    return true;
  }
}

const BASE_RECONNECT_DELAY_MS = 1_000;
const MAX_RECONNECT_DELAY_MS = 30_000;
const DIRECT_EVENTS_PROBE_TIMEOUT_MS = 3_000;
/** From a `.deco/` write's `file-changed` to a Deno site's preview reload. */
const DENO_BLOCKS_RELOAD_MS = 1_500;

const DAEMON_EVENT_TYPES: readonly DaemonEventName[] = [
  "lifecycle",
  "status",
  "tasks",
  "scripts",
  "branch",
  "reload",
  "file-changed",
] as const;
// `log` is broadcast separately — same SSE stream, different shape.
const LOG_EVENT = "log" as const;

export function buildDirectDaemonEventsUrl(
  previewUrl: string | null | undefined,
): string | null {
  if (!previewUrl) return null;
  try {
    return new URL("/_sandbox/events", previewUrl).href;
  } catch {
    return null;
  }
}

export function isDirectDaemonEventsGoneStatus(status: number): boolean {
  return status === 404;
}

/** A dev task the daemon runs with Deno (`… && deno task dev`). */
export function isDenoTaskCommand(command: string): boolean {
  return /(?:^|[\s;&|(])deno\s+task\b/.test(command);
}

async function probeDirectDaemonEventsGone(url: string): Promise<boolean> {
  try {
    const response = await fetch(url, {
      headers: { Accept: "text/event-stream" },
      cache: "no-store",
      signal: AbortSignal.timeout(DIRECT_EVENTS_PROBE_TIMEOUT_MS),
    });
    await response.body?.cancel().catch(() => {});
    return isDirectDaemonEventsGoneStatus(response.status);
  } catch {
    return false;
  }
}

const KeyedSandboxEvents = createKeyedContext(SandboxEventsContext);

/** `resetKey` starts the events state over (a thread switch) without
 *  remounting `children`. */
export function SandboxEventsProvider({
  resetKey,
  children,
  ...props
}: SandboxEventsProps & { resetKey: string; children: ReactNode }) {
  return (
    <KeyedSandboxEvents.Host
      source={<SandboxEventsSource key={resetKey} {...props} />}
    >
      {children}
    </KeyedSandboxEvents.Host>
  );
}

function SandboxEventsSource(props: SandboxEventsProps) {
  KeyedSandboxEvents.usePublish(useSandboxEventsValue(props));
  return null;
}

interface SandboxEventsProps {
  virtualMcpId: string | null;
  branch: string | null;
  previewUrl?: string | null;
  /**
   * Open the events stream only when a sandbox exists (or is about to) for
   * this (virtualMcpId, branch). Mounting the provider with `enabled={false}`
   * keeps the idle context available to consumers without connecting — this
   * avoids an endless 404/reconnect loop (and daemon log spam) for branches
   * that never spawn a sandbox, e.g. an ephemeral decopilot run that never
   * touches a VM tool. Defaults to true to preserve prior behavior.
   */
  enabled?: boolean;
}

function useSandboxEventsValue({
  virtualMcpId,
  branch,
  previewUrl = null,
  enabled = true,
}: SandboxEventsProps): SandboxEventsValue {
  const { org } = useProjectContext();
  const queryClient = useQueryClient();

  // Fast Preview renders via the daemon with NO dev server, so the
  // dev-server-gated `.deco/*` reload path below would never fire. Track it (as
  // a ref, so the SSE closure reads the latest without reconnecting) to still
  // fire a reload on a Blocks save. We deliberately do NOT invalidate the
  // decofile query in that mode — the daemon reads `.deco/blocks/*` straight
  // from disk, and a refetch could revert an optimistic edit against a committed
  // `blocks.gen.json`.
  const taskId = useOptionalChatTask()?.taskId ?? null;
  const [phase, setPhase] = useState<ClaimPhase | null>(null);
  const [lifecycle, setLifecycle] = useState<LifecycleState>({ phase: "idle" });
  const [status, setStatus] = useState<DaemonStatus>({ state: "running" });
  const [branchMeta, setBranchMeta] = useState<BranchMeta>({ kind: "unknown" });
  const [notFound, setNotFound] = useState(false);
  const [unreachable, setUnreachable] = useState(false);
  const [scripts, setScripts] = useState<string[]>([]);
  const [activeProcesses, setActiveProcesses] = useState<string[]>([]);
  // Bumped on log chunks so getBuffer/hasData consumers re-render; buffer
  // mutation alone doesn't.
  const [, setLogTick] = useState(0);

  const buffers = useRef(new Map<string, ChunkBuffer>());
  const chunkHandlers = useRef(new Set<ChunkHandler>());
  const reloadHandlers = useRef(new Set<ReloadHandler>());
  const prevPortRef = useRef<number | null>(null);
  const directDaemonEventsUrl = buildDirectDaemonEventsUrl(previewUrl);

  /**
   * Deno/Fresh dev servers don't watch `.deco/blocks/*`, so unlike the Vite
   * runtime they never reload the preview on a Blocks save (#6430 handed that
   * refresh to the dev server). We drive the iframe reload ourselves for Deno:
   * a project set to Deno, or a dev server the sandbox runs with `deno task`
   * (its `tasks` event, read in the stream below), which is how a repo
   * imported without a runtime picked shows it.
   * A dep of the SSE effect below; stable per project (reconnects at most once
   * if the VM metadata resolves after mount).
   */
  const isDenoRuntime =
    useVirtualMCP(virtualMcpId)?.metadata?.runtime?.selected === "deno";

  const getOrCreateBuffer = (source: string) => {
    let buf = buffers.current.get(source);
    if (!buf) {
      buf = new ChunkBuffer();
      buffers.current.set(source, buf);
    }
    return buf;
  };

  // oxlint-disable react/set-state-in-effect
  // The resets below are the first step of the subscription lifecycle (tear
  // down the previous key's state before opening the next stream), not a
  // value derivable during render.
  // oxlint-disable-next-line ban-use-effect/ban-use-effect -- SSE subscription lifecycle requires cleanup on unmount; single EventSource with reconnect logic
  useEffect(() => {
    // Reset on key change so stale data doesn't linger across branches.
    setPhase(null);
    setLifecycle({ phase: "idle" });
    setStatus({ state: "running" });
    setBranchMeta({ kind: "unknown" });
    prevPortRef.current = null;
    setNotFound(false);
    setUnreachable(false);
    setScripts([]);
    setActiveProcesses([]);
    buffers.current.clear();

    if (!virtualMcpId || !branch || !enabled) return;

    const sseUrl = buildSandboxUrl(
      { orgSlug: org.slug, virtualMcpId, branch, threadId: taskId ?? null },
      "events",
    );

    let disposed = false;
    let reconnectAttempt = 0;
    let reconnectTimer: ReturnType<typeof setTimeout> | null = null;
    let liveMetaDebounceTimer: ReturnType<typeof setTimeout> | null = null;
    let decofileDebounceTimer: ReturnType<typeof setTimeout> | null = null;
    let denoReloadTimer: ReturnType<typeof setTimeout> | null = null;
    let studioEs: EventSource | null = null;
    let directEs: EventSource | null = null;
    const silence = new DaemonSilence(Date.now());
    /** A daemon event (or `gone`): the sandbox answered. */
    const heardDaemon = () => {
      if (silence.heard()) setUnreachable(false);
    };
    const lostDaemon = () => silence.lost(Date.now());
    const unreachableTimer = setInterval(() => {
      if (!disposed && silence.check(Date.now())) setUnreachable(true);
    }, UNREACHABLE_CHECK_MS);
    // Tracks the dev-server lifecycle so we can invalidate the CMS queries once
    // it comes up (switching them from the committed `.deco/*.gen.json` snapshot
    // to the live `/.decofile` + `/live/_meta` routes).
    let prevLifecyclePhase: LifecycleState["phase"] | null = null;
    // The dev server runs on Deno, by its task's command (see `isDenoRuntime`).
    let devServerOnDeno = false;

    /**
     * Re-read the schema, after a pause: the dev server needs a moment to
     * rebuild before `/live/_meta` answers with the new one, and rapid
     * successive writes reset the wait.
     */
    const scheduleLiveMetaInvalidate = () => {
      if (liveMetaDebounceTimer) clearTimeout(liveMetaDebounceTimer);
      liveMetaDebounceTimer = setTimeout(() => {
        liveMetaDebounceTimer = null;
        void queryClient.invalidateQueries({
          queryKey: KEYS.liveMeta(org.slug, virtualMcpId, branch),
        });
      }, 1_000);
    };

    /**
     * Reload a Deno site's preview once its runtime has the write. deco reads
     * `.deco/blocks` with its own watcher (300 ms after the last change, then
     * a re-read and a hash of the whole decofile); a reload that lands first
     * renders the old content, and nothing reloads it again.
     */
    const scheduleDenoReload = () => {
      if (denoReloadTimer) clearTimeout(denoReloadTimer);
      denoReloadTimer = setTimeout(() => {
        denoReloadTimer = null;
        for (const fn of reloadHandlers.current) {
          try {
            fn();
          } catch {
            // swallow
          }
        }
      }, DENO_BLOCKS_RELOAD_MS);
    };

    const handleClaimPhase = (e: MessageEvent) => {
      try {
        const next = JSON.parse(e.data) as ClaimPhase;
        setPhase(next);
        // A fresh non-terminal phase means the lifecycle is making progress
        // again — clear notFound from a prior `gone` so the self-heal UI
        // settles back into the booting overlay, and treat it as a healthy
        // connection so the reconnect backoff resets.
        if (next.kind !== "failed") {
          setNotFound(false);
          reconnectAttempt = 0;
        }
        if (next.kind === "ready") {
          connectDirectDaemonEvents();
        }
      } catch (err) {
        console.warn("[vm-events] bad phase payload", err);
      }
    };

    const handleGone = () => {
      heardDaemon();
      // The sandbox is gone (idle-evicted, SANDBOX_DELETE'd, or its pod terminated
      // and studio has stopped finding the handle). Everything we've cached is
      // about to be stale, so reset.
      setNotFound(true);
      setPhase(null);
      setLifecycle({ phase: "idle" });
      setStatus({ state: "running" });
      setBranchMeta({ kind: "unknown" });
      setScripts([]);
      setActiveProcesses([]);
      buffers.current.clear();
    };

    const handleLog = (e: MessageEvent) => {
      heardDaemon();
      try {
        const data = JSON.parse(e.data) as { source: string; data: string };
        if (typeof data.data !== "string") return;
        // Real daemon output → the sandbox is alive; reset reconnect backoff.
        reconnectAttempt = 0;
        // xterm.js reads bare `\n` as "cursor down, keep column" — normalize.
        const normalized = data.data.replace(/\r?\n/g, "\r\n");
        getOrCreateBuffer(data.source).append(normalized);
        for (const fn of chunkHandlers.current) {
          try {
            fn(data.source, normalized);
          } catch {
            // swallow
          }
        }
        setLogTick((t) => t + 1);
      } catch {
        // ignore parse errors
      }
    };

    const handleDaemonEvent = (e: MessageEvent) => {
      heardDaemon();
      const name = e.type as DaemonEventName;
      try {
        const payload = JSON.parse(e.data);
        // Any daemon event proves the sandbox is reachable; reset backoff.
        reconnectAttempt = 0;
        switch (name) {
          case "lifecycle": {
            const lp = payload as DaemonEventPayload<"lifecycle">;
            setLifecycle(lp.state);
            const cacheKeyForBranch = `${org.slug}/${virtualMcpId}/${branch}`;
            // Working tree just landed (see isWorkingTreeReadyPhase). Re-drive
            // the two things Fast Preview needs but that nothing else retries:
            // the decofile — whose cold-start read 502s while the repo is still
            // cloning and is never retried — and the entity, which carries
            // `previewUrl` in `sandboxMap` behind a 60s staleTime. Without this
            // both stay stale until `running` below, stranding Fast Preview
            // behind the very install it exists to skip.
            if (
              isWorkingTreeReadyPhase(lp.state.phase) &&
              !(
                prevLifecyclePhase &&
                isWorkingTreeReadyPhase(prevLifecyclePhase)
              )
            ) {
              invalidateVirtualMcpQueries(queryClient, org.id);
              // Only when the decofile never loaded (the 502 case) — a
              // populated cache can hold an optimistic block edit a refetch
              // would revert, the same hazard the post-write path guards.
              const decofileKey = KEYS.decofile(cacheKeyForBranch);
              if (queryClient.getQueryData(decofileKey) === undefined) {
                void queryClient.invalidateQueries({ queryKey: decofileKey });
              }
            }
            // Dev server just came up: swap the CMS queries off the committed
            // `.deco/*.gen.json` snapshot and onto the live routes. This is the
            // trigger they rely on (they're enabled as soon as the daemon is up,
            // so the `enabled` flip no longer does it) — see use-decofile /
            // use-live-meta.
            if (
              lp.state.phase === "running" &&
              prevLifecyclePhase !== "running"
            ) {
              // The claim response can resolve before the pod finishes writing
              // `previewUrl` into the entity's `sandboxMap` (60s staleTime on
              // the collection-item query). Without this, `previewUrl` stays
              // null in the sandbox lifecycle context and the CMS/Content
              // panels never mount on a cold-start open — only a hard refresh
              // re-fetches the entity and picks it up.
              invalidateVirtualMcpQueries(queryClient, org.id);
              void queryClient.invalidateQueries({
                queryKey: KEYS.decofile(cacheKeyForBranch),
              });
              // After a render: an immediate refetch runs the pre-`running` queryFn.
              scheduleLiveMetaInvalidate();
            }
            prevLifecyclePhase = lp.state.phase;
            // Detect dev server port change (running phase carries port);
            // reload iframe so it picks up the new backend.
            const newPort = lp.state.phase === "running" ? lp.state.port : null;
            const prev = prevPortRef.current;
            prevPortRef.current = newPort;
            if (prev !== null && newPort !== null && prev !== newPort) {
              for (const fn of reloadHandlers.current) {
                try {
                  fn();
                } catch {
                  // swallow
                }
              }
            }
            return;
          }
          case "status":
            setStatus(payload as DaemonEventPayload<"status">);
            return;
          case "tasks": {
            const tp = payload as DaemonEventPayload<"tasks">;
            devServerOnDeno = tp.active.some((j) =>
              isDenoTaskCommand(j.command),
            );
            // Map active task `logName`s to the activeProcesses array so the
            // UI's Run/Restart button can render against running script tabs.
            const active = tp.active
              .map((j) => j.logName ?? "")
              .filter(Boolean);
            setActiveProcesses(active);
            return;
          }
          case "scripts":
            setScripts((payload as DaemonEventPayload<"scripts">).scripts);
            return;
          case "branch": {
            const meta = (payload as DaemonEventPayload<"branch">).meta;
            if (import.meta.env.DEV) {
              try {
                if (localStorage.getItem("DEBUG_SAVE_CHANGES") === "1") {
                  console.log("[github-header] branch SSE event", meta);
                }
              } catch {
                // ignore
              }
            }
            setBranchMeta(meta);
            return;
          }
          case "reload":
            for (const fn of reloadHandlers.current) {
              try {
                fn();
              } catch {
                // swallow
              }
            }
            return;
          case "file-changed": {
            const { path: filePath } =
              payload as DaemonEventPayload<"file-changed">;
            const cacheKey = `${org.slug}/${virtualMcpId}/${branch}`;
            // `/.deco/` matches packages whose path isn't the repo root.
            const isDecoFile =
              filePath.startsWith(".deco/") || filePath.includes("/.deco/");
            if (isDecoFile) {
              // Act only when the dev server is running: this stream never
              // opens for a CMS session. Otherwise
              // (crashed/paused — committed-snapshot editing) `blocks.gen.json`
              // is a stale build artifact the dev server can't regenerate, so
              // invalidating + refetching it would overwrite the optimistic
              // cache update from useSaveBlock/useDeleteBlock and the edit would
              // visibly revert; leave the optimistic cache as the source of
              // truth until the lifecycle→running transition re-invalidates.
              const devServerRunning = prevLifecyclePhase === "running";
              if (!devServerRunning) return;
              // `.deco/meta.gen.json` IS the schema, not a block: a rebuild
              // that regenerates it means the form the CMS holds is older
              // than the site — an app installed into this branch is exactly
              // that case. Its own timer, so a block write right after does
              // not cancel it.
              if (filePath.endsWith(".deco/meta.gen.json")) {
                scheduleLiveMetaInvalidate();
              }
              // Debounce decofile invalidation for the same reason as the
              // schema: writing a `.deco/` block emits `file-changed`, but the
              // dev server needs a moment to rebuild before `/.decofile`
              // reflects the write. Refetching immediately re-reads the stale
              // pre-rebuild config and clobbers the optimistic cache update from
              // useSaveBlock — so a freshly added page variant briefly appears,
              // then vanishes until a manual reload. Waiting lets the rebuild
              // land first.
              if (decofileDebounceTimer) clearTimeout(decofileDebounceTimer);
              decofileDebounceTimer = setTimeout(() => {
                decofileDebounceTimer = null;
                void queryClient.invalidateQueries({
                  queryKey: KEYS.decofile(cacheKey),
                });
              }, 500);
              // Deno-only: the dev server won't refresh the preview itself.
              if (isDenoRuntime || devServerOnDeno) scheduleDenoReload();
            } else {
              scheduleLiveMetaInvalidate();
            }
            return;
          }
        }
      } catch {
        // ignore parse errors
      }
    };

    function connectStudioEvents() {
      if (disposed) return;

      const candidate = new EventSource(sseUrl);
      studioEs = candidate;

      // NOTE: deliberately do NOT reset `reconnectAttempt` here. A connection
      // that opens, immediately receives `gone` (handle evicted), and closes
      // still fires `onopen` — resetting on open made that case tight-loop at
      // the 1s floor forever. The backoff is reset only once real daemon
      // data/phase progress arrives (see handleLog/handleDaemonEvent/
      // handleClaimPhase), so repeated `gone`-only reconnects ramp toward the
      // 30s cap instead of hammering.
      candidate.onopen = () => {};

      candidate.onerror = () => {
        if (studioEs !== candidate) return;
        // The browser may reconnect on its own (CONNECTING); either way the
        // daemon is not reaching us through this stream right now.
        lostDaemon();
        if (candidate.readyState !== EventSource.CLOSED) return;
        scheduleReconnect("studio");
      };

      candidate.addEventListener("phase", handleClaimPhase);
      candidate.addEventListener("gone", handleGone);
      candidate.addEventListener(LOG_EVENT, handleLog);
      for (const type of DAEMON_EVENT_TYPES) {
        candidate.addEventListener(type, handleDaemonEvent);
      }
    }

    function connectDirectDaemonEvents() {
      if (disposed || !directDaemonEventsUrl || directEs) return;

      const candidate = new EventSource(directDaemonEventsUrl);
      directEs = candidate;
      let opened = false;

      candidate.onopen = () => {
        if (disposed || directEs !== candidate) return;
        opened = true;
        reconnectAttempt = 0;
        const previousStudio = studioEs;
        studioEs = null;
        previousStudio?.close();
      };

      candidate.onerror = () => {
        if (directEs !== candidate) return;
        if (candidate.readyState !== EventSource.CLOSED) return;
        void handleDirectDaemonEventsClosed(candidate, opened);
      };

      candidate.addEventListener(LOG_EVENT, handleLog);
      for (const type of DAEMON_EVENT_TYPES) {
        candidate.addEventListener(type, handleDaemonEvent);
      }
    }

    async function handleDirectDaemonEventsClosed(
      candidate: EventSource,
      opened: boolean,
    ) {
      const gone = directDaemonEventsUrl
        ? await probeDirectDaemonEventsGone(directDaemonEventsUrl)
        : false;
      if (disposed || directEs !== candidate) return;

      candidate.close();
      directEs = null;
      lostDaemon();

      if (gone) {
        handleGone();
        if (!studioEs) connectStudioEvents();
        return;
      }

      if (opened) {
        scheduleReconnect("direct");
      }
      // If direct never opened, leave the Studio stream alive as fallback.
    }

    function scheduleReconnect(target: "studio" | "direct") {
      if (disposed || reconnectTimer) return;

      const delay = exponentialBackoffWithJitter(
        MAX_RECONNECT_DELAY_MS,
        BASE_RECONNECT_DELAY_MS,
        reconnectAttempt,
        2,
        0,
      );
      reconnectAttempt++;

      reconnectTimer = setTimeout(() => {
        reconnectTimer = null;
        if (disposed) return;
        if (target === "direct") {
          directEs?.close();
          directEs = null;
          connectDirectDaemonEvents();
          return;
        }
        studioEs?.close();
        studioEs = null;
        connectStudioEvents();
      }, delay);
    }

    connectStudioEvents();

    return () => {
      disposed = true;
      clearInterval(unreachableTimer);
      studioEs?.close();
      directEs?.close();
      if (reconnectTimer) clearTimeout(reconnectTimer);
      if (liveMetaDebounceTimer) clearTimeout(liveMetaDebounceTimer);
      if (decofileDebounceTimer) clearTimeout(decofileDebounceTimer);
      if (denoReloadTimer) clearTimeout(denoReloadTimer);
    };
  }, [
    virtualMcpId,
    branch,
    org.slug,
    org.id,
    enabled,
    taskId,
    directDaemonEventsUrl,
    queryClient,
    isDenoRuntime,
  ]);
  // oxlint-enable react/set-state-in-effect

  const value: SandboxEventsValue = {
    phase,
    lifecycle,
    status,
    branch: branchMeta,
    notFound,
    unreachable,
    scripts,
    activeProcesses,
    getBuffer: (source: string) => buffers.current.get(source)?.get() ?? "",
    hasData: (source: string) =>
      (buffers.current.get(source)?.get().length ?? 0) > 0,
    subscribeChunks: (handler: ChunkHandler) => {
      chunkHandlers.current.add(handler);
      return () => {
        chunkHandlers.current.delete(handler);
      };
    },
    subscribeReload: (handler: ReloadHandler) => {
      reloadHandlers.current.add(handler);
      return () => {
        reloadHandlers.current.delete(handler);
      };
    },
  };

  return value;
}
