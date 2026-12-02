import type { CanonicalColumnKey } from "@decocms/shared/task-board";
import {
  closestCorners,
  pointerWithin,
  type CollisionDetection,
} from "@dnd-kit/core";
import {
  AlertCircle,
  AlertOctagon,
  Archive,
  ArrowNarrowDown,
  ArrowNarrowUp,
  CheckCircle,
  Circle,
  ClipboardCheck,
  Equal,
  Eye,
  Lightbulb02,
  Loading02,
  PackageCheck,
  PlusCircle,
  Settings01,
  Shield01,
  ShieldTick,
  UserCheck01,
} from "@untitledui/icons";
import { Bug } from "lucide-react";
import type { StudioToolOutput as ToolOutput } from "@decocms/shared/tools/tool-io";
import {
  CANONICAL_COLUMN_KEYS,
  DEFAULT_TAG_COLOR,
} from "@decocms/shared/task-board";
import { isResolvedRunFailure } from "@decocms/shared/entities";
import type { ComponentType } from "react";
import type { TranslationKey } from "@/i18n/use-t.ts";

export {
  DEFAULT_TASK_TYPE,
  SUPER_AGENT_ASSIGNEE_ID,
  nextTagColor,
} from "@decocms/shared/task-board";

export type TaskBoardItem = ToolOutput<"TASK_BOARD_ITEM_LIST">["items"][number];
export type TaskBoardItemStatus = TaskBoardItem["status"];
export type TaskBoardItemPriority = TaskBoardItem["priority"];
export type TaskBoardItemType = NonNullable<TaskBoardItem["type"]>;
export type TaskBoardItemThread = TaskBoardItem["threads"][number];
export type TaskBoardItemTag = TaskBoardItem["tags"][number];
export type TaskBoardItemPr =
  ToolOutput<"TASK_BOARD_ITEM_PRS_GET">["prs"][number];

/**
 * An infrastructure retry is not news. Each one wrote its own
 * `In Progress → In Progress` activity ("scheduled retry 1 of 1 — error"), so a
 * card that burned its budget read as a wall of retry chatter with the actual
 * story buried in it. The retry is still counted — the terminal
 * `activityRetriesExhausted` line ("moved to Backlog after N failed retries") is
 * the part a person acts on, and it survives this filter.
 */
export function isFeedWorthyActivity(a: {
  action: string;
  data?: Record<string, unknown> | null;
}): boolean {
  return !(a.action === "status_changed" && typeof a.data?.retry === "number");
}

/**
 * The same noise from the other side: every retry spawns a fresh thread, and
 * each one rendered its own card, so three attempts meant three near-identical
 * "Retried" cards stacked above the one that matters.
 *
 * `superseded` means a NEWER attempt replaced this one, so a superseded thread
 * can never be the newest — the live (or last) run always survives this filter,
 * and with it the link to a transcript.
 */
export function isLiveAttempt(thread: {
  failureKind?: string | null;
}): boolean {
  return thread.failureKind !== "superseded";
}

/** Org tag, as returned by TAGS_LIST/TAGS_CREATE (same shape a task's `tags`
 *  snapshot is drawn from). */
export type OrgTag = ToolOutput<"TAGS_LIST">["tags"][number];

/**
 * A task is "blocked" when one of its agent threads is waiting on human input
 * (`requires_action` — the agent called `user_ask` or needs an approval).
 */
export function isTaskBlocked(item: TaskBoardItem): boolean {
  return item.threads.some((t) => t.status === "requires_action");
}

/**
 * A task the automation gave up on: parked In Review with no assignee.
 *
 * Every automatic path except the auto-merge retry requires the Super Agent as
 * assignee, so this card is waiting on a person — but it renders exactly like
 * one still waiting on its reviewers. The hand-off reason is on the timeline
 * (`assignee_changed`); the badge is what makes it findable at all.
 */
export function isTaskHandedToHuman(item: TaskBoardItem): boolean {
  return item.status === "in_review" && !item.assigneeId;
}

/**
 * Whether a card is stopped waiting on a person — the one state that colours
 * the whole card.
 *
 * This is `isTaskBlocked` alone, deliberately. `isTaskHandedToHuman` used to
 * colour a card too, but it is only `in_review && !assigneeId`, which cannot
 * tell a deliberate hand-off from a card nobody ever assigned — so every
 * unowned card in the In Review lane came out coloured, which says nothing the
 * lane header doesn't. An unowned card is already legible without a colour:
 * the footer gives every card an assignee slot, and an empty one is the signal.
 *
 * Reserving the colour for `requires_action` keeps it meaning exactly one
 * thing: an agent asked a question and is waiting for the answer.
 */
export function cardNeedsAttention(item: TaskBoardItem): boolean {
  return isTaskBlocked(item);
}

/**
 * Whether a card rides the board's critical swimlane: work that can't wait, so
 * it never sits among polish. High priority is not enough; that well is for
 * urgent work. Settled cards never qualify.
 */
export function isCriticalTask(item: TaskBoardItem): boolean {
  if (item.status === "done" || item.status === "archived") return false;
  return (
    item.priority === "urgent" ||
    item.type === "security" ||
    isTaskBlocked(item) ||
    agentRunState(item) === "failed"
  );
}

/** dnd-kit id prefix for a lane's critical well, so an empty one takes a drop. */
export const CRITICAL_DROPPABLE_PREFIX = "critical:";

/** Lanes with no Critical well: settled work is not ranked by urgency. */
export function hasCriticalWell(status: string): boolean {
  return status !== "done" && status !== "archived";
}

/**
 * The swimlane a drop puts a card in, or null to leave its priority alone.
 *
 * Within a lane, the well or card under the pointer decides. A lane change
 * only moves wells when dropped on a Critical well itself: dropping among
 * another lane's cards (or on a collapsed lane) keeps the card in its own
 * well, so moving work along never rewrites its priority by accident.
 *
 * Over one of the dragged cards themselves, the group stays in the well the
 * preview already put the grabbed card (`dragged[0]`) in. Reading that card as "another lane's card" would
 * take it back out of a Critical well it was just previewed into, under the
 * pointer again, and the drag would flip between the two wells forever.
 */
export function dropSwimlane({
  overId,
  itemOf,
  fromStatus,
  toStatus,
  dragged = [],
}: {
  overId: string | number | undefined;
  /** A card as the board shows it, preview included. */
  itemOf: (cardId: string) => TaskBoardItem | undefined;
  /** The lane the card is saved in. */
  fromStatus: string;
  toStatus: string;
  /** The ids of the cards being dragged, the grabbed card first. */
  dragged?: readonly string[];
}): "critical" | "improvements" | null {
  if (overId === undefined || !hasCriticalWell(toStatus)) return null;
  const id = String(overId);
  if (id.startsWith(CRITICAL_DROPPABLE_PREFIX)) return "critical";
  if (dragged.includes(id)) {
    const card = itemOf(dragged[0]!);
    if (card && isCriticalTask(card)) return "critical";
    return fromStatus === toStatus ? "improvements" : null;
  }
  if (fromStatus !== toStatus) return null;
  if (id.startsWith(LANE_DROPPABLE_PREFIX)) return "improvements";
  const card = itemOf(id);
  if (!card) return null;
  return isCriticalTask(card) ? "critical" : "improvements";
}

/**
 * The priority a card needs to land in `swimlane`, or null when it already
 * belongs there. Leaving Critical only lowers a card that priority alone kept
 * there; a security or blocked card stays critical whatever its priority.
 */
export function swimlanePriority(
  item: TaskBoardItem,
  swimlane: "critical" | "improvements",
): TaskBoardItemPriority | null {
  const critical = isCriticalTask(item);
  if (swimlane === "critical") return critical ? null : "urgent";
  if (!critical) return null;
  return isCriticalTask({ ...item, priority: "high" }) ? null : "high";
}

/**
 * Status-icon classes for a task card/row. A task waiting on input pulses in
 * `warning` — same token as its "Needs input" badge, so a stalled task doesn't
 * look like it's still progressing.
 */
export function statusIconClassName(item: TaskBoardItem): string {
  return item.status === "in_progress" && isTaskBlocked(item)
    ? "text-warning animate-pulse"
    : laneVisual(item.status).iconClassName;
}

/**
 * Whether any agent on this task is working, or died trying — the whole of what
 * a card says about run state, as a single glyph.
 *
 * `"running"` wins over `"failed"` so a visibly working card never reads broken.
 * A failure that is settled history (`isResolvedRunFailure`) returns null, else
 * re-running a card would leave it permanently red.
 */
export function agentRunState(
  item: TaskBoardItem,
): "running" | "failed" | null {
  if (item.threads.some((t) => t.status === "in_progress")) return "running";
  const failed = item.threads.some(
    (t) => t.status === "failed" && !isResolvedRunFailure(t.failureKind),
  );
  return failed ? "failed" : null;
}

/**
 * `sortOrder` a dragged card should take to land right before `beforeId`
 * within `laneItems` (or at the end when `beforeId` is null) — the midpoint
 * of its new neighbors, so reordering never needs to touch other rows.
 */
export function insertSortOrder(
  laneItems: TaskBoardItem[],
  beforeId: string | null,
  draggedId: string,
): number {
  const draggedIndex = laneItems.findIndex((i) => i.id === draggedId);
  // Hovering the dragged card's own row reports itself as `beforeId` — treat
  // that as its current successor (a no-op), not "not found", which the
  // lookup below over `filtered` would otherwise read as "insert at the end".
  const resolvedBeforeId =
    beforeId === draggedId
      ? (laneItems[draggedIndex + 1]?.id ?? null)
      : beforeId;
  const filtered = laneItems.filter((i) => i.id !== draggedId);
  const beforeIndex = resolvedBeforeId
    ? filtered.findIndex((i) => i.id === resolvedBeforeId)
    : -1;
  const insertIndex = beforeIndex === -1 ? filtered.length : beforeIndex;
  const prev = filtered[insertIndex - 1];
  const next = filtered[insertIndex];
  if (prev && next) return (prev.sortOrder + next.sortOrder) / 2;
  if (prev) return prev.sortOrder + 1;
  if (next) return next.sortOrder - 1;
  return 0;
}

/**
 * `sortOrder` for each card in a run dropped together at `slot`, preserving the
 * input order. Lanes sort ASCENDING, so the run walks backwards from the slot —
 * the last card gets `slot` and earlier ones sit just before it. Getting the
 * direction wrong silently reverses the group, which is why this is a function
 * with a test rather than an expression at the call site.
 */
export function runSortOrders(slot: number, count: number): number[] {
  return Array.from({ length: count }, (_, i) => slot - (count - 1 - i) * 1e-4);
}

/** Shape of an org member as returned by `useMembers()`, trimmed to the fields used here. */
export type Member = {
  userId: string;
  user?: {
    name?: string | null;
    email?: string | null;
    image?: string | null;
  };
};

/**
 * Lanes that don't earn a board column by default — they sit collapsed under
 * "Hidden columns" until shown. They stay in `CANONICAL_COLUMN_KEYS`, so "Move
 * to", drag targets and status validation still know about them.
 */
export const HIDDEN_STATUSES: CanonicalColumnKey[] = ["archived"];

/** Keyed by the board's lanes. Exhaustive on purpose: adding a lane is a
 *  compile error here. A card's status arrives as a plain string, which is
 *  what `laneVisual` and `laneHeader` are for. */
export const STATUS_CONFIG: Record<
  CanonicalColumnKey,
  { labelKey: TranslationKey; icon: typeof Circle; iconClassName: string }
> = {
  triage: {
    labelKey: "taskBoard.config.statusBacklog",
    icon: AlertCircle,
    iconClassName: "text-muted-foreground",
  },
  todo: {
    labelKey: "taskBoard.config.statusTodo",
    icon: Circle,
    iconClassName: "text-muted-foreground",
  },
  in_progress: {
    labelKey: "taskBoard.config.statusInProgress",
    icon: Loading02,
    iconClassName: "text-primary",
  },
  in_review: {
    labelKey: "taskBoard.config.statusInReview",
    icon: Eye,
    iconClassName: "text-warning",
  },
  qa: {
    labelKey: "taskBoard.config.statusQa",
    icon: ClipboardCheck,
    iconClassName: "text-warning",
  },
  customer_approval: {
    labelKey: "taskBoard.config.statusCustomerApproval",
    icon: UserCheck01,
    iconClassName: "text-warning",
  },
  ready_for_deployment: {
    labelKey: "taskBoard.config.statusReadyForDeployment",
    icon: PackageCheck,
    iconClassName: "text-success",
  },
  post_deploy_validation: {
    labelKey: "taskBoard.config.statusPostDeployValidation",
    icon: ShieldTick,
    iconClassName: "text-warning",
  },
  done: {
    labelKey: "taskBoard.config.statusDone",
    icon: CheckCircle,
    iconClassName: "text-success",
  },
  archived: {
    labelKey: "taskBoard.config.statusArchived",
    icon: Archive,
    iconClassName: "text-muted-foreground",
  },
};

/** What a lane looks like, for a status we may not recognise. */
type LaneVisual = {
  icon: typeof Circle;
  iconClassName: string;
};

/** Neutral stand-in for a status this bundle does not know — a card written by
 *  a server one lane ahead of the client it is talking to. */
const UNKNOWN_LANE: LaneVisual = {
  icon: Circle,
  iconClassName: "text-muted-foreground",
};

/** Widened on purpose. `STATUS_CONFIG` is exhaustive over the board's lanes —
 *  that is what makes adding one a compile error — but a card's status is a
 *  plain string on the wire, and indexing the closed Record would let the
 *  compiler believe every lookup hits. */
const LANE_VISUALS: Record<string, LaneVisual> = STATUS_CONFIG;

export function laneVisual(status: string): LaneVisual {
  return LANE_VISUALS[status] ?? UNKNOWN_LANE;
}

/**
 * How a lane reads: the translated name of one of the board's lanes and its
 * icon. A status this bundle does not know is named by its raw key and drawn
 * neutral rather than hidden — the card is still the org's card.
 */
export function laneHeader(
  status: string,
  t: (key: TranslationKey) => string,
): { label: string; visual: LaneVisual } {
  const known = STATUS_CONFIG[status as keyof typeof STATUS_CONFIG];
  return {
    label: known ? t(known.labelKey) : status,
    visual: laneVisual(status),
  };
}

export const TASK_TYPES: TaskBoardItemType[] = [
  "bug",
  "feature",
  "chore",
  "spike",
  "security",
];

/** The props both icon sets on this board agree on. */
type TaskTypeIconComponent = ComponentType<{
  size?: number;
  className?: string;
  "aria-label"?: string;
}>;

/** A card's kind, as one glyph in the footer. The name is in the tooltip. */
export const TASK_TYPE_CONFIG: Record<
  TaskBoardItemType,
  {
    labelKey: TranslationKey;
    icon: TaskTypeIconComponent;
    iconClassName: string;
  }
> = {
  bug: {
    labelKey: "taskBoard.config.typeBug",
    icon: Bug,
    iconClassName: "text-destructive",
  },
  feature: {
    labelKey: "taskBoard.config.typeFeature",
    icon: PlusCircle,
    iconClassName: "text-success",
  },
  // Grey on purpose: `chore` is the DEFAULT type, so it lands on every card
  // nobody classified. A colour there would be on most of the board, saying
  // nothing — the one type worth NOT painting is the one you get for free.
  chore: {
    labelKey: "taskBoard.config.typeChore",
    icon: Settings01,
    iconClassName: "text-muted-foreground",
  },
  spike: {
    labelKey: "taskBoard.config.typeSpike",
    icon: Lightbulb02,
    iconClassName: "text-brand-yellow",
  },
  // Purple, vacated by spike: security can't take amber without reading as the
  // High priority arrow two glyphs to its right, and red is the bug's.
  security: {
    labelKey: "taskBoard.config.typeSecurity",
    icon: Shield01,
    iconClassName: "text-project-purple",
  },
};

/** Whether a lane is drawn as a column: this person's override, else the
 *  default (`HIDDEN_STATUSES`). */
export function isLaneShown(
  status: string,
  /** Comes out of localStorage, so it can hold a dead lane. */
  overrides: Readonly<Record<string, boolean>>,
): boolean {
  return (
    overrides[status] ??
    !(HIDDEN_STATUSES as readonly string[]).includes(status)
  );
}

/** Lanes drawn as columns vs. the "Hidden columns" drawer. */
export function laneVisibility(overrides: Readonly<Record<string, boolean>>): {
  lanes: CanonicalColumnKey[];
  hidden: CanonicalColumnKey[];
} {
  return {
    lanes: CANONICAL_COLUMN_KEYS.filter((s) => isLaneShown(s, overrides)),
    hidden: CANONICAL_COLUMN_KEYS.filter((s) => !isLaneShown(s, overrides)),
  };
}

/** Width of a collapsed lane: room for its icon, vertical label and count. */
const COLLAPSED_LANE_WIDTH = 44;

/**
 * The board grid's column tracks. Open lanes SHARE the width instead of each
 * taking a fixed 300px: `minmax(280px, 1fr)` fills the panel when there is
 * room and falls back to scrolling once every lane is at its minimum. 280px,
 * not less — below it a card's footer runs out of room and its icons start
 * overlapping instead of wrapping. A collapsed lane takes a fixed strip, and
 * the hidden-lanes tail needs its own track or the grid wraps it onto a
 * second row.
 */
export function boardGridColumns({
  lanes,
  collapsed,
  hasHiddenTail,
}: {
  lanes: readonly string[];
  /** `string[]`: it comes out of localStorage, which can hold a dead lane. */
  collapsed: readonly string[];
  hasHiddenTail: boolean;
}): string {
  const tracks: string[] = lanes.map((lane) =>
    collapsed.includes(lane)
      ? `${COLLAPSED_LANE_WIDTH}px`
      : "minmax(280px, 1fr)",
  );
  if (hasHiddenTail) tracks.push("280px");
  return tracks.join(" ");
}

/** dnd-kit id prefix for a lane's own droppable — the empty space below the
 *  last card. Anything else `over` reports is a card id. */
export const LANE_DROPPABLE_PREFIX = "lane:";

/**
 * The board's drop target: whatever the pointer is inside, else the closest
 * corners among the droppables in the pointer's column, else the closest
 * corners. `closestCorners` alone can't pick an empty lane: its droppable runs
 * the lane's full height, so its bottom corners are far from any dragged card
 * and a card in the next lane always measures closer. The column check covers a
 * pointer over a lane's header or swimlane label, which sit above its wells,
 * and still lands next to that lane's top card or Critical well. The keyboard
 * sensor has no pointer, so it keeps the corner distance.
 */
export const boardCollisions: CollisionDetection = (args) => {
  const within = pointerWithin(args);
  if (within.length > 0) return within;
  const pointer = args.pointerCoordinates;
  const column = pointer
    ? args.droppableContainers.filter((container) => {
        const rect = args.droppableRects.get(container.id);
        return (
          rect !== undefined &&
          pointer.x >= rect.left &&
          pointer.x <= rect.right
        );
      })
    : [];
  return closestCorners(
    column.length > 0 ? { ...args, droppableContainers: column } : args,
  );
};

/** True for one of the board's columns — the only place a drop may land. */
function isColumnKey(status: string): status is CanonicalColumnKey {
  return (CANONICAL_COLUMN_KEYS as readonly string[]).includes(status);
}

/**
 * Where a drag currently sits, or null when it sits nowhere it may land.
 *
 * Two ways to be over a lane — its own droppable, or a card in it — and one
 * rule over both: the landing has to be one of the board's columns, else the
 * server rejects the write and the drop only looks like it worked until the
 * list refetches.
 */
export function dropLane({
  overId,
  statusOf,
}: {
  overId: string | number | undefined;
  /** A card's lane, by card id. */
  statusOf: (cardId: string) => string | undefined;
}): CanonicalColumnKey | null {
  if (overId === undefined) return null;
  const id = String(overId);
  const prefix = [LANE_DROPPABLE_PREFIX, CRITICAL_DROPPABLE_PREFIX].find((p) =>
    id.startsWith(p),
  );
  const status = prefix ? id.slice(prefix.length) : statusOf(id);
  return status !== undefined && isColumnKey(status) ? status : null;
}

/** Whole days from `iso` to `now`; a clock running ahead of the server is 0. */
export function daysSince(iso: string, now: number): number {
  return Math.max(0, Math.floor((now - Date.parse(iso)) / 86_400_000));
}

export const PRIORITIES: TaskBoardItemPriority[] = [
  "none",
  "low",
  "medium",
  "high",
  "urgent",
];

export const PRIORITY_CONFIG: Record<
  TaskBoardItemPriority,
  {
    labelKey: TranslationKey;
    flagClassName: string;
    dotClassName: string;
    /** The card footer's single priority glyph — direction reads as rank the
     *  way Jira's does, so it needs no legend. */
    icon: typeof Circle;
    iconClassName: string;
  }
> = {
  none: {
    labelKey: "taskBoard.config.priorityNone",
    flagClassName: "text-muted-foreground",
    dotClassName: "border border-muted-foreground/50",
    icon: Equal,
    iconClassName: "text-muted-foreground/40",
  },
  low: {
    labelKey: "taskBoard.config.priorityLow",
    flagClassName: "text-muted-foreground",
    dotClassName: "bg-muted-foreground/40",
    icon: ArrowNarrowDown,
    iconClassName: "text-muted-foreground",
  },
  medium: {
    labelKey: "taskBoard.config.priorityMedium",
    flagClassName: "text-project-blue",
    dotClassName: "bg-project-blue",
    icon: Equal,
    iconClassName: "text-project-blue",
  },
  high: {
    labelKey: "taskBoard.config.priorityHigh",
    flagClassName: "text-warning",
    dotClassName: "bg-warning",
    icon: ArrowNarrowUp,
    iconClassName: "text-warning",
  },
  urgent: {
    labelKey: "taskBoard.config.priorityUrgent",
    flagClassName: "text-destructive",
    dotClassName: "bg-destructive",
    icon: AlertOctagon,
    iconClassName: "text-destructive",
  },
};

/**
 * How soon a due date is, or null when it is far enough out that a card should
 * not spend a line on it.
 *
 * A board card is a glance, and a date three weeks away answers a question
 * nobody is asking while it is on screen; the list view and the dialog still
 * show every date. `soon` deliberately includes today.
 */
export function dueDateUrgency(
  iso: string,
  now: number = Date.now(),
): "overdue" | "soon" | null {
  const due = new Date(iso).getTime();
  if (Number.isNaN(due)) return null;
  if (due < now) return "overdue";
  return due - now <= DUE_SOON_DAYS * 86_400_000 ? "soon" : null;
}

/** How far ahead a due date still counts as worth a card's ink. */
const DUE_SOON_DAYS = 3;

/** A tag's colour: arbitrary hex off `organization_tags.color`, damped by the theme's `--user-color-strength` so a vivid hex doesn't shout on a dark surface. */
export function tagDotColor(color: string | null | undefined): string {
  const hex = color ?? DEFAULT_TAG_COLOR;
  return `color-mix(in oklab, ${hex} var(--user-color-strength), transparent)`;
}
