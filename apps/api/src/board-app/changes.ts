/**
 * The board's live events for a page that can't hold Studio's event stream
 * (`/api/:org/watch`) open: each of its calls waits here for the next ones.
 *
 * Every server hears every organization's events (event-bus/sse-hub.ts). From
 * its first page on, a server keeps the latest, so what happens between two
 * calls isn't lost, whichever servers answer them.
 */
import { DECOPILOT_EVENTS } from "@decocms/shared/sdk";
import type {
  BoardAppChanges,
  BoardAppCursor,
} from "@decocms/shared/task-board-app";
import { boardEventForViewer, resolveCardFilter } from "@/core/project-scope";
import { requireOrganization, type StudioContext } from "@/core/studio-context";
import { ALL_ORGS, type SSEEvent, sseHub } from "@/event-bus";

/** A host may give up on a call after 20 seconds. */
const WAIT_MS = 15_000;
/** An agent at work changes cards several times in a row: those go together. */
const GATHER_MS = 1_000;

const KEPT_EVENTS = 1_000;
const KEPT_MS = 60_000;
/** How far apart two servers may hear one event, by their own clocks. */
const OVERLAP_MS = 2_000;

interface KeptEvent {
  at: number;
  organizationId: string;
  event: SSEEvent;
}

const kept: KeptEvent[] = [];
/** Every event from here on is in `kept`. */
let keptSince = Number.POSITIVE_INFINITY;
const waiting = new Set<{ organizationId: string; wake: () => void }>();

/** False when this server has no room for one more listener. */
function startKeeping(): boolean {
  if (Number.isFinite(keptSince)) return true;
  const listener = sseHub.add({
    id: crypto.randomUUID(),
    organizationId: ALL_ORGS,
    typePatterns: ["task-board.*", DECOPILOT_EVENTS.THREAD_STATUS],
    push: keep,
  });
  if (!listener) return false;
  keptSince = Date.now();
  return true;
}

function keep(event: SSEEvent, organizationId: string): void {
  const at = Date.now();
  kept.push({ at, organizationId, event });
  while (kept.length > KEPT_EVENTS || (kept[0] && kept[0].at < at - KEPT_MS)) {
    const dropped = kept.shift();
    if (dropped) keptSince = dropped.at + 1;
  }
  for (const waiter of waiting) {
    if (waiter.organizationId === organizationId) waiter.wake();
  }
}

/** The events of an organization later than a moment, oldest first. */
const keptAfter = (organizationId: string, moment: number) =>
  kept
    .filter(
      (entry) => entry.organizationId === organizationId && entry.at > moment,
    )
    .map((entry) => entry.event);

/**
 * Where a page that has just read the board starts to listen. An event that is
 * not in the overlap here may be on the next server, so `seen` goes back twice
 * as far: an old change sent again would undo a later one.
 */
export function boardCursor(organizationId: string): BoardAppCursor {
  startKeeping();
  const at = Date.now();
  const recent = keptAfter(organizationId, at - 2 * OVERLAP_MS);
  return { at, seen: recent.map((event) => event.id) };
}

function nextEvent(
  organizationId: string,
  ms: number,
  signal: AbortSignal | undefined,
): Promise<void> {
  return new Promise((resolve) => {
    const wake = () => {
      clearTimeout(timer);
      signal?.removeEventListener("abort", wake);
      waiting.delete(waiter);
      resolve();
    };
    const waiter = { organizationId, wake };
    const timer = setTimeout(wake, ms);
    signal?.addEventListener("abort", wake, { once: true });
    waiting.add(waiter);
  });
}

/**
 * What changed after `cursor` on the board the caller sees: at once when
 * something already did, or when it does, or after `WAIT_MS` without.
 */
export async function waitForBoardChanges(
  ctx: StudioContext,
  cursor: BoardAppCursor,
  signal?: AbortSignal,
): Promise<Omit<BoardAppChanges, "images">> {
  const organizationId = requireOrganization(ctx).id;
  if (!startKeeping()) throw new Error("Live changes are unavailable");
  const isVisible = await resolveCardFilter(ctx);
  const read = new Set(cursor.seen);
  /** The last of each kind about each subject. */
  const changes = new Map<string, SSEEvent>();
  let end = Date.now() + WAIT_MS;

  for (;;) {
    const next = boardCursor(organizationId);
    if (cursor.at < keptSince) {
      return { cursor: next, missed: true, events: [] };
    }
    const fresh = keptAfter(organizationId, cursor.at - OVERLAP_MS).filter(
      (event) => !read.has(event.id),
    );
    for (const event of fresh) {
      read.add(event.id);
      const change = await changeForViewer(ctx, isVisible, event);
      if (!change) continue;
      const key = `${change.type} ${change.subject}`;
      changes.delete(key);
      changes.set(key, change);
      // The removal of a card that the viewer may never have seen can wait.
      if (change.type === event.type) {
        end = Math.min(end, Date.now() + GATHER_MS);
      }
    }
    const left = end - Date.now();
    if (left <= 0 || signal?.aborted) {
      const events = [...changes.values()].map(({ type, subject, data }) => ({
        type,
        subject,
        data,
      }));
      return { cursor: next, missed: false, events };
    }
    if (fresh.length === 0) await nextEvent(organizationId, left, signal);
  }
}

async function changeForViewer(
  ctx: StudioContext,
  isVisible: Awaited<ReturnType<typeof resolveCardFilter>>,
  event: SSEEvent,
): Promise<SSEEvent | null> {
  if (event.type !== DECOPILOT_EVENTS.THREAD_STATUS) {
    return isVisible ? boardEventForViewer(isVisible, event) : event;
  }
  // The stream sends the status of every chat. A board has the runs of its cards.
  const organizationId = requireOrganization(ctx).id;
  const { taskBoard } = ctx.storage;
  const ids = await taskBoard.linkedTaskIds(
    event.subject ?? "",
    organizationId,
  );
  if (ids.length === 0) return null;
  if (isVisible) {
    const cards = await taskBoard.list(organizationId, { ids });
    if (!cards.some(isVisible)) return null;
  }
  const { status } = event.data as { status: string };
  return { ...event, data: { status } };
}
