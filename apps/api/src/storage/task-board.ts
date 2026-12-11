/**
 * Task Board Storage Implementation
 *
 * Handles CRUD operations for org-scoped task board items, plus the
 * many-to-many link between a task and the agent threads run for it.
 */

import { readRepositoryMetadata } from "./repository-metadata";
import { sql, type Kysely } from "kysely";
import { type RepoRef, splitOwnerName } from "@decocms/shared/git-providers";
import {
  IMPLEMENTER_SYSTEM_KEY,
  LINKED_CHATS_SYSTEM_KEY,
} from "../automations/builtin";
import {
  type ChannelOrigin,
  ChannelOriginSchema,
  CONVERSATION_EPIC_KEY_PREFIX,
  parseConversationEpicKey,
} from "../channel-dispatch/conversation-card";
import { isBoardRunThread } from "../tools/task-board/task-run-context";
import {
  assertValidAssignee,
  isOrgMember,
} from "../tools/task-board/validate-assignee";
import { createAutomationsStorage } from "./automations";
import type {
  Database,
  TaskBoardActivity,
  TaskBoardActivityAction,
  TaskBoardItem,
  TaskBoardItemPriority,
  TaskBoardItemPrRef,
  TaskBoardItemStatus,
  TaskBoardItemTagRef,
  TaskBoardItemType,
  TaskBoardItemThreadRef,
} from "./types";
import { generatePrefixedId } from "@decocms/shared/utils/generate-id";
import {
  type TaskBoardHarnessId,
  DEFAULT_TASK_TYPE,
  isReportsTask,
  isReviewerThreadTitle,
  LANES,
} from "@decocms/shared/task-board";
import {
  type ReviewCycleActivity,
  REVIEWER_KINDS,
  reviewCycleVerdicts,
  statusEnteredAt,
  SUPER_AGENT_ASSIGNEE_ID,
  type TaskCommentAudience,
} from "@decocms/shared/task-board";
import { RESOLVED_RUN_FAILURE_KINDS } from "@decocms/shared/entities";
import { NOTIFICATION_TYPES } from "@decocms/shared/notification-types";
import type { NotificationType } from "@decocms/shared/notification-types";
import { notify } from "../notifications/notify";
import { isFrozenDemoCard } from "./demo-board";
import { escapeLikePattern } from "./threads";

/** Activity actions that also earn an inbox row and an email. */
const NOTIFIED_ACTIONS = new Set<string>(NOTIFICATION_TYPES);

/** A card's move into another lane, as logged. */
export interface BoardMove {
  activityId: string;
  taskBoardItemId: string;
  to: string;
}

let boardMoveListener: ((move: BoardMove) => Promise<void>) | null = null;

/** Hear every lane move this process logs, after its row is written. Set at
 *  boot by the board transition triggers; never awaited by the write, so a
 *  slow or failing listener costs the move nothing. */
export function setBoardMoveListener(
  listener: ((move: BoardMove) => Promise<void>) | null,
): void {
  boardMoveListener = listener;
}

function announceBoardMoves(
  rows: {
    id: string;
    taskBoardItemId: string;
    action: string;
    data?: Record<string, unknown>;
  }[],
): void {
  const listener = boardMoveListener;
  if (!listener) return;
  for (const row of rows) {
    const to = row.data?.to;
    if (row.action !== "status_changed" || typeof to !== "string") continue;
    if (row.data?.from === to) continue;
    listener({
      activityId: row.id,
      taskBoardItemId: row.taskBoardItemId,
      to,
    }).catch((err) =>
      console.error("[task-board] board move listener failed", err),
    );
  }
}

function notifiedType(action: string): NotificationType | null {
  return NOTIFIED_ACTIONS.has(action) ? (action as NotificationType) : null;
}

/** One comment on a task, as the tools return it. `parentId` null = thread root;
 *  `resolved` only means anything on a root. */
export interface TaskBoardComment {
  id: string;
  taskBoardItemId: string;
  parentId: string | null;
  authorId: string;
  /** The agent run that wrote it, or, on a person's comment, the run it
   *  started or spoke to; null otherwise. It is what tells one agent's
   *  comments from another's — every agent comment shares the same synthetic
   *  author id. */
  threadId: string | null;
  audience: TaskCommentAudience;
  body: string;
  resolved: boolean;
  createdAt: string;
  updatedAt: string;
}

/** A diagnostic finding the org deleted from its board. The import skips these
 *  keys, so the finding stays gone until it's restored. */
export interface DismissedFinding {
  externalKey: string;
  dismissedBy: string;
  dismissedAt: string;
}

/** What `resolveFinding` did to one card. */
export interface FindingResolution {
  outcome: "closed" | "noted" | "skipped" | "not_found";
  /** An earlier call with the same run id already resolved the card, and
   *  `outcome` is that call's. This call wrote nothing. */
  replayed: boolean;
  /** The card as this call left it, for the realtime push. Null when the call
   *  wrote nothing: a miss, a skip, or a replay. */
  item: TaskBoardItem | null;
}

function commentFromDbRow(row: {
  id: string;
  task_board_item_id: string;
  parent_id: string | null;
  author_id: string;
  thread_id: string | null;
  audience: TaskCommentAudience;
  body: string;
  resolved: boolean;
  created_at: Date | string;
  updated_at: Date | string;
}): TaskBoardComment {
  const iso = (v: Date | string) => (v instanceof Date ? v.toISOString() : v);
  return {
    id: row.id,
    taskBoardItemId: row.task_board_item_id,
    parentId: row.parent_id,
    authorId: row.author_id,
    threadId: row.thread_id,
    audience: row.audience,
    body: row.body,
    resolved: row.resolved,
    createdAt: iso(row.created_at),
    updatedAt: iso(row.updated_at),
  };
}

/** Text of a folded/persisted text part payload (`{ type: "text", text }`). */
/** Actions that describe editing prose, where a burst of saves is one edit.
 *  A repeat inside the window moves the existing entry instead of adding one. */
export const COALESCED_ACTIONS = new Set<TaskBoardActivityAction>([
  "description_changed",
  "title_changed",
]);
const ACTIVITY_COALESCE_WINDOW_MS = 10 * 60_000;

function extractPartText(payload: unknown): string | null {
  if (payload && typeof payload === "object" && !Array.isArray(payload)) {
    const text = (payload as { text?: unknown }).text;
    if (typeof text === "string" && text.trim()) return text.trim();
  }
  return null;
}

/** The lanes a review cycle may span: the agent reviewer runs while the card
 *  is In Review, and an In Progress card with a cycle is one whose cycle
 *  opened before reviews moved into In Review. Moving to any OTHER lane ends
 *  the cycle — see `update()`. */
const REVIEW_PHASE_LANES = new Set<string>(["in_progress", "in_review"]);

/** Thread run statuses that mean the run is over (not running / not paused on a
 *  user_ask). `requires_action` and `in_progress` are deliberately excluded. */
export const TERMINAL_THREAD_STATUSES = new Set([
  "completed",
  "failed",
  "expired",
]);

/**
 * A card created against a repository. `repository_id` is the binding and
 * `repo` its legacy `owner/name` label (migration 204), so a card carrying
 * only the id is repo-backed too — read as repo-less, its run went to QA,
 * past the sweeper that finds a PR opened inside the sandbox by its branch.
 *
 * A Super Agent card whose used thread has a repository bound counts too: the
 * run can bind it on the thread alone (the org's only repo, or `TASK_ADD_REPO`),
 * leaving both columns empty. Only the Super Agent's, because the sweeper
 * settles no other card.
 */
export function isRepoBacked(item: {
  repo?: string | null;
  repositoryId?: string | null;
  assigneeId?: string | null;
  threads?: { hasMessages: boolean; hasPreview?: boolean }[];
}): boolean {
  if (item.repo != null || item.repositoryId != null) return true;
  return (
    item.assigneeId === SUPER_AGENT_ASSIGNEE_ID &&
    (item.threads ?? []).some((t) => t.hasMessages && t.hasPreview)
  );
}

/**
 * Should a task advance to In Review now that a thread finished? True iff it's
 * In Progress, has at least one thread that was actually used, and every such
 * thread's run has reached a terminal status. Repo-backed tasks advance here
 * too: the PR-open hook moves them earlier (mid-run, real-time) when it fires,
 * but thread-finish is the backstop so a task doesn't sit in In Progress forever
 * when PR detection misses (shell alias, script wrapper, or a PR opened by any
 * other means). RANK keeps this from moving a card backward, and a re-prompt
 * reopens it. Pure — unit-tested.
 *
 * Message-less threads are ignored entirely. Clicking "New chat" persists the
 * thread row before anything is typed, and `ThreadStorage.create` defaults
 * `status` to "completed" — so an empty chat someone opened next to a card is
 * born terminal and indistinguishable *by status* from a finished run. Counting
 * one would advance a card whose work nobody ever started; a card whose only
 * thread is empty has effectively no thread at all.
 */
export function shouldAdvanceToReview(
  item: {
    status: string;
    repo?: string | null;
    repositoryId?: string | null;
    assigneeId?: string | null;
    threads: {
      status: string | null;
      hasMessages: boolean;
      hasPreview?: boolean;
    }[];
  },
  /** Whether a PR is linked — a repo-backed task needs one to advance on finish. */
  hasPr = false,
): boolean {
  if (item.status !== "in_progress") return false;
  const used = item.threads.filter((t) => t.hasMessages);
  if (used.length === 0) return false;
  // A repo-backed task reaches review only once a PR is linked; one that finishes without one is left to the review sweeper (`settleFinishedRunsWithoutPr`), which finds its PR by branch or hands it to a person. Non-repo tasks advance on finish.
  if (isRepoBacked(item) && !hasPr) return false;
  if (
    !used.every(
      (t) => t.status !== null && TERMINAL_THREAD_STATUSES.has(t.status),
    )
  ) {
    return false;
  }
  // Terminal is not the same as done. `failed` and `expired` are terminal too,
  // and treating them as a finished run is how eight cards whose sandboxes never
  // came up landed in the reviewers' lane with no PR and no work done — In
  // Review means "there is something to review". So require at least one run
  // that actually completed; a card whose runs only failed is handled by the
  // retry/park path (`reactToFailedTaskRun`), not by this advance.
  //
  // Checked across ALL used threads, not just the newest: an earlier failure
  // followed by a successful re-run must still advance.
  return used.some((t) => t.status === "completed");
}

/** True when the thread has a repo bound (`metadata.repository.url`) — mirrors
 *  the web `agentHasClonableSource`, inlined to avoid importing web code. */
function threadHasClonableRepo(metadata: unknown): boolean {
  const meta =
    typeof metadata === "string"
      ? (() => {
          try {
            return JSON.parse(metadata) as unknown;
          } catch {
            return null;
          }
        })()
      : metadata;
  if (!meta || typeof meta !== "object") return false;
  const url = readRepositoryMetadata(meta)?.repository?.url;
  return typeof url === "string" && url.length > 0;
}

/**
 * A summed `numeric` as a number, or `null` when there is nothing to report.
 *
 * `pg` hands `numeric` back as a string to protect precision, and SUM over no
 * rows is SQL NULL. Both must stay distinguishable from a real 0: "this run
 * recorded no usage" and "this run was free" are different facts, and rendering
 * the first as `$0.00` would claim a cost we never measured.
 */
function parseCostUsd(value: unknown): number | null {
  if (value === null || value === undefined) return null;
  const n = typeof value === "number" ? value : Number(value);
  return Number.isFinite(n) ? n : null;
}

/** The newer of two nullable timestamps, as ISO. Both are the thread's own
 *  heartbeat columns, so at least `updated_at` is always set. */
function newestIso(
  updatedAt: Date | string,
  lastProgressAt: Date | string | null,
): string {
  const ms = (v: Date | string) =>
    v instanceof Date ? v.getTime() : new Date(v).getTime();
  const a = ms(updatedAt);
  const b =
    lastProgressAt === null ? Number.NEGATIVE_INFINITY : ms(lastProgressAt);
  return new Date(Math.max(a, b)).toISOString();
}

/** Lanes a merged PR can leave a card on, and therefore where the merged-tag
 *  sweep has to look. `archived` is deliberately absent: a card that far along
 *  is history, and tagging it moves nothing. */
const TAGGABLE_MERGED_STATUSES: string[] = [LANES.shipped, LANES.done];

/** The id of the comment that opens a board run's thread: one per run. */
export function runRootCommentId(threadId: string): string {
  return `cmt_run_${threadId}`;
}

/** A channel conversation a card belongs to. */
export interface ItemConversation {
  connectionId: string;
  conversationId: string;
}

/** Far past the three nesting levels the board allows. */
const CONVERSATION_PATH_MAX_DEPTH = 32;

/** One card's conversations: its epic key's, then its origin's. */
function conversationsOfRow(
  key: string | null,
  origin: unknown,
): (ItemConversation | null)[] {
  const found: (ItemConversation | null)[] = [];
  if (key?.startsWith(CONVERSATION_EPIC_KEY_PREFIX)) {
    const epic = parseConversationEpicKey(key);
    found.push(
      epic ? { connectionId: epic.conn, conversationId: epic.conv } : null,
    );
  }
  if (origin !== null && origin !== undefined) {
    const parsed = ChannelOriginSchema.safeParse(origin);
    found.push(
      parsed.success
        ? { connectionId: parsed.data.conn, conversationId: parsed.data.conv }
        : null,
    );
  }
  return found;
}

export class TaskBoardStorage {
  constructor(private db: Kysely<Database>) {}

  /**
   * Run `fn` in a transaction, reusing an enclosing one when this storage was
   * built over a `Transaction` — the import route does exactly that
   * (`new TaskBoardStorage(trx)`), and Kysely throws on a nested
   * `.transaction()`. An enclosing transaction already provides the atomicity
   * and single snapshot every caller here wants.
   */
  private inTransaction<T>(
    fn: (db: Kysely<Database>) => Promise<T>,
  ): Promise<T> {
    return this.db.isTransaction
      ? fn(this.db)
      : this.db.transaction().execute(fn);
  }

  async list(
    organizationId: string,
    filter: {
      /** Only the cards filed directly under this one. */
      parentId?: string;
      /** Only cards in one of these lanes. */
      statuses?: readonly TaskBoardItemStatus[];
    } = {},
  ): Promise<TaskBoardItem[]> {
    let query = this.db
      .selectFrom("task_board_items")
      .selectAll()
      .where("organization_id", "=", organizationId)
      // Dismissed findings are off the board; `getById` still resolves them.
      .where("dismissed_at", "is", null)
      // So is a Jira run's anchor: the issue lives in Jira, the item only
      // carries the run.
      .where("source", "is", null);
    if (filter.parentId !== undefined) {
      query = query.where("parent_id", "=", filter.parentId);
    }
    if (filter.statuses !== undefined) {
      if (filter.statuses.length === 0) return [];
      query = query.where("status", "in", filter.statuses);
    }
    const rows = await query.orderBy("sort_order", "asc").execute();

    const items = rows.map((row) => this.itemFromDbRow(row));
    await this.attachRefs(items, organizationId);
    return items;
  }

  /** The reports cards the org dismissed. Off the board, and still what a new
   *  finding must not come back as (the import's duplicate check). */
  async listDismissed(organizationId: string): Promise<TaskBoardItem[]> {
    const rows = await this.db
      .selectFrom("task_board_items")
      .selectAll()
      .where("organization_id", "=", organizationId)
      .where("dismissed_at", "is not", null)
      .where("source", "is", null)
      .orderBy("dismissed_at", "desc")
      .execute();
    return rows.map((row) => this.itemFromDbRow(row));
  }

  /**
   * Title search for the command palette, ordered most-recent-first.
   *
   * Deliberately NOT a parameter on `list()`: that one returns the whole board
   * unpaginated and fires stall recovery as a side effect of the read, which is
   * exactly wrong for a keystroke-driven query. Refs are not attached — the
   * palette needs a title and an id, and hydrating threads/tags/PRs per
   * keystroke would be pure waste.
   */
  async searchByTitle(
    organizationId: string,
    search: string,
    limit: number,
  ): Promise<TaskBoardItem[]> {
    const rows = await this.db
      .selectFrom("task_board_items")
      .selectAll()
      .where("organization_id", "=", organizationId)
      .where("dismissed_at", "is", null)
      // A Jira run's anchor is not a card, so it is not a search result either.
      .where("source", "is", null)
      .where("title", "ilike", `%${escapeLikePattern(search)}%`)
      .orderBy("updated_at", "desc")
      .limit(limit)
      .execute();

    return rows.map((row) => this.itemFromDbRow(row));
  }

  async getById(
    id: string,
    organizationId: string,
  ): Promise<TaskBoardItem | null> {
    const row = await this.db
      .selectFrom("task_board_items")
      .selectAll()
      .where("id", "=", id)
      .where("organization_id", "=", organizationId)
      .executeTakeFirst();

    if (!row) return null;
    const item = this.itemFromDbRow(row);
    await this.attachRefs([item], organizationId);
    return item;
  }

  async create(params: {
    harnessId?: TaskBoardHarnessId;
    organizationId: string;
    title: string;
    description?: string | null;
    status?: string;
    priority?: TaskBoardItemPriority;
    type?: TaskBoardItemType;
    assigneeId?: string | null;
    assignedBy?: string | null;
    /** `owner/name` of the repo (site) this task pertains to. */
    repo?: string | null;
    /** The first-class repository the card was written against, when known. */
    repositoryId?: string | null;
    /** The project the card belongs to; the caller checks it is this org's. */
    virtualMcpId?: string | null;
    /** The sprint the card is planned into; absent = backlog. */
    sprintId?: string | null;
    /** The epic or card to file this one under; see `assertParentAllowed`. */
    parentId?: string | null;
    isEpic?: boolean;
    dueDate?: string | null;
    /** Sender-minted finding identity — see task-board-import. */
    externalKey?: string | null;
    /** Link to the card's issue in the tracker it came from. */
    externalUrl?: string | null;
    /** `jira` hides the card from the board: it anchors a run, it is not work
     *  the board shows. */
    source?: "jira" | null;
    tagIds?: string[];
    by: string;
  }): Promise<TaskBoardItem> {
    const id = generatePrefixedId("board");
    const now = new Date().toISOString();
    const status = params.status ?? "triage";

    // New cards land at the top of their lane — one below the current lowest
    // sort_order (ascending order), matching the prior created_at-desc feel.
    // Computed as a subquery inside the INSERT itself (rather than a separate
    // SELECT beforehand plus an app-side -1) so two concurrent creates in the
    // same lane race for, at most, a single round trip instead of two — the
    // previous SELECT-then-INSERT left a full network round trip open for
    // another create to land on the same sort_order.
    const insert = (db: Kysely<Database>) =>
      db
        .insertInto("task_board_items")
        .values({
          id,
          organization_id: params.organizationId,
          title: params.title,
          description: params.description ?? null,
          status,
          priority: params.priority ?? "medium",
          type: params.type ?? DEFAULT_TASK_TYPE,
          assignee_id: params.assigneeId ?? null,
          assigned_by: params.assignedBy ?? null,
          harness_id: params.harnessId ?? "claude-code",
          repo: params.repo ?? null,
          repository_id: params.repositoryId ?? null,
          virtual_mcp_id: params.virtualMcpId ?? null,
          sprint_id: params.sprintId ?? null,
          parent_id: params.parentId ?? null,
          is_epic: params.isEpic ?? false,
          due_date: params.dueDate ?? null,
          external_key: params.externalKey ?? null,
          external_url: params.externalUrl ?? null,
          source: params.source ?? null,
          sort_order: sql<number>`(
          select coalesce(min(sort_order), 0) - 1
          from task_board_items
          where organization_id = ${params.organizationId}
          and status = ${status}
        )`,
          key_seq: sql<number>`(
          select coalesce(max(key_seq), 0) + 1
          from task_board_items
          where organization_id = ${params.organizationId}
        )`,
          created_by: params.by,
          created_at: now,
          updated_by: params.by,
          updated_at: now,
        })
        .returningAll()
        .executeTakeFirstOrThrow();

    const row = await this.inTransaction(async (trx) => {
      // Serialize this org's key allocation: `max(key_seq) + 1` is a read the
      // next create must not interleave with. Held to commit, then released.
      await sql`select pg_advisory_xact_lock(hashtext(${`task-board-key-seq:${params.organizationId}`})::bigint)`.execute(
        trx,
      );
      if (params.parentId) {
        await assertParentAllowed(trx, {
          organizationId: params.organizationId,
          childId: null,
          childIsEpic: params.isEpic ?? false,
          parentId: params.parentId,
        });
      }
      const created = await insert(trx);
      if (params.tagIds?.length) {
        const tags = await trx
          .selectFrom("organization_tags")
          .select("id")
          .where("organization_id", "=", params.organizationId)
          .where("id", "in", params.tagIds)
          .execute();
        if (tags.length !== new Set(params.tagIds).size)
          throw new Error("Invalid task tags");
        await trx
          .insertInto("task_board_item_tags")
          .values(
            tags.map(({ id }) => ({
              task_board_item_id: created.id,
              id,
              created_by: params.by,
              created_at: now,
            })),
          )
          .execute();
      }
      return created;
    });

    // Freshly created — no linked threads yet, and in its first lane since now.
    const item = this.itemFromDbRow(row);
    return { ...item, statusSince: item.createdAt };
  }

  async update(
    id: string,
    organizationId: string,
    data: {
      harnessId?: TaskBoardHarnessId;
      title?: string;
      description?: string | null;
      status?: string;
      priority?: TaskBoardItemPriority;
      type?: TaskBoardItemType;
      assigneeId?: string | null;
      assignedBy?: string | null;
      repo?: string | null;
      repositoryId?: string | null;
      virtualMcpId?: string | null;
      sprintId?: string | null;
      dueDate?: string | null;
      externalUrl?: string | null;
      previewRoutes?: string[] | null;
      sortOrder?: number;
      /** See `applyHierarchy` for the rules. */
      parentId?: string | null;
      isEpic?: boolean;
    },
    by: string,
  ): Promise<TaskBoardItem> {
    const hierarchyChange =
      data.parentId !== undefined || data.isEpic !== undefined;
    const row = hierarchyChange
      ? await this.inTransaction(async (trx) => {
          const hierarchy = await applyHierarchy(trx, id, organizationId, {
            parentId: data.parentId,
            isEpic: data.isEpic,
          });
          return this.writeUpdate(trx, id, organizationId, data, hierarchy, by);
        })
      : await this.writeUpdate(this.db, id, organizationId, data, {}, by);

    const item = this.itemFromDbRow(row);
    await this.attachRefs([item], organizationId);
    return item;
  }

  private writeUpdate(
    db: Kysely<Database>,
    id: string,
    organizationId: string,
    data: Parameters<TaskBoardStorage["update"]>[2],
    hierarchy: { parent_id?: string | null; is_epic?: boolean },
    by: string,
  ) {
    return db
      .updateTable("task_board_items")
      .set({
        ...hierarchy,
        ...(data.harnessId !== undefined ? { harness_id: data.harnessId } : {}),
        ...(data.title !== undefined ? { title: data.title } : {}),
        ...(data.description !== undefined
          ? { description: data.description }
          : {}),
        ...(data.status !== undefined ? { status: data.status } : {}),
        ...(data.priority !== undefined ? { priority: data.priority } : {}),
        ...(data.type !== undefined ? { type: data.type } : {}),
        ...(data.assigneeId !== undefined
          ? { assignee_id: data.assigneeId }
          : {}),
        ...(data.assignedBy !== undefined
          ? { assigned_by: data.assignedBy }
          : {}),
        ...(data.repo !== undefined ? { repo: data.repo } : {}),
        ...(data.repositoryId !== undefined
          ? { repository_id: data.repositoryId }
          : {}),
        ...(data.virtualMcpId !== undefined
          ? { virtual_mcp_id: data.virtualMcpId }
          : {}),
        ...(data.sprintId !== undefined ? { sprint_id: data.sprintId } : {}),
        ...(data.dueDate !== undefined ? { due_date: data.dueDate } : {}),
        ...(data.externalUrl !== undefined
          ? { external_url: data.externalUrl }
          : {}),
        ...(data.previewRoutes !== undefined
          ? { preview_routes: JSON.stringify(data.previewRoutes) }
          : {}),
        // A lane change without an explicit slot lands on top, like a create.
        ...(data.sortOrder !== undefined
          ? { sort_order: data.sortOrder }
          : data.status !== undefined
            ? {
                sort_order: sql<number>`case when status = ${data.status} then sort_order else (
                  select coalesce(min(lane.sort_order), 0) - 1
                  from task_board_items lane
                  where lane.organization_id = ${organizationId}
                  and lane.status = ${data.status}
                ) end`,
              }
            : {}),
        // Any move OUT of the two lanes a review can span closes the cycle.
        // Done here rather than at the call sites so it covers every one of
        // them — the ship paths, a human dragging a card back to Backlog, the
        // archive — present and future. Leaving a cycle open on a shipped card
        // would keep it in the sweeper's work list forever.
        ...(data.status !== undefined && !REVIEW_PHASE_LANES.has(data.status)
          ? { review_cycle_started_at: null }
          : {}),
        updated_by: by,
        updated_at: new Date().toISOString(),
      })
      .where("id", "=", id)
      .where("organization_id", "=", organizationId)
      .returningAll()
      .executeTakeFirstOrThrow();
  }

  /** Ids of the cards filed directly under `id`. */
  async childIds(id: string, organizationId: string): Promise<string[]> {
    const rows = await this.db
      .selectFrom("task_board_items")
      .select("id")
      .where("organization_id", "=", organizationId)
      .where("parent_id", "=", id)
      .execute();
    return rows.map((row) => row.id);
  }

  /**
   * Remove a task board item and its join rows.
   *
   * A reports-pushed card is DISMISSED rather than deleted: the row stays with
   * `dismissed_at` set, off the board, and the next diagnostic import skips its
   * `external_key` instead of re-creating the card. A hard delete would
   * silently undo itself on the next scan — the import matches only OPEN items
   * by key, and a deleted row matches nothing. Keeping the row also keeps the
   * card's comments, activity and threads, so a restore brings back the same
   * card.
   *
   * The predicate is `isReportsTask`, NOT "has an external_key": an imported
   * item may omit its key.
   *
   * User-created cards are deleted outright.
   */
  /** Returns false when the id isn't in this org — a no-op, not a delete. */
  async delete(
    id: string,
    organizationId: string,
    by: string,
  ): Promise<boolean> {
    return this.inTransaction(async (trx) => {
      const row = await trx
        .selectFrom("task_board_items")
        .select(["created_by"])
        .where("id", "=", id)
        .where("organization_id", "=", organizationId)
        .executeTakeFirst();
      if (!row) return false;
      if (isReportsTask({ createdBy: row.created_by })) {
        await trx
          .updateTable("task_board_items")
          .set({ dismissed_at: new Date().toISOString(), updated_by: by })
          .where("id", "=", id)
          .where("organization_id", "=", organizationId)
          // Already dismissed — keep the first dismissal's who/when.
          .where("dismissed_at", "is", null)
          .execute();
        // The row stays, so the foreign key won't release its children: do it
        // here, or they would sit under a card nobody can open.
        await trx
          .updateTable("task_board_items")
          .set({ parent_id: null })
          .where("parent_id", "=", id)
          .where("organization_id", "=", organizationId)
          .execute();
        return true;
      }
      await trx
        .deleteFrom("task_board_item_threads")
        .where("task_board_item_id", "=", id)
        .where("organization_id", "=", organizationId)
        .execute();
      await trx
        .deleteFrom("task_board_item_prs")
        .where("task_board_item_id", "=", id)
        .where("organization_id", "=", organizationId)
        .execute();
      // task_board_item_tags cascades from task_board_items.
      await trx
        .deleteFrom("task_board_items")
        .where("id", "=", id)
        .where("organization_id", "=", organizationId)
        .execute();
      return true;
    });
  }

  /**
   * The finding keys the import must skip. Narrowed to the batch's own keys by
   * the caller — an org that has dismissed thousands of findings shouldn't
   * ship them all over the wire on every import.
   */
  async dismissedFindingKeys(
    organizationId: string,
    externalKeys: string[],
  ): Promise<Set<string>> {
    if (externalKeys.length === 0) return new Set();
    const rows = await this.db
      .selectFrom("task_board_items")
      .select(["external_key"])
      .where("organization_id", "=", organizationId)
      .where("external_key", "in", externalKeys)
      .where("dismissed_at", "is not", null)
      .execute();
    return new Set(rows.flatMap((r) => r.external_key ?? []));
  }

  /** The keys among `externalKeys` a card already holds, open or dismissed. */
  async heldFindingKeys(
    organizationId: string,
    externalKeys: string[],
  ): Promise<Set<string>> {
    if (externalKeys.length === 0) return new Set();
    const rows = await this.db
      .selectFrom("task_board_items")
      .select(["external_key"])
      .where("organization_id", "=", organizationId)
      .where("external_key", "in", externalKeys)
      .where((eb) =>
        eb.or([eb("dismissed_at", "is not", null), eb("status", "!=", "done")]),
      )
      .execute();
    return new Set(rows.flatMap((r) => r.external_key ?? []));
  }

  /** Give a card without a key the finding key it turned out to track. A card
   *  that already has a key keeps it. */
  async adoptExternalKey(
    id: string,
    organizationId: string,
    externalKey: string,
  ): Promise<void> {
    await this.db
      .updateTable("task_board_items")
      .set({ external_key: externalKey })
      .where("id", "=", id)
      .where("organization_id", "=", organizationId)
      .where("external_key", "is", null)
      .execute();
  }

  /**
   * The newest card on the board holding `externalKey`, in any lane. The key
   * is not unique (a done finding keeps it while a regression opens a new
   * card), so the newest wins. Dismissed cards and Jira run anchors are off
   * the board and never match. Conversation epics (`channel:` keys) share
   * these semantics: a dismissed or deleted one is not found again.
   */
  async findByExternalKey(
    organizationId: string,
    externalKey: string,
  ): Promise<TaskBoardItem | null> {
    const row = await this.db
      .selectFrom("task_board_items")
      .selectAll()
      .where("organization_id", "=", organizationId)
      .where("external_key", "=", externalKey)
      .where("dismissed_at", "is", null)
      .where("source", "is", null)
      .orderBy("created_at", "desc")
      .orderBy("id", "desc")
      .executeTakeFirst();
    if (!row) return null;
    const item = this.itemFromDbRow(row);
    await this.attachRefs([item], organizationId);
    return item;
  }

  /**
   * The open epic holding `externalKey` and owned by a member, created in the
   * triage lane when the newest card with that key is not one. A board run
   * claims an unowned card and runs a Super Agent one, so neither is reused
   * and the owner may not be the Super Agent; nor is an epic that is done,
   * archived, or owned by someone who has left the org. Concurrent calls for
   * one key wait on an advisory lock, so they all return the same card.
   */
  async ensureEpicByExternalKey(
    organizationId: string,
    params: {
      externalKey: string;
      title: string;
      createdBy: string;
      assigneeId: string;
    },
  ): Promise<TaskBoardItem> {
    if (!params.assigneeId || params.assigneeId === SUPER_AGENT_ASSIGNEE_ID) {
      throw new Error("a keyed epic must be owned by a member");
    }
    await assertValidAssignee(
      { db: this.db },
      organizationId,
      params.assigneeId,
    );
    return this.inTransaction(async (trx) => {
      const lockKey = `task-board-external-key:${organizationId}:${params.externalKey}`;
      await sql`select pg_advisory_xact_lock(hashtext(${lockKey})::bigint)`.execute(
        trx,
      );
      const storage = new TaskBoardStorage(trx);
      const existing = await storage.findByExternalKey(
        organizationId,
        params.externalKey,
      );
      if (
        existing?.isEpic &&
        existing.status !== LANES.done &&
        existing.status !== LANES.archive &&
        existing.assigneeId &&
        existing.assigneeId !== SUPER_AGENT_ASSIGNEE_ID &&
        (await isOrgMember(trx, organizationId, existing.assigneeId))
      ) {
        return existing;
      }
      return storage.create({
        organizationId,
        title: params.title,
        isEpic: true,
        externalKey: params.externalKey,
        assigneeId: params.assigneeId,
        assignedBy: params.createdBy,
        by: params.createdBy,
      });
    });
  }

  /**
   * Record the channel message `cardId` was opened for, once: a card that
   * already holds an origin keeps it. Returns the origin the card holds after
   * the call, or null when the card is not in this org. Dispatcher code only;
   * no tool exposes it.
   */
  async setChannelOrigin(
    organizationId: string,
    cardId: string,
    origin: ChannelOrigin,
  ): Promise<ChannelOrigin | null> {
    const value = JSON.stringify(ChannelOriginSchema.parse(origin));
    await this.db
      .updateTable("task_board_items")
      .set({ channel_origin: value })
      .where("id", "=", cardId)
      .where("organization_id", "=", organizationId)
      .where("channel_origin", "is", null)
      .execute();
    return this.getChannelOrigin(organizationId, cardId);
  }

  /** Where `cardId`'s result goes back to, or null for a card no channel
   *  opened. Never read from the description: that is editable. */
  async getChannelOrigin(
    organizationId: string,
    cardId: string,
  ): Promise<ChannelOrigin | null> {
    const row = await this.db
      .selectFrom("task_board_items")
      .select("channel_origin")
      .where("id", "=", cardId)
      .where("organization_id", "=", organizationId)
      .executeTakeFirst();
    const parsed = ChannelOriginSchema.safeParse(row?.channel_origin);
    return parsed.success ? parsed.data : null;
  }

  /**
   * The channel conversations on each item's path, nearest first: per card,
   * its conversation epic key and its `channel_origin`, then the same for each
   * ancestor. Only items with at least one are keyed. A null entry is one it
   * can't name readably, or a walk cut short (depth cap, cycle, a parent
   * that isn't there): the caller reads both as "not in scope".
   */
  async conversationsOfItems(
    organizationId: string,
    itemIds: readonly string[],
  ): Promise<Map<string, (ItemConversation | null)[]>> {
    const found = new Map<string, (ItemConversation | null)[]>();
    if (itemIds.length === 0) return found;
    // `seen` stops a cycle; the cap stops a chain no nesting rule allows.
    const { rows } = await sql<{
      item_id: string;
      parent_id: string | null;
      external_key: string | null;
      channel_origin: unknown;
      depth: number;
    }>`
      WITH RECURSIVE chain AS (
        SELECT i.id AS item_id, i.parent_id, i.external_key, i.channel_origin,
          0 AS depth, ARRAY[i.id] AS seen
        FROM task_board_items i
        WHERE i.organization_id = ${organizationId}
          AND i.id IN (${sql.join([...itemIds])})
        UNION ALL
        SELECT c.item_id, p.parent_id, p.external_key, p.channel_origin,
          c.depth + 1, c.seen || p.id
        FROM chain c
        JOIN task_board_items p
          ON p.id = c.parent_id AND p.organization_id = ${organizationId}
        WHERE c.depth < ${CONVERSATION_PATH_MAX_DEPTH}
          AND NOT p.id = ANY(c.seen)
      )
      SELECT item_id, parent_id, external_key, channel_origin, depth
      FROM chain ORDER BY item_id, depth
    `.execute(this.db);
    const byItem = new Map<string, typeof rows>();
    for (const r of rows) {
      const chain = byItem.get(r.item_id) ?? [];
      chain.push(r);
      byItem.set(r.item_id, chain);
    }
    for (const [id, chain] of byItem) {
      const path: (ItemConversation | null)[] = chain.flatMap((r) =>
        conversationsOfRow(r.external_key, r.channel_origin),
      );
      // The walk ends at a card with no parent; one that still names a
      // parent was cut short, and what lies above it is unknown.
      if (chain[chain.length - 1]?.parent_id) path.push(null);
      if (path.length > 0) found.set(id, path);
    }
    return found;
  }

  /**
   * The conversation nearest to an item: its own (epic key, then origin),
   * else its closest ancestor's. Null when there is none on its path, or the
   * nearest one isn't readable.
   */
  async nearestConversationOf(
    organizationId: string,
    itemId: string,
  ): Promise<ItemConversation | null> {
    const path = await this.conversationsOfItems(organizationId, [itemId]);
    return path.get(itemId)?.[0] ?? null;
  }

  async listDismissedFindings(
    organizationId: string,
  ): Promise<DismissedFinding[]> {
    const rows = await this.db
      .selectFrom("task_board_items")
      .select(["external_key", "updated_by", "dismissed_at"])
      .where("organization_id", "=", organizationId)
      .where("dismissed_at", "is not", null)
      .orderBy("dismissed_at", "desc")
      .execute();
    return rows.flatMap((r) =>
      r.external_key && r.dismissed_at
        ? [
            {
              externalKey: r.external_key,
              dismissedBy: r.updated_by,
              dismissedAt:
                r.dismissed_at instanceof Date
                  ? r.dismissed_at.toISOString()
                  : r.dismissed_at,
            },
          ]
        : [],
    );
  }

  /**
   * Un-dismiss findings so their cards return to the board and the import
   * refreshes them again. `externalKeys` omitted restores every dismissal for
   * the org. Returns how many cards came back, so a caller can tell
   * "restored 3" from "nothing matched".
   */
  async restoreDismissedFindings(
    organizationId: string,
    externalKeys?: string[],
  ): Promise<number> {
    if (externalKeys && externalKeys.length === 0) return 0;
    let query = this.db
      .updateTable("task_board_items")
      .set({ dismissed_at: null })
      .where("organization_id", "=", organizationId)
      .where("dismissed_at", "is not", null);
    if (externalKeys) {
      query = query.where("external_key", "in", externalKeys);
    }
    const result = await query.executeTakeFirst();
    return Number(result.numUpdatedRows ?? 0n);
  }

  /**
   * Record that the diagnostic check behind a card passes now.
   *
   * The card gets one `finding_resolved` entry per `runId`. A reports-owned
   * card still in triage also moves to done, since nobody has picked it up and
   * the work it describes is no longer needed. Any other card keeps its lane,
   * because whoever started it, or the member who filed it, decides what
   * happens next.
   *
   * For a dismissed card it returns `skipped` and writes nothing. An id
   * outside the org, a hard-deleted card and a Jira run's anchor are all
   * `not_found`.
   *
   * A replayed `runId` writes nothing and returns the first call's outcome.
   * The row lock makes a racing replay wait for the first call's commit, so it
   * then finds that call's entry.
   */
  async resolveFinding(params: {
    id: string;
    organizationId: string;
    url: string;
    runId: string;
  }): Promise<FindingResolution> {
    const { id, organizationId, url, runId } = params;
    const result = await this.inTransaction(async (trx) => {
      const card = await trx
        .selectFrom("task_board_items")
        .select(["status", "created_by", "dismissed_at"])
        .where("id", "=", id)
        .where("organization_id", "=", organizationId)
        .where("source", "is", null)
        .forUpdate()
        .executeTakeFirst();
      if (!card) {
        return { outcome: "not_found", replayed: false, wrote: false } as const;
      }
      if (card.dismissed_at) {
        return { outcome: "skipped", replayed: false, wrote: false } as const;
      }

      const prior = await trx
        .selectFrom("task_board_activity")
        .select(["data"])
        .where("task_board_item_id", "=", id)
        .where("action", "=", "finding_resolved")
        .where(sql<string>`data->>'run_id'`, "=", runId)
        .executeTakeFirst();
      if (prior) {
        const outcome = prior.data?.closed === true ? "closed" : "noted";
        return { outcome, replayed: true, wrote: false } as const;
      }

      const closes =
        isReportsTask({ createdBy: card.created_by }) &&
        card.status === LANES.intake;
      const now = new Date().toISOString();
      const moveId = generatePrefixedId("act");
      if (closes) {
        await trx
          .updateTable("task_board_items")
          .set({ status: "done", updated_by: "system", updated_at: now })
          .where("id", "=", id)
          .where("organization_id", "=", organizationId)
          .execute();
      }
      await trx
        .insertInto("task_board_activity")
        .values([
          {
            id: generatePrefixedId("act"),
            task_board_item_id: id,
            action: "finding_resolved",
            actor_id: null,
            data: JSON.stringify({ url, run_id: runId, closed: closes }),
            occurred_at: now,
          },
          ...(closes
            ? [
                {
                  id: moveId,
                  task_board_item_id: id,
                  action: "status_changed" as const,
                  actor_id: null,
                  data: JSON.stringify({
                    from: card.status,
                    to: "done",
                    reason: "finding_resolved",
                  }),
                  occurred_at: now,
                },
              ]
            : []),
        ])
        .execute();
      const outcome = closes ? "closed" : "noted";
      return { outcome, replayed: false, wrote: true, moveId } as const;
    });

    const { outcome, replayed } = result;
    if (!result.wrote) return { outcome, replayed, item: null };
    // Followers hear about this move like any other machine move. After the
    // commit, as `notify` expects.
    if (outcome === "closed" && "moveId" in result) {
      announceBoardMoves([
        {
          id: result.moveId,
          taskBoardItemId: id,
          action: "status_changed",
          data: { to: "done" },
        },
      ]);
      await this.fanOut([
        { taskBoardItemId: id, action: "status_changed", actorId: null },
      ]);
    }
    return { outcome, replayed, item: await this.getById(id, organizationId) };
  }

  /**
   * Set the tags attached to a task. Applies a diff rather than
   * replace-everything so an already-attached tag keeps its original
   * `created_by`/`created_at` — that's who tagged it and when. The task and all
   * `tagIds` must already be verified as belonging to the caller's org.
   */
  async setItemTags(
    taskBoardItemId: string,
    tagIds: string[],
    by: string,
  ): Promise<void> {
    await this.inTransaction(async (trx) => {
      await trx
        .deleteFrom("task_board_item_tags")
        .where("task_board_item_id", "=", taskBoardItemId)
        .$if(tagIds.length > 0, (qb) => qb.where("id", "not in", tagIds))
        .execute();

      if (tagIds.length > 0) {
        await trx
          .insertInto("task_board_item_tags")
          .values(
            tagIds.map((id) => ({
              task_board_item_id: taskBoardItemId,
              id,
              created_by: by,
              created_at: new Date().toISOString(),
            })),
          )
          .onConflict((oc) => oc.doNothing())
          .execute();
      }
    });
  }

  /**
   * Attach tags to a task WITHOUT detaching anything — the additive half of
   * `setItemTags`, for a machine writer (the reports import) that owns its own
   * labels but must not touch the ones a human put on the card. Idempotent: an
   * already-attached tag keeps its original `created_by`/`created_at`. The task
   * and all `tagIds` must already be verified as belonging to the caller's org.
   */
  async addItemTags(
    taskBoardItemId: string,
    tagIds: string[],
    by: string,
  ): Promise<void> {
    if (tagIds.length === 0) return;
    await this.db
      .insertInto("task_board_item_tags")
      .values(
        tagIds.map((id) => ({
          task_board_item_id: taskBoardItemId,
          id,
          created_by: by,
          created_at: new Date().toISOString(),
        })),
      )
      .onConflict((oc) => oc.doNothing())
      .execute();
  }

  /**
   * Link an agent thread to a task (many-to-many). Idempotent — re-linking the
   * same pair is a no-op, so a run replay can't duplicate the row.
   */
  async linkThread(
    taskBoardItemId: string,
    threadId: string,
    organizationId: string,
  ): Promise<void> {
    await this.db
      .insertInto("task_board_item_threads")
      .values({
        task_board_item_id: taskBoardItemId,
        thread_id: threadId,
        organization_id: organizationId,
      })
      .onConflict((oc) =>
        oc.columns(["task_board_item_id", "thread_id"]).doNothing(),
      )
      .execute();
  }

  /**
   * Task ids linked to a run thread (reverse of the many-to-many link). Public
   * so a run-metadata-less caller (a PR opened on a re-prompted thread) can
   * resolve its task the same way the thread-finish/reopen hooks do.
   */
  /**
   * Super Agent tasks parked In Review, oldest-touched first — the review
   * sweeper's work list (see `review-sweeper.ts`).
   *
   * Cross-org by design: the sweeper is a process-level reconciler with no
   * request org, and each item carries its own so the caller can build the
   * right context. Oldest first so a long backlog drains fairly instead of the
   * newest cards starving the ones that have been stuck longest, and bounded by
   * `limit` so one tick can't scan an unbounded board.
   *
   * `after` is a keyset cursor: `limit` alone would be a fixed window, and a
   * card the sweeper can never rescue (In Review with no PR — a research task)
   * is never touched, so it keeps its old `updated_at` and permanently occupies
   * a slot in that window. Once `limit` such cards accumulate, nothing behind
   * them is ever swept again. Paging across ticks bounds each tick's work
   * without bounding what the sweep can ever reach.
   */
  /**
   * The review sweeper's work list: cards with an OPEN REVIEW CYCLE that are
   * DUE a sweep, i.e. never swept or last swept before `dueBefore`.
   *
   * An open cycle, not the In Review lane: a card whose reviewer is still
   * working reads In Progress on the board, and the sweeper is what dispatches
   * and re-dispatches that reviewer, so keying it on the lane would leave the
   * card with nothing watching it. `review_cycle_started_at` is the durable
   * "a reviewer owns this" fact; see migration 190.
   *
   * That predicate is what bounds the sweeper's GitHub cost. Without it the same
   * cards came back on every tick of every replica — a card whose checks never
   * go green never leaves this set — so the cost was (cards x replicas x ticks)
   * rather than (cards x intervals). See migration 166.
   *
   * Deliberately NOT filtered on the Super Agent assignee. A card handed to a
   * human keeps its reviewers' approvals, and if they all approved it is still
   * merge-eligible — `reconcileItem` is what re-applies the assignee gate to
   * everything except that merge retry.
   */
  async listItemsPendingReview(
    limit: number,
    after?: { updatedAt: string; id: string } | null,
    dueBefore?: Date,
  ): Promise<{ id: string; organizationId: string; updatedAt: string }[]> {
    let query = this.db
      .selectFrom("task_board_items")
      .select(["id", "organization_id as organizationId", "updated_at"])
      // Mirrors `inReviewPhase`: an OPEN CYCLE (a reviewer is working, and the
      // card still reads In Progress) OR the In Review lane (parked for a
      // person — its approvals stand and it stays merge-eligible). Either one
      // alone leaves a real case unswept: cycle-only drops a card a conflict
      // bounce put back In Review with no cycle, and lane-only drops every card
      // currently under review, which is the whole point of migration 190.
      .where((eb) =>
        eb.or([
          eb("review_cycle_started_at", "is not", null),
          eb("status", "=", LANES.review),
        ]),
      )
      .where("dismissed_at", "is", null)
      .where(sql<boolean>`NOT ${isFrozenDemoCard("task_board_items.id")}`);
    if (dueBefore) {
      // A never-swept card (NULL) is always due — `<` alone would exclude it.
      query = query.where((eb) =>
        eb.or([
          eb("last_swept_at", "is", null),
          eb("last_swept_at", "<", dueBefore),
        ]),
      );
    }
    if (after) {
      // `updated_at` is a timestamptz, so the cursor's ISO string has to go back
      // to a Date — comparing it as text would collate lexically, not
      // chronologically, and silently skip or repeat rows.
      const cursorAt = new Date(after.updatedAt);
      // `(updated_at, id)` is the sort key, so the tie-break on `id` is what
      // makes the cursor total — cards updated in the same millisecond would
      // otherwise be skipped or repeated forever.
      query = query.where((eb) =>
        eb.or([
          eb("updated_at", ">", cursorAt),
          eb.and([eb("updated_at", "=", cursorAt), eb("id", ">", after.id)]),
        ]),
      );
    }
    const rows = await query
      .orderBy("updated_at", "asc")
      .orderBy("id", "asc")
      .limit(limit)
      .execute();
    return rows.map((row) => ({
      id: row.id,
      organizationId: row.organizationId,
      updatedAt:
        row.updated_at instanceof Date
          ? row.updated_at.toISOString()
          : String(row.updated_at),
    }));
  }

  /**
   * Lane changes that have settled: each card's newest move into another lane,
   * made between `since` and `settledBefore`, with the card still sitting in
   * that lane. The board transition sweep's work list, for `organizationIds`
   * only (the orgs with a trigger that could fire).
   *
   * A same-lane entry (a retry is logged as `in_progress → in_progress`) is
   * neither a move nor a reason to call an earlier move stale.
   *
   * `activityId` narrows it to one move: empty when that move was superseded.
   */
  async listSettledTransitions(params: {
    organizationIds: string[];
    since: Date;
    settledBefore: Date;
    limit: number;
    activityId?: string;
  }): Promise<
    {
      activityId: string;
      itemId: string;
      organizationId: string;
      from: string | null;
      to: string;
      occurredAt: string;
      /** Who moved the card; null for a machine move. */
      actorId: string | null;
    }[]
  > {
    if (params.organizationIds.length === 0) return [];
    const moved = sql<boolean>`a.data->>'from' is distinct from a.data->>'to'`;
    let query = this.db
      .selectFrom("task_board_activity as a")
      .innerJoin("task_board_items as i", "i.id", "a.task_board_item_id")
      .select([
        "a.id as activityId",
        "a.task_board_item_id as itemId",
        "i.organization_id as organizationId",
        sql<string | null>`a.data->>'from'`.as("from"),
        sql<string>`a.data->>'to'`.as("to"),
        "a.occurred_at as occurredAt",
        "a.actor_id as actorId",
      ])
      .where("a.action", "=", "status_changed")
      .where("a.occurred_at", ">", params.since)
      .where("a.occurred_at", "<=", params.settledBefore)
      .where(moved)
      .where("i.organization_id", "in", params.organizationIds)
      .where("i.dismissed_at", "is", null)
      .where(sql<boolean>`NOT ${isFrozenDemoCard("i.id")}`)
      .where("i.source", "is", null)
      .where(sql<boolean>`i.status = a.data->>'to'`)
      .where((eb) =>
        eb.not(
          eb.exists(
            eb
              .selectFrom("task_board_activity as b")
              .select("b.id")
              .whereRef("b.task_board_item_id", "=", "a.task_board_item_id")
              .where("b.action", "=", "status_changed")
              .where(
                sql<boolean>`b.data->>'from' is distinct from b.data->>'to'`,
              )
              .where(
                sql<boolean>`(b.occurred_at, b.id) > (a.occurred_at, a.id)`,
              ),
          ),
        ),
      )
      .orderBy("a.occurred_at", "asc")
      .limit(params.limit);
    if (params.activityId) query = query.where("a.id", "=", params.activityId);
    const rows = await query.execute();
    return rows.map((row) => ({
      ...row,
      occurredAt:
        row.occurredAt instanceof Date
          ? row.occurredAt.toISOString()
          : String(row.occurredAt),
    }));
  }

  /**
   * The archive sweep's work list, across EVERY org: Done cards that have sat
   * untouched since `settledBefore` and have at least one linked PR.
   *
   * "Sat untouched" is `updated_at`, not a `done_at` this table doesn't have —
   * so a Done card edited (retitled, retagged, re-prioritised) inside the window
   * waits another window before it can archive. That's the conservative
   * direction: it delays an archive, never archives something still being
   * worked on. The PR requirement is the same gate `allPrsMerged` applies per
   * task, hoisted into SQL so a board full of PR-less Done cards costs nothing.
   */
  async listItemsAwaitingArchive(
    settledBefore: Date,
    limit: number,
  ): Promise<{ id: string; organizationId: string }[]> {
    const rows = await this.db
      .selectFrom("task_board_items as i")
      .select(["i.id", "i.organization_id as organizationId"])
      .where("i.status", "=", "done")
      .where("i.dismissed_at", "is", null)
      .where(sql<boolean>`NOT ${isFrozenDemoCard("i.id")}`)
      .where("i.updated_at", "<", settledBefore)
      .where((eb) =>
        eb.exists(
          eb
            .selectFrom("task_board_item_prs as p")
            .select("p.url")
            .whereRef("p.task_board_item_id", "=", "i.id"),
        ),
      )
      .orderBy("i.updated_at", "asc")
      .limit(limit)
      .execute();
    return rows.map((row) => ({
      id: row.id,
      organizationId: row.organizationId,
    }));
  }

  /**
   * The merged-tag sweep's work list, across EVERY org: shipped cards that have
   * at least one linked PR and do not already carry the `merged` tag.
   *
   * No settle window, unlike `listItemsAwaitingArchive` — the tag is a statement
   * about the PR, not about the card being finished with, so a card gets it as
   * soon as its PRs land. Newest first so a fresh Done card is tagged on the
   * next tick and any pre-existing backlog drains behind it.
   *
   * ponytail: a Done card whose PRs never merge stays a candidate forever and
   * costs one GitHub read per tick. If those ever outnumber the per-tick cap
   * they starve the backlog behind them — give the table a `merged_checked_at`
   * stamp then, not before.
   */
  async listItemsAwaitingMergedTag(
    mergedTagName: string,
    limit: number,
  ): Promise<{ id: string; organizationId: string }[]> {
    const rows = await this.db
      .selectFrom("task_board_items as i")
      .select(["i.id", "i.organization_id as organizationId"])
      // Not just Done: a merge lands the card in Post-deploy Validation, and
      // gating on Done alone would mean no card is ever tagged until a human
      // drags it the rest of the way — days after the tag was worth seeing,
      // which is the whole reason this sweep is not the archive's.
      .where("i.status", "in", TAGGABLE_MERGED_STATUSES)
      .where("i.dismissed_at", "is", null)
      .where(sql<boolean>`NOT ${isFrozenDemoCard("i.id")}`)
      .where((eb) =>
        eb.exists(
          eb
            .selectFrom("task_board_item_prs as p")
            .select("p.url")
            .whereRef("p.task_board_item_id", "=", "i.id"),
        ),
      )
      .where((eb) =>
        eb.not(
          eb.exists(
            eb
              .selectFrom("task_board_item_tags as t")
              .innerJoin("organization_tags as g", "g.id", "t.id")
              .select("t.id")
              .whereRef("t.task_board_item_id", "=", "i.id")
              .where(sql<string>`lower(g.name)`, "=", mergedTagName),
          ),
        ),
      )
      .orderBy("i.updated_at", "desc")
      .limit(limit)
      .execute();
    return rows.map((row) => ({
      id: row.id,
      organizationId: row.organizationId,
    }));
  }

  /**
   * Claim the card's next sweep interval. Returns true only for the replica that
   * won it; a loser must skip the card entirely. Claimed for every card the
   * sweeper LOOKS at, not only the ones it dispatches a reviewer for — a card
   * that has no PR, or whose checks are still pending, is exactly the card that
   * otherwise comes back on every tick forever.
   *
   * `dueBefore` is the same cutoff the work list was read with, and it is what
   * makes this a claim rather than a stamp. An unconditional write was not one:
   * three replicas that all read the card as due all passed it, and all three
   * went on to call GitHub — two `merge_pull_request` calls on the same PR
   * inside one second, the loser answered `405 Merge already in progress` and
   * written to the card's timeline as a failure. The per-card interval bounded
   * the number of ROUNDS but never the pods within one.
   *
   * Writes `last_swept_at` alone, on purpose: it does not go through `update()`
   * (whose column whitelist is for user edits) and it must not touch
   * `updated_at`, which is this table's keyset cursor and its UI "edited" signal.
   */
  async claimSweep(
    id: string,
    organizationId: string,
    dueBefore: Date,
  ): Promise<boolean> {
    const rows = await this.db
      .updateTable("task_board_items")
      .set({ last_swept_at: new Date() })
      .where("id", "=", id)
      .where("organization_id", "=", organizationId)
      .where((eb) =>
        eb.or([
          eb("last_swept_at", "is", null),
          eb("last_swept_at", "<", dueBefore),
        ]),
      )
      .executeTakeFirst();
    return Number(rows.numUpdatedRows ?? 0) > 0;
  }

  /**
   * How a linked thread failed: its `failure_kind` plus the text of its error
   * part, which is where the real message lives (`failure_kind` is `"error"` for
   * every harness error alike). One query, because the retry decision
   * (`isTransientRunFailure`) needs both and runs on a terminal hook.
   */
  async failedRunInfo(
    threadId: string,
    organizationId: string,
  ): Promise<{ kind: string | null; errorText: string | null } | null> {
    const row = await this.db
      .selectFrom("threads as t")
      // LATERAL: uncorrelated, `LIMIT 1` took the newest error part in the TABLE.
      .leftJoinLateral(
        (eb) =>
          eb
            .selectFrom("thread_message_parts as p")
            .select("p.payload")
            .whereRef("p.thread_id", "=", "t.id")
            .where("p.kind", "=", "error")
            .orderBy("p.created_at", "desc")
            .limit(1)
            .as("err"),
        (join) => join.onTrue(),
      )
      .select(["t.status", "t.failure_kind as kind", "err.payload as payload"])
      .where("t.id", "=", threadId)
      .where("t.organization_id", "=", organizationId)
      .executeTakeFirst();
    if (!row || row.status !== "failed") return null;
    return { kind: row.kind ?? null, errorText: extractPartText(row.payload) };
  }

  /**
   * Park a card on a retry: it stays In Progress (the work is still ours) and
   * becomes due for re-dispatch at `retryAt`. Conditional on the card still
   * being In Progress so a human who moved it meanwhile keeps their move.
   *
   * `dismissed_at IS NULL` matters for the same reason as `listItemsDueForRetry`:
   * a reports-pushed task's `delete()` only stamps `dismissed_at` and leaves
   * `status` at `in_progress`. `reactToFailedTaskRun`/the review sweeper read
   * that stale `status` off `getById` (which doesn't expose `dismissedAt`), so
   * without this guard a dismissed card whose run then fails gets a fresh retry
   * armed on it.
   */
  async scheduleRunRetry(
    id: string,
    organizationId: string,
    attempts: number,
    retryAt: Date,
  ): Promise<boolean> {
    const rows = await this.db
      .updateTable("task_board_items")
      .set({ retry_at: retryAt, retry_attempts: attempts })
      .where("id", "=", id)
      .where("organization_id", "=", organizationId)
      .where("status", "=", LANES.progress)
      .where("dismissed_at", "is", null)
      .returning("id")
      .execute();
    return rows.length > 0;
  }

  /**
   * Send a card back to Backlog after a run failed for good (not
   * infrastructure, or out of retries). The Super Agent stays assigned, so
   * delegating it again re-dispatches (`delegatesToSuperAgent`). Clears the retry state so a later re-run starts with a
   * full budget. Conditional on In Progress and `dismissed_at IS NULL` for the
   * same reason as `scheduleRunRetry` above — otherwise a dismissed card gets
   * resurrected straight back onto the board.
   */
  async returnToBacklogAfterFailure(
    id: string,
    organizationId: string,
    updatedBy: string,
  ): Promise<TaskBoardItem | null> {
    const rows = await this.db
      .updateTable("task_board_items")
      .set({
        status: LANES.intake,
        retry_at: null,
        retry_attempts: 0,
        updated_by: updatedBy,
        updated_at: new Date(),
      })
      .where("id", "=", id)
      .where("organization_id", "=", organizationId)
      .where("status", "=", LANES.progress)
      .where("dismissed_at", "is", null)
      .returning("id")
      .execute();
    if (rows.length === 0) return null;
    return await this.getById(id, organizationId);
  }

  /**
   * Fail every task-linked thread that no run can still be behind, in ONE
   * statement, and say which cards they were on.
   *
   * Two shapes, told apart by `run_started_at`:
   * - never started (null): the dispatch never landed, so no pod owns it and
   *   DBOS cannot resume it. Recorded as `abandoned`.
   * - started, then silent past `staleBefore`: a live run heartbeats
   *   `last_progress_at` and its own pod fails it after `RUN_IDLE_TIMEOUT_MS`
   *   of silence, so this one's pod is gone (SIGKILL, node loss) and the
   *   per-pod idle reaper died with it. Recorded as `stall`, the kind that
   *   reaper writes.
   *
   * This exists as SQL on the board storage because the sweeper has to do it
   * headlessly and for every lane. `recoverStalledTasks` only runs on
   * `TASK_BOARD_ITEM_LIST`, only for cards parked In Progress, and only for
   * never-started runs — so a REVIEWER thread whose dispatch never landed sat
   * `in_progress` forever and blocked that reviewer's retry, and a run orphaned
   * mid-stream kept its card (archived or not) showing "agent running".
   *
   * Marking them `failed` is what hands them to the reactions that already
   * exist: a Super Agent thread to `reactToFailedTaskRun` (retry), a reviewer
   * thread to the reviewer retry (a failed attempt is not a review).
   */
  async failAbandonedLinkedThreads(
    limit: number,
    staleBefore: Date,
    reasons: { neverStarted: string; stalled: string },
  ): Promise<{ threadId: string; itemId: string; organizationId: string }[]> {
    const candidates = await this.db
      .selectFrom("threads as t")
      .innerJoin("task_board_item_threads as l", "l.thread_id", "t.id")
      .select([
        "t.id as threadId",
        "l.task_board_item_id as itemId",
        "l.organization_id as organizationId",
      ])
      .where("t.status", "=", "in_progress")
      .where((eb) =>
        eb.and([
          eb("t.updated_at", "<", staleBefore),
          eb.or([
            eb("t.last_progress_at", "is", null),
            eb("t.last_progress_at", "<", staleBefore),
          ]),
        ]),
      )
      .limit(limit)
      .execute();
    if (candidates.length === 0) return [];
    const ids = candidates.map((r) => r.threadId);
    // Conditional on `in_progress` so a terminal status written between the read
    // and here is never clobbered.
    const failed = await this.db
      .updateTable("threads")
      .set({
        status: "failed",
        // SET reads the pre-update row, so these see the `run_started_at` cleared below.
        failure_reason: sql<string>`case when run_started_at is null then ${reasons.neverStarted} else ${reasons.stalled} end`,
        failure_kind: sql<string>`case when run_started_at is null then 'abandoned' else 'stall' end`,
        run_owner_pod: null,
        run_config: null,
        run_started_at: null,
        updated_at: new Date().toISOString(),
      })
      .where("id", "in", ids)
      .where("status", "=", "in_progress")
      .returning("id")
      .execute();
    const won = new Set(failed.map((r) => r.id));
    return candidates.filter((r) => won.has(r.threadId));
  }

  /**
   * Relabel a failed run that had already delivered its work when it died.
   *
   * A run that posted its comment, pushed its PR and moved the card to In Review
   * and only then lost its stream is recorded as `failed` with "Run ended with an
   * error — see the run's messages" — a message pointing at an error part that
   * does not exist, on work the reviewers went on to approve. The row keeps
   * `status = 'failed'` (the run really did die), but the kind and the reason say
   * what happened.
   *
   * Never overwrites a kind that already says something specific — a cancel, or a
   * relabel that already ran.
   */
  async relabelDeliveredFailure(
    threadId: string,
    organizationId: string,
    reason: string,
  ): Promise<boolean> {
    const updated = await this.db
      .updateTable("threads")
      .set({
        failure_reason: reason,
        failure_kind: "ended_after_delivery",
        updated_at: new Date().toISOString(),
      })
      .where("id", "=", threadId)
      .where("organization_id", "=", organizationId)
      .where("status", "=", "failed")
      .where((eb) =>
        eb.or([
          eb("failure_kind", "is", null),
          eb("failure_kind", "not in", [
            "cancelled",
            ...RESOLVED_RUN_FAILURE_KINDS,
          ]),
        ]),
      )
      .returning("id")
      .execute();
    return updated.length > 0;
  }

  /**
   * Stamp a card's failed threads as `superseded` — a fresh attempt has just been
   * dispatched, so those failures are history, not the card's state. Without it
   * the dialog shows attempt 1's red "Error" above attempt 2's green row forever.
   *
   * Only `failed` rows, so the attempt being dispatched (`in_progress`) is never
   * touched and no exclusion by id is needed. `cancelled` keeps its kind: a human
   * did that on purpose and should keep seeing it.
   */
  async supersedeFailedThreads(
    itemId: string,
    organizationId: string,
  ): Promise<number> {
    const updated = await this.db
      .updateTable("threads")
      .set({
        failure_kind: "superseded",
        updated_at: new Date().toISOString(),
      })
      .where("organization_id", "=", organizationId)
      .where("status", "=", "failed")
      .where("failure_kind", "is distinct from", "cancelled")
      .where((eb) =>
        eb(
          "id",
          "in",
          eb
            .selectFrom("task_board_item_threads")
            .select("thread_id")
            .where("task_board_item_id", "=", itemId)
            .where("organization_id", "=", organizationId),
        ),
      )
      .returning("id")
      .execute();
    return updated.length;
  }

  /**
   * Super Agent cards stuck In Progress with no live run and no retry armed —
   * the ones whose failure reaction never happened.
   *
   * `reactToFailedTaskRun` runs on a terminal hook, so a pod that dies between
   * `markRunFailed` and that reaction leaves a card In Progress forever: no live
   * thread to finish, no `retry_at` to come due, and (by design now) no advance
   * to In Review. This is the floor that finds those, and it is deliberately
   * derived from FACTS on the rows rather than from having observed an event.
   *
   * "No live run" = every linked thread that was actually used has reached a
   * terminal status. `retry_at IS NULL` excludes cards already waiting, and the
   * newest used thread must have FAILED — a card whose run completed is the
   * advance's business, not this one's.
   */
  async listItemsStuckAfterFailure(
    limit: number,
    staleBefore: Date,
  ): Promise<{ id: string; organizationId: string; threadId: string }[]> {
    const rows = await this.db
      .selectFrom("task_board_items as i")
      .innerJoin("task_board_item_threads as l", "l.task_board_item_id", "i.id")
      .innerJoin("threads as t", "t.id", "l.thread_id")
      .select([
        "i.id as id",
        "i.organization_id as organizationId",
        "t.id as threadId",
      ])
      .where("i.status", "=", "in_progress")
      .where("i.assignee_id", "=", SUPER_AGENT_ASSIGNEE_ID)
      .where("i.dismissed_at", "is", null)
      .where(sql<boolean>`NOT ${isFrozenDemoCard("i.id")}`)
      .where("i.retry_at", "is", null)
      .where("t.status", "=", "failed")
      // Settled history: reacting would park a card whose retry is mid-dispatch.
      .where((eb) =>
        eb.or([
          eb("t.failure_kind", "is", null),
          eb("t.failure_kind", "not in", [...RESOLVED_RUN_FAILURE_KINDS]),
        ]),
      )
      // Give the in-band reaction time to do its job before stepping in.
      .where("t.updated_at", "<", staleBefore)
      // No other thread on the card is still working.
      .where((eb) =>
        eb.not(
          eb.exists(
            eb
              .selectFrom("task_board_item_threads as l2")
              .innerJoin("threads as t2", "t2.id", "l2.thread_id")
              .select("t2.id")
              .whereRef("l2.task_board_item_id", "=", "i.id")
              .where("t2.status", "in", ["in_progress", "requires_action"]),
          ),
        ),
      )
      .orderBy("t.updated_at", "desc")
      .limit(limit)
      .execute();
    // One entry per card: the newest failed thread is the one to react to.
    const seen = new Set<string>();
    return rows.filter((r) => !seen.has(r.id) && seen.add(r.id));
  }

  /**
   * Super Agent cards whose run finished and left the board nothing: still In
   * Progress, no review cycle, no linked PR, nothing still running, and the
   * newest linked run `completed`. `finishedAt` is when that run ended.
   *
   * Nothing else looks at this shape. The thread-finish backstop and stall
   * recovery both hold a repo-backed card In Progress until a PR is linked, and
   * the review sweeper only visits cards already in their review phase — so a
   * PR no Studio hook saw (a `claude-code` run's `gh pr create` inside the pod)
   * left the card there for good. A newest run that FAILED is the failure
   * reaction's card, not this one. Due-filtered on `last_swept_at` like
   * `listItemsPendingReview`, because the caller spends GitHub calls per card.
   */
  async listItemsFinishedWithoutPr(
    limit: number,
    dueBefore: Date,
  ): Promise<{ id: string; organizationId: string; finishedAt: Date }[]> {
    // `t.id desc` breaks a tied `updated_at` deterministically across both calls.
    const newestLinked = (column: "status" | "updated_at") =>
      sql<string>`(select t.${sql.ref(column)} from task_board_item_threads l
            join threads t on t.id = l.thread_id
           where l.task_board_item_id = i.id
           order by t.updated_at desc, t.id desc limit 1)`;
    const rows = await this.db
      .selectFrom("task_board_items as i")
      .select([
        "i.id as id",
        "i.organization_id as organizationId",
        newestLinked("updated_at").as("finishedAt"),
      ])
      .where("i.status", "=", LANES.progress)
      .where("i.assignee_id", "=", SUPER_AGENT_ASSIGNEE_ID)
      .where("i.review_cycle_started_at", "is", null)
      .where("i.dismissed_at", "is", null)
      .where(sql<boolean>`NOT ${isFrozenDemoCard("i.id")}`)
      .where("i.retry_at", "is", null)
      .where("i.source", "is", null)
      .where((eb) =>
        eb.or([
          eb("i.last_swept_at", "is", null),
          eb("i.last_swept_at", "<", dueBefore),
        ]),
      )
      .where((eb) =>
        eb.not(
          eb.exists(
            eb
              .selectFrom("task_board_item_prs as p")
              .select("p.task_board_item_id")
              .whereRef("p.task_board_item_id", "=", "i.id"),
          ),
        ),
      )
      .where(newestLinked("status"), "=", "completed")
      .where((eb) =>
        eb.not(
          eb.exists(
            eb
              .selectFrom("task_board_item_threads as l2")
              .innerJoin("threads as t2", "t2.id", "l2.thread_id")
              .select("t2.id")
              .whereRef("l2.task_board_item_id", "=", "i.id")
              .where("t2.status", "in", ["in_progress", "requires_action"]),
          ),
        ),
      )
      .orderBy("i.updated_at", "asc")
      .limit(limit)
      .execute();
    return rows.map((r) => ({
      id: r.id,
      organizationId: r.organizationId,
      finishedAt: new Date(r.finishedAt),
    }));
  }

  /**
   * Cards whose retry is due, oldest first. Claimed one at a time by the caller
   * via `claimDueRetry`, so a batch read here is safe across replicas.
   *
   * `dismissed_at IS NULL` matters here specifically: a reports-pushed task's
   * `delete()` only sets `dismissed_at` (it keeps the row so re-import doesn't
   * recreate the card), leaving `status`/`retry_at` untouched. Without this
   * filter a card dismissed while its retry was still pending gets a brand-new
   * Super Agent run dispatched on it after the user already deleted it from the
   * board — the same class of bug the other list queries here already guard
   * against.
   */
  async listItemsDueForRetry(
    limit: number,
    now: Date,
  ): Promise<{ id: string; organizationId: string; attempts: number }[]> {
    const rows = await this.db
      .selectFrom("task_board_items")
      .select([
        "id",
        "organization_id as organizationId",
        "retry_attempts as attempts",
      ])
      .where("retry_at", "is not", null)
      .where("retry_at", "<=", now)
      .where("status", "=", "in_progress")
      .where("dismissed_at", "is", null)
      .where(sql<boolean>`NOT ${isFrozenDemoCard("task_board_items.id")}`)
      .orderBy("retry_at", "asc")
      .limit(limit)
      .execute();
    return rows;
  }

  /**
   * Take ownership of a due retry: clears `retry_at` only if it is still set to
   * the value the caller read. Exactly one replica wins, so a retry dispatches
   * once even with every pod sweeping.
   */
  async claimDueRetry(
    id: string,
    organizationId: string,
    now: Date,
  ): Promise<boolean> {
    const rows = await this.db
      .updateTable("task_board_items")
      .set({ retry_at: null })
      .where("id", "=", id)
      .where("organization_id", "=", organizationId)
      .where("retry_at", "is not", null)
      .where("retry_at", "<=", now)
      .returning("id")
      .execute();
    return rows.length > 0;
  }

  /** Drop a card's retry budget — called when a run finally produces something,
   *  so the next unrelated failure starts from attempt 0. */
  async clearRunRetry(id: string, organizationId: string): Promise<void> {
    await this.db
      .updateTable("task_board_items")
      .set({ retry_at: null, retry_attempts: 0 })
      .where("id", "=", id)
      .where("organization_id", "=", organizationId)
      .execute();
  }

  /**
   * Make a card due for the next sweep tick. The per-card interval exists to
   * bound GitHub calls on a card that keeps coming back unchanged; a PR landing
   * on it is new information, so it earns one immediate look instead of waiting
   * out a budget claimed while there was nothing to see. Same narrow write as
   * `claimSweep` — never `updated_at`.
   */
  async clearSweepBudget(id: string, organizationId: string): Promise<void> {
    await this.db
      .updateTable("task_board_items")
      .set({ last_swept_at: null })
      .where("id", "=", id)
      .where("organization_id", "=", organizationId)
      .execute();
  }

  /**
   * Run threads linked to a task (the forward direction of the same
   * many-to-many). Lets a caller holding only a card recover the run that
   * worked on it — which is how the branch-based PR lookup
   * (`pr-by-branch.ts`) finds the checkout the agent pushed.
   */
  async linkedThreadIds(
    taskBoardItemId: string,
    organizationId: string,
  ): Promise<string[]> {
    const rows = await this.db
      .selectFrom("task_board_item_threads")
      .select("thread_id as threadId")
      .where("task_board_item_id", "=", taskBoardItemId)
      .where("organization_id", "=", organizationId)
      .execute();
    return rows.map((r) => r.threadId);
  }

  /**
   * Of `ids`, the ones the BOARD manages — the ones with no `source`.
   *
   * An item WITH a source (today, a Jira issue's) is a run handle, not a card:
   * it is hidden from the board, its lanes and review cycle are read by nobody,
   * and the issue is where its run reports. So no board reaction may move it,
   * link a pull request to it, or hand it to a reviewer. One query rather than
   * a `getById` per id, so the reaction path stays a single round trip.
   *
   * Deliberately NOT a filter inside `linkedTaskIds`: that one answers "which
   * items is this thread linked to", anchors included, and the run reactions
   * that skip anchors do so by reading `source` off the item.
   */
  async boardManagedIds(
    ids: readonly string[],
    organizationId: string,
  ): Promise<string[]> {
    if (ids.length === 0) return [];
    const rows = await this.db
      .selectFrom("task_board_items")
      .select("id")
      .where("id", "in", [...ids])
      .where("organization_id", "=", organizationId)
      .where("source", "is", null)
      .execute();
    const managed = new Set(rows.map((row) => row.id));
    // Caller order preserved: `resolveAdvanceTargets` puts the run's own item
    // first and callers act on that order.
    return ids.filter((id) => managed.has(id));
  }

  async linkedTaskIds(
    threadId: string,
    organizationId: string,
  ): Promise<string[]> {
    const rows = await this.db
      .selectFrom("task_board_item_threads")
      .select("task_board_item_id as taskId")
      .where("thread_id", "=", threadId)
      .where("organization_id", "=", organizationId)
      .execute();
    return rows.map((r) => r.taskId);
  }

  /** `linkedTaskIds` for many threads in one query, keyed by thread id. */
  async linkedTaskIdsOfThreads(
    threadIds: readonly string[],
    organizationId: string,
  ): Promise<Map<string, string[]>> {
    const linked = new Map<string, string[]>();
    if (threadIds.length === 0) return linked;
    const rows = await this.db
      .selectFrom("task_board_item_threads")
      .select(["thread_id as threadId", "task_board_item_id as taskId"])
      .where("thread_id", "in", [...threadIds])
      .where("organization_id", "=", organizationId)
      .execute();
    for (const r of rows) {
      linked.set(r.threadId, [...(linked.get(r.threadId) ?? []), r.taskId]);
    }
    return linked;
  }

  /**
   * Link a change request to a task (idempotent per (task, url) — a run replay
   * or a repeated tool call can't duplicate the row).
   *
   * Takes the `RepoRef` rather than an owner/name pair so BOTH derivations
   * happen here, once: the legacy columns (a GitLab project in subgroups puts
   * every namespace level in `repo_owner`) and `repository_id`, resolved from
   * the org's repositories by identity. Doing the latter at the write means
   * every caller — the provider tool hook, a bash-output scan, a
   * human-supplied URL — records the credential without knowing it has to.
   */
  async linkPr(params: {
    taskBoardItemId: string;
    organizationId: string;
    url: string;
    prNumber: number;
    repo: RepoRef;
    connectionId?: string | null;
  }): Promise<void> {
    const { owner, name } = splitOwnerName(params.repo);
    const repository = await this.db
      .selectFrom("repositories")
      .select("id")
      .where("organization_id", "=", params.organizationId)
      .where("host", "=", params.repo.host)
      .where(sql<string>`lower(path)`, "=", params.repo.path.toLowerCase())
      .executeTakeFirst();
    await this.db
      .insertInto("task_board_item_prs")
      .values({
        task_board_item_id: params.taskBoardItemId,
        organization_id: params.organizationId,
        url: params.url,
        pr_number: params.prNumber,
        repo_owner: owner,
        repo_name: name,
        connection_id: params.connectionId ?? null,
        repository_id: repository?.id ?? null,
      })
      .onConflict((oc) => oc.columns(["task_board_item_id", "url"]).doNothing())
      .execute();
  }

  /**
   * Every card linked to one PR, across all orgs — the GitHub webhook's
   * reverse lookup, which knows a repo and a number and nothing else. Empty for
   * the common case: a repo the App is installed on with no card linked to it.
   */
  async findPrLinks(pr: {
    repoOwner: string;
    repoName: string;
    number: number;
  }): Promise<{ taskBoardItemId: string; organizationId: string }[]> {
    return await this.db
      .selectFrom("task_board_item_prs")
      .select([
        "task_board_item_id as taskBoardItemId",
        "organization_id as organizationId",
      ])
      .where("repo_owner", "=", pr.repoOwner)
      .where("repo_name", "=", pr.repoName)
      .where("pr_number", "=", pr.number)
      .execute();
  }

  /** PRs linked to a task (most-recent first), identity only. */
  async listPrs(
    taskBoardItemId: string,
    organizationId: string,
  ): Promise<TaskBoardItemPrRef[]> {
    const rows = await this.db
      .selectFrom("task_board_item_prs")
      .select([
        "url",
        "pr_number as prNumber",
        "repo_owner as repoOwner",
        "repo_name as repoName",
        "connection_id as connectionId",
        "repository_id as repositoryId",
        "created_at as createdAt",
      ])
      .where("task_board_item_id", "=", taskBoardItemId)
      .where("organization_id", "=", organizationId)
      .orderBy("created_at", "desc")
      .execute();
    return rows.map((r) => ({
      url: r.url,
      number: r.prNumber,
      repoOwner: r.repoOwner,
      repoName: r.repoName,
      connectionId: r.connectionId ?? null,
      repositoryId: r.repositoryId ?? null,
      createdAt:
        r.createdAt instanceof Date
          ? r.createdAt.toISOString()
          : (r.createdAt as unknown as string),
    }));
  }

  /**
   * A linked thread reached a terminal run status — settle any of its tasks
   * that qualify (see `shouldAdvanceToReview`). Returns the items that actually
   * moved so the caller can broadcast them over SSE.
   *
   * Two landings, because two different things are waiting:
   *  - a REPO-BACKED task with a PR opens a review cycle, which moves it to
   *    In Review, where the agent reviewer works on it.
   *  - a repo-less task goes to QA. Its answer IS its deliverable, no reviewer
   *    is ever dispatched (that needs a PR), so the only thing left is a
   *    person reading it.
   */
  /** The thread is a run of an automation other than the built-in
   *  Implementer (a trigger it no longer finds counts as another's). */
  private async isOtherAutomationRun(
    threadId: string,
    organizationId: string,
  ): Promise<boolean> {
    const row = await this.db
      .selectFrom("threads as t")
      .leftJoin("automation_triggers as tr", "tr.id", "t.trigger_id")
      .leftJoin("automations as a", "a.id", "tr.automation_id")
      .select(["t.trigger_id as triggerId", "a.system_key as systemKey"])
      .where("t.id", "=", threadId)
      .where("t.organization_id", "=", organizationId)
      .executeTakeFirst();
    if (!row?.triggerId) return false;
    return row.systemKey !== IMPLEMENTER_SYSTEM_KEY;
  }

  /**
   * The thread is a run of the built-in Implementer: its trigger is the
   * Implementer's, or it is a trigger-less board run from before every card
   * run was an Implementer fire (#7933) and not a reviewer's.
   */
  async isImplementerRun(
    threadId: string,
    organizationId: string,
  ): Promise<boolean> {
    const row = await this.db
      .selectFrom("threads as t")
      .leftJoin("automation_triggers as tr", "tr.id", "t.trigger_id")
      .leftJoin("automations as a", "a.id", "tr.automation_id")
      .select([
        "t.title",
        "t.metadata",
        "t.trigger_id as triggerId",
        "a.system_key as systemKey",
      ])
      .where("t.id", "=", threadId)
      .where("t.organization_id", "=", organizationId)
      .executeTakeFirst();
    if (!row) return false;
    if (row.triggerId) return row.systemKey === IMPLEMENTER_SYSTEM_KEY;
    return (
      isBoardRunThread(row) &&
      !REVIEWER_KINDS.some((kind) => isReviewerThreadTitle(row.title, kind))
    );
  }

  /**
   * Whether a run on `threadId` may move the cards it is linked to. The
   * Implementer's always may; any other thread only while the built-in "Move
   * cards from linked chats" is on, and an org not seeded with it yet keeps
   * the behavior it had before it existed.
   */
  async runMovesLinkedCards(
    threadId: string,
    organizationId: string,
  ): Promise<boolean> {
    if (await this.isImplementerRun(threadId, organizationId)) return true;
    const on = await createAutomationsStorage(this.db).builtinActive(
      organizationId,
      LINKED_CHATS_SYSTEM_KEY,
    );
    return on ?? true;
  }

  async advanceLinkedTasksToReviewOnThreadFinish(
    threadId: string,
    organizationId: string,
  ): Promise<TaskBoardItem[]> {
    const moved: TaskBoardItem[] = [];
    // Handing a finished card on is the Implementer's step. Another
    // automation's run works the card where it is.
    if (await this.isOtherAutomationRun(threadId, organizationId)) return moved;
    if (!(await this.runMovesLinkedCards(threadId, organizationId))) {
      return moved;
    }
    for (const taskId of await this.linkedTaskIds(threadId, organizationId)) {
      const item = await this.getById(taskId, organizationId);
      if (!item) continue;
      // Not a card the board manages (a Jira issue's anchor): advancing it to
      // In Review is what enqueues a reviewer, and a reviewer on such an item
      // rules on a hidden card nobody reads. Observed doing worse than nothing
      // — it read a pull request from a PRIOR run of the same issue, requested
      // changes because that one was closed, and unassigned the agent.
      if (item.source) continue;
      // A LINKED PR is the whole test. It used to be `item.repo != null && …`,
      // as a cheap way to skip the query for a card that could not have one —
      // but `repo` is only stamped on a card created against a repository, and
      // a run that finds its own with `TASK_ADD_REPO` links a pull request
      // without ever setting it. Those cards read as repo-less forever, so this
      // took the "its answer IS its deliverable" branch and parked them In
      // Review — on top of an already-open review cycle, for the whole reviewer
      // run. Three consecutive prod cards landed that way; the fourth, created
      // against a repo, stayed In Progress exactly as intended.
      const hasPr = (await this.listPrs(taskId, organizationId)).length > 0;
      if (!shouldAdvanceToReview(item, hasPr)) continue;
      // Belt and braces for the same failure: whatever the PR read says, a card
      // with a cycle already open is mid-review and this backstop has nothing
      // to add. Only the repo-less branch below can move a card, and moving one
      // out from under its reviewer is the bug this whole change exists to fix.
      if (item.reviewCycleStartedAt) continue;

      // Both writes below are CONDITIONAL updates guarded on what we just
      // read, so exactly one concurrent caller can win either.
      //
      // The flip used to be an unconditional `update()`, and the read-then-write
      // above is not atomic: `recoverStalledTasks` runs fire-and-forget on EVERY
      // `TASK_BOARD_ITEM_LIST` over the list that read already loaded, so N
      // overlapping board reads (multiple tabs, a refocus burst, the Super
      // Agent calling the tool itself) each saw `in_progress` and each wrote.
      // One prod item collected 42 of these; another took 27 inside 112 ms.
      //
      // The duplicate ROW was not the real damage — the duplicate CYCLE STAMP
      // was. Every redundant stamp invalidated every approval recorded before
      // it: the verified-approval gate stopped seeing a complete set, auto-merge
      // never fired, and the card sat waiting forever. In prod all 13 items
      // holding an approval had been stranded this way, one of them 15 seconds
      // after approving. `openReviewCycleIfInProgress` carries that guarantee
      // now — it only stamps a card that has NO cycle open.
      if (hasPr) {
        const opened = await this.openReviewCycleIfInProgress(
          taskId,
          organizationId,
        );
        if (!opened) continue;
        moved.push(opened);
        continue;
      }

      const advanced = await this.advanceFromProgress(
        taskId,
        organizationId,
        LANES.qa,
        item.updatedBy,
      );
      if (!advanced) continue;
      moved.push(advanced);
      // Machine-driven, hence a null actor. Best-effort. Reached only by the
      // caller that won the flip above, so it writes exactly once.
      await this.recordActivity({
        taskBoardItemId: taskId,
        action: "status_changed",
        actorId: null,
        data: { from: item.status, to: LANES.qa },
      }).catch((err) =>
        console.error("[task-board] qa activity write failed", err),
      );
    }
    return moved;
  }

  /**
   * Open a review cycle on a task that has none open, moving it to In Review
   * (where the agent reviewer works), and return the updated item, or null
   * when there was nothing to do.
   *
   * The `review_cycle_started_at IS NULL` predicate is what makes it safe to
   * call from every trigger that notices reviewable work (the PR-open hook, the
   * MCP tool hook, the thread-finish backstop): re-stamping an OPEN cycle would
   * move its boundary forward and silently invalidate verdicts already recorded
   * against it. Closing the cycle is the only way to start a new one, and that
   * is `closeReviewCycle`, which every bounce-back-to-work path calls.
   *
   * `dismissed_at IS NULL` matters for the same reason as `listItemsDueForRetry`:
   * a reports-pushed task's `delete()` only stamps `dismissed_at` and leaves
   * `status` at `in_progress`, so a dismissed card whose linked thread finishes
   * afterward would otherwise get resurrected into the reviewer's work list.
   *
   * Records the move on the timeline when it changed the lane.
   */
  async openReviewCycleIfInProgress(
    id: string,
    organizationId: string,
  ): Promise<TaskBoardItem | null> {
    const open = (fromLane: string) =>
      this.db
        .updateTable("task_board_items")
        .set({ review_cycle_started_at: new Date(), status: LANES.review })
        .where("id", "=", id)
        .where("organization_id", "=", organizationId)
        .where("status", "=", fromLane)
        // Only the In Progress card may be anyone's; the rescues below are for
        // a card no person has taken over.
        .where((eb) =>
          fromLane === LANES.progress
            ? eb.lit(true)
            : eb("assignee_id", "=", SUPER_AGENT_ASSIGNEE_ID),
        )
        .where("review_cycle_started_at", "is", null)
        .where("dismissed_at", "is", null)
        .returningAll()
        .executeTakeFirst();

    // In Review and QA are rescues. The PR link can LOSE THE RACE to the
    // thread-finish backstop: `advanceLinkedTasksToReviewOnThreadFinish` reads
    // `listPrs` to decide repo-backed vs repo-less, and a run that links its PR
    // moments after its thread goes terminal is read as repo-less and sent to
    // QA (or, by the previous release, In Review). The link then lands on a
    // card that is no longer In Progress, and the PR would reach a person with
    // no review. Observed at 52 seconds between the two on a real board.
    // Taking the card back is safe precisely because the cycle is still null:
    // it has had no reviewer and no verdict.
    let from: string | null = null;
    let row: Awaited<ReturnType<typeof open>> = undefined;
    for (const lane of [LANES.progress, LANES.review, LANES.qa]) {
      row = await open(lane);
      if (row) {
        from = lane;
        break;
      }
    }
    if (!row) return null;
    const item = this.itemFromDbRow(row);
    await this.attachRefs([item], organizationId);
    if (from !== LANES.review) {
      await this.recordActivity({
        taskBoardItemId: id,
        action: "status_changed",
        actorId: null,
        data: { from, to: LANES.review },
      }).catch((err) =>
        console.error("[task-board] in_review activity write failed", err),
      );
    }
    return item;
  }

  /**
   * Close a task's review cycle — no reviewer owns it any more.
   *
   * Called by every path that sends a card back to work (a rerun, a
   * conflict-resolution claim, a human re-engaging the thread) and by every
   * path that ends the review (the verdict, a merge). It is what allows the
   * NEXT `openReviewCycleIfInProgress` to stamp a fresh boundary, so forgetting
   * it does not corrupt anything — it strands the card in the old cycle, where
   * the previous verdict still stands.
   *
   * Not conditional on status: the callers each have their own fence, and a
   * clear is idempotent.
   */
  async closeReviewCycle(id: string, organizationId: string): Promise<void> {
    await this.db
      .updateTable("task_board_items")
      .set({ review_cycle_started_at: null })
      .where("id", "=", id)
      .where("organization_id", "=", organizationId)
      .execute();
  }

  /**
   * Move a task out of In Progress to `toLane` only if it is still there,
   * returning the updated item or null when another caller already moved it.
   *
   * The `where status = 'in_progress'` predicate is the whole point: it makes
   * the advance idempotent under concurrency, which the plain `update()` is not.
   * See the caller above for what the duplicates cost.
   *
   * `dismissed_at IS NULL` matters for the same reason as `listItemsDueForRetry`:
   * a reports-pushed task's `delete()` only stamps `dismissed_at` and leaves
   * `status` at `in_progress`, so a dismissed card whose linked thread finishes
   * afterward would otherwise get resurrected straight back onto the board.
   */
  async advanceFromProgress(
    id: string,
    organizationId: string,
    toLane: typeof LANES.review | typeof LANES.qa,
    by: string,
  ): Promise<TaskBoardItem | null> {
    const row = await this.db
      .updateTable("task_board_items")
      .set({
        status: toLane,
        updated_by: by,
        updated_at: new Date().toISOString(),
      })
      .where("id", "=", id)
      .where("organization_id", "=", organizationId)
      .where("status", "=", LANES.progress)
      .where("dismissed_at", "is", null)
      .returningAll()
      .executeTakeFirst();

    if (!row) return null;
    const item = this.itemFromDbRow(row);
    await this.attachRefs([item], organizationId);
    return item;
  }

  /**
   * A new run is starting on a thread — pull any linked task sitting in In
   * Review back to In Progress (the user re-engaged it). Returns moved items.
   *
   * Closes the review cycle too: whatever a reviewer decided was about the code
   * as it stood, and a fresh run is about to change it. Leaving the cycle open
   * would carry that verdict onto work it never saw.
   *
   * Not for a reviewer's own thread: the reviewer works while the card is In
   * Review, so a person following up with it is part of the review, not a
   * return to work.
   */
  async reopenLinkedTasksOnThreadRun(
    threadId: string,
    organizationId: string,
  ): Promise<TaskBoardItem[]> {
    const thread = await this.db
      .selectFrom("threads")
      .select("title")
      .where("id", "=", threadId)
      .where("organization_id", "=", organizationId)
      .executeTakeFirst();
    if (
      REVIEWER_KINDS.some((kind) => isReviewerThreadTitle(thread?.title, kind))
    ) {
      return [];
    }
    if (!(await this.runMovesLinkedCards(threadId, organizationId))) return [];
    const moved: TaskBoardItem[] = [];
    for (const taskId of await this.linkedTaskIds(threadId, organizationId)) {
      const item = await this.getById(taskId, organizationId);
      if (!item || item.status !== LANES.review) continue;
      await this.closeReviewCycle(taskId, organizationId);
      moved.push(
        await this.update(
          taskId,
          organizationId,
          { status: LANES.progress },
          item.updatedBy,
        ),
      );
    }
    return moved;
  }

  /**
   * Atomically claim a task for merge-conflict auto-resolution: move it from
   * Ready for Deployment to In Progress ONLY if it's still there AND still
   * assigned to the Super Agent, returning the updated item to the single
   * winner and null to everyone else. The auto-resolve reaction fires from
   * triggers that can coincide — a refused merge and the PR modal's poll
   * (`prs-get`) — so this fence must be atomic: a read-then-write would let
   * both dispatch a Super Agent run on the same PR. The assignee re-check
   * closes a second race: the caller's assignee check runs against a read
   * taken before this write, so a human reassigning the task away from the
   * Super Agent in between must still stop the claim. A single conditional
   * UPDATE is atomic under READ COMMITTED — the second writer re-checks
   * `status`/`assignee_id` against the first's committed row and matches
   * nothing.
   */
  async claimConflictResolution(
    id: string,
    organizationId: string,
    by: string,
  ): Promise<TaskBoardItem | null> {
    const row = await this.db
      .updateTable("task_board_items")
      .set({
        status: LANES.progress,
        // The claim exists to put the card back in the Super Agent's hands to
        // fix something, so the review that just ended is over. Cleared in the
        // SAME statement as the flip: a separate write could lose the race with
        // the PR push that opens the next cycle, and an open cycle from the
        // previous round would then swallow that push's fresh boundary.
        review_cycle_started_at: null,
        updated_by: by,
        updated_at: new Date().toISOString(),
      })
      .where("id", "=", id)
      .where("organization_id", "=", organizationId)
      .where("status", "=", LANES.release)
      .where("assignee_id", "=", SUPER_AGENT_ASSIGNEE_ID)
      .returningAll()
      .executeTakeFirst();
    if (!row) return null;
    const item = this.itemFromDbRow(row);
    await this.attachRefs([item], organizationId);
    return item;
  }

  /**
   * Atomically claim an unassigned card for the Super Agent, returning
   * the updated item to the single winner and null to everyone else.
   *
   * A column rule's caller can fire more than once for one card — a drag and a
   * re-fired event overlapping — and a read-then-write would let two of them
   * each dispatch a paid Super Agent run on the same card: two threads, two
   * PRs. Same atomic conditional-UPDATE pattern as `claimConflictResolution`.
   */
  async claimUnassignedForSuperAgent(
    id: string,
    organizationId: string,
    assignedBy: string,
    by: string,
    /** The column the card must still be sitting in for the claim to win —
     *  the one whose rule is firing, not a fixed lane. An automation on any
     *  other column used to look itself up by the card's status and then fence
     *  on the queue lane, so it never claimed anything. */
    fromLane: string | null,
  ): Promise<TaskBoardItem | null> {
    if (fromLane === null) return null;
    const row = await this.db
      .updateTable("task_board_items")
      .set({
        assignee_id: SUPER_AGENT_ASSIGNEE_ID,
        assigned_by: assignedBy,
        updated_by: by,
        updated_at: new Date().toISOString(),
      })
      .where("id", "=", id)
      .where("organization_id", "=", organizationId)
      .where("status", "=", fromLane)
      .where("assignee_id", "is", null)
      .returningAll()
      .executeTakeFirst();
    if (!row) return null;
    const item = this.itemFromDbRow(row);
    await this.attachRefs([item], organizationId);
    return item;
  }

  /**
   * Atomically move a card into its in-progress lane when a PR opens, claiming
   * it for the Super Agent in the SAME statement when nobody owns it yet.
   *
   * Both writes are fenced on `fromLane`, the status the caller decided
   * against: that decision is made from a card snapshot taken before an LLM
   * call, so by the time it lands a human may have dragged the card to Done or
   * a reviewer may have moved it on. Replaying the stale advance would drag a
   * finished card back to In Progress — the very regression `atOrBefore`
   * exists to prevent. Losing the race returns null and the caller leaves the
   * live card alone. One statement, so the status and the claim can't disagree.
   */
  async advanceToProgressOnPrOpen(
    id: string,
    organizationId: string,
    fromLane: string,
    toLane: string,
    by: string,
  ): Promise<TaskBoardItem | null> {
    const row = await this.db
      .updateTable("task_board_items")
      .set({
        status: toLane,
        // Column reads on the right-hand side are the row's OLD values, so this
        // claims only an unowned card and leaves a human's ownership intact.
        assignee_id: sql`coalesce(assignee_id, ${SUPER_AGENT_ASSIGNEE_ID})`,
        assigned_by: sql`case when assignee_id is null then ${by} else assigned_by end`,
        // Same rule as `update()`: leaving the review phase ends the cycle.
        ...(REVIEW_PHASE_LANES.has(toLane)
          ? {}
          : { review_cycle_started_at: null }),
        updated_by: by,
        updated_at: new Date().toISOString(),
      })
      .where("id", "=", id)
      .where("organization_id", "=", organizationId)
      .where("status", "=", fromLane)
      .returningAll()
      .executeTakeFirst();
    if (!row) return null;
    const item = this.itemFromDbRow(row);
    await this.attachRefs([item], organizationId);
    return item;
  }

  /**
   * Atomically hand a task from the Super Agent to a human: clear
   * `assigneeId` and `assignedBy` ONLY if it's still the Super Agent — an
   * unassigned card keeps no delegation metadata — returning the updated
   * item, or null if it already changed. `handTaskToHuman`'s caller re-checks
   * a stale, previously-read `item.assigneeId` before calling this — several
   * dead-end paths (a bounce limit, a burned reviewer retry, a PR-less card)
   * can race to hand off the SAME card, and a human can reassign it away from
   * the Super Agent in between. Without this fence, a plain `update()` would
   * stomp that human's reassignment back to null. Same conditional-UPDATE
   * pattern as `claimConflictResolution`.
   */
  async unassignSuperAgent(
    id: string,
    organizationId: string,
    by: string,
  ): Promise<TaskBoardItem | null> {
    const row = await this.db
      .updateTable("task_board_items")
      .set({
        assignee_id: null,
        assigned_by: null,
        updated_by: by,
        updated_at: new Date().toISOString(),
      })
      .where("id", "=", id)
      .where("organization_id", "=", organizationId)
      .where("assignee_id", "=", SUPER_AGENT_ASSIGNEE_ID)
      .returningAll()
      .executeTakeFirst();
    if (!row) return null;
    const item = this.itemFromDbRow(row);
    await this.attachRefs([item], organizationId);
    return item;
  }

  /**
   * Populate each item's `threads`, `tags` and `reviewVerdicts` — one
   * transaction, so a card can't read one of them from before a concurrent
   * edit and another from after.
   */
  private async attachRefs(
    items: TaskBoardItem[],
    organizationId: string,
  ): Promise<void> {
    if (items.length === 0) return;
    // Four independent fields, no shared state — issue together, not serially.
    await this.inTransaction((db) =>
      Promise.all([
        this.attachThreads(db, items, organizationId),
        this.attachTags(db, items),
        this.attachActivityFields(db, items),
      ]),
    );
  }

  /**
   * Populate each item's `threads` (most-recent first) with the linked thread's
   * live run status/title. One batched query for the whole set.
   */
  private async attachThreads(
    db: Kysely<Database>,
    items: TaskBoardItem[],
    organizationId: string,
  ): Promise<void> {
    const ids = items.map((i) => i.id);

    const rows = await db
      .selectFrom("task_board_item_threads as link")
      .innerJoin("threads as t", "t.id", "link.thread_id")
      // Latest assistant text part (v2 stream-of-record) for the card preview.
      .leftJoinLateral(
        (eb) =>
          eb
            .selectFrom("thread_message_parts as p")
            .select("p.payload as payload")
            .whereRef("p.thread_id", "=", "link.thread_id")
            .where("p.role", "=", "assistant")
            .where("p.kind", "=", "text")
            .orderBy("p.created_at", "desc")
            .limit(1)
            .as("lastmsg"),
        (join) => join.onTrue(),
      )
      // What the run has cost so far. Only `finish` parts carry usage, and
      // `idx_tmp_finish_anchor` is a partial index on exactly those, so this is
      // an index scan of ~2 rows per thread rather than a walk of the parts.
      .leftJoinLateral(
        (eb) =>
          eb
            .selectFrom("thread_message_parts as up")
            .select((e) => [
              e.fn
                .sum(
                  sql<string>`coalesce((up.metadata->'usage'->'providerMetadata'->'openrouter'->'usage'->>'cost')::numeric, 0)`,
                )
                .as("usd"),
              // Null unless every priced step agrees — a mixed thread is unknown, not a guess.
              sql<string | null>`
                case
                  when count(distinct up.metadata->'models'->'thinking'->>'provider') = 1
                  then max(up.metadata->'models'->'thinking'->>'provider')
                end`.as("provider"),
            ])
            .whereRef("up.thread_id", "=", "link.thread_id")
            .where("up.kind", "=", "finish")
            .as("cost"),
        (join) => join.onTrue(),
      )
      .select((eb) => [
        "cost.usd as costUsd",
        "cost.provider as costProvider",
        "link.task_board_item_id as taskId",
        "link.thread_id as threadId",
        "link.created_at as createdAt",
        "t.status as status",
        "t.failure_kind as failureKind",
        "t.title as title",
        "t.virtual_mcp_id as virtualMcpId",
        "t.metadata as metadata",
        "t.updated_at as updatedAt",
        "t.last_progress_at as lastProgressAt",
        "lastmsg.payload as lastMessagePayload",
        // Was this thread ever used? Both storage formats, any role — v2 writes
        // parts, deprecated v1 threads still have `thread_messages` rows, and a
        // run that emitted only tool calls has no assistant *text* so
        // `lastMessage` can't stand in for this.
        eb
          .or([
            eb.exists(
              eb
                .selectFrom("thread_message_parts as mp")
                .select("mp.id")
                .whereRef("mp.thread_id", "=", "link.thread_id"),
            ),
            eb.exists(
              eb
                .selectFrom("thread_messages as tm")
                .select("tm.id")
                .whereRef("tm.thread_id", "=", "link.thread_id"),
            ),
          ])
          .as("hasMessages"),
      ])
      .where("link.organization_id", "=", organizationId)
      .where("link.task_board_item_id", "in", ids)
      .orderBy("link.created_at", "desc")
      .execute();

    const byItem = new Map<string, TaskBoardItemThreadRef[]>();
    for (const row of rows) {
      const ref: TaskBoardItemThreadRef = {
        threadId: row.threadId,
        virtualMcpId: row.virtualMcpId ?? null,
        status: row.status ?? null,
        failureKind: row.failureKind ?? null,
        title: row.title ?? null,
        lastMessage: extractPartText(row.lastMessagePayload),
        hasPreview: threadHasClonableRepo(row.metadata),
        hasMessages: !!row.hasMessages,
        lastActiveAt: newestIso(row.updatedAt, row.lastProgressAt),
        costUsd: parseCostUsd(row.costUsd),
        costProvider: row.costProvider ?? null,
        createdAt:
          row.createdAt instanceof Date
            ? row.createdAt.toISOString()
            : (row.createdAt as unknown as string),
      };
      const list = byItem.get(row.taskId);
      if (list) list.push(ref);
      else byItem.set(row.taskId, [ref]);
    }

    for (const item of items) item.threads = byItem.get(item.id) ?? [];
  }

  /** Populate each item's `tags`, name ascending. One batched query. Items are
   *  already org-scoped by the caller, so the join needs no org filter. */
  private async attachTags(
    db: Kysely<Database>,
    items: TaskBoardItem[],
  ): Promise<void> {
    const ids = items.map((i) => i.id);

    const rows = await db
      .selectFrom("task_board_item_tags as link")
      .innerJoin("organization_tags as tag", "tag.id", "link.id")
      .select([
        "link.task_board_item_id as taskId",
        "link.created_by as createdBy",
        "link.created_at as createdAt",
        "tag.id as id",
        "tag.name as name",
        "tag.color as color",
      ])
      .where("link.task_board_item_id", "in", ids)
      .orderBy("tag.name", "asc")
      .execute();

    const byItem = new Map<string, TaskBoardItemTagRef[]>();
    for (const row of rows) {
      const ref: TaskBoardItemTagRef = {
        id: row.id,
        name: row.name,
        color: row.color ?? null,
        createdBy: row.createdBy,
        createdAt:
          row.createdAt instanceof Date
            ? row.createdAt.toISOString()
            : (row.createdAt as unknown as string),
      };
      const list = byItem.get(row.taskId);
      if (list) list.push(ref);
      else byItem.set(row.taskId, [ref]);
    }

    for (const item of items) item.tags = byItem.get(item.id) ?? [];
  }

  /**
   * Populate each item's `reviewVerdicts` — every reviewer's standing decision
   * in the task's current review cycle. One batched query for the whole board,
   * served by `idx_task_board_activity_item`.
   *
   * Reduced by `reviewCycleVerdicts`, the same reducer the auto-merge gate runs,
   * so the card's `1/2` can never disagree with the gate that ships the PR.
   * `status_changed` rows come along because that reducer needs the cycle
   * boundary — without them a stale approval reads as current forever.
   */
  /** Review verdicts and `statusSince`, both read off one activity scan. */
  private async attachActivityFields(
    db: Kysely<Database>,
    items: TaskBoardItem[],
  ): Promise<void> {
    const ids = items.map((i) => i.id);

    const rows = await db
      .selectFrom("task_board_activity")
      .select(["task_board_item_id as taskId", "action", "data", "occurred_at"])
      .where("task_board_item_id", "in", ids)
      .where("action", "in", [
        "status_changed",
        "review_approved",
        "review_changes_requested",
      ])
      .orderBy("occurred_at", "asc")
      .execute();

    const byItem = new Map<string, ReviewCycleActivity[]>();
    for (const row of rows) {
      const entry: ReviewCycleActivity = {
        action: row.action,
        data: (row.data ?? null) as Record<string, unknown> | null,
        occurredAt:
          row.occurred_at instanceof Date
            ? row.occurred_at.toISOString()
            : (row.occurred_at as unknown as string),
      };
      const list = byItem.get(row.taskId);
      if (list) list.push(entry);
      else byItem.set(row.taskId, [entry]);
    }

    for (const item of items) {
      const activity = byItem.get(item.id) ?? [];
      item.statusSince = statusEnteredAt(activity, item.status, item.createdAt);
      const cycleStartedAt = item.reviewCycleStartedAt;
      const verdicts = reviewCycleVerdicts(activity, { cycleStartedAt });
      const verifiedApprovals = reviewCycleVerdicts(activity, {
        cycleStartedAt,
        verifiedOnly: true,
      });
      item.reviewVerdicts = REVIEWER_KINDS.flatMap((reviewer) => {
        const verdict = verdicts.get(reviewer);
        if (!verdict) return [];
        return [
          {
            reviewer,
            verdict,
            verified: verifiedApprovals.get(reviewer) === "approved",
          },
        ];
      });
    }
  }

  // --------------------------------------------------------------------------
  // Activity log (the card's change timeline)
  // --------------------------------------------------------------------------

  /** Append one activity event. Best-effort at the call site — never let a log
   *  write fail the change it describes. A null `actorId` means the
   *  agent/system did it, not a member. */
  async recordActivity(params: {
    taskBoardItemId: string;
    action: TaskBoardActivityAction;
    actorId: string | null;
    data?: Record<string, unknown>;
    /** Users this event enrolls as followers (see `notify`). */
    alsoSubscribe?: (string | null | undefined)[];
  }): Promise<void> {
    const id = generatePrefixedId("act");
    await this.db
      .insertInto("task_board_activity")
      .values({
        id,
        task_board_item_id: params.taskBoardItemId,
        action: params.action,
        actor_id: params.actorId,
        data: params.data ? JSON.stringify(params.data) : null,
        occurred_at: new Date().toISOString(),
      })
      .execute();
    announceBoardMoves([{ ...params, id }]);
    await this.fanOut([params]);
  }

  /** Inbox + digest fan-out for the entries that earn one. Never throws — the
   *  activity row has already committed. */
  private async fanOut(
    entries: {
      taskBoardItemId: string;
      action: string;
      actorId: string | null;
      alsoSubscribe?: (string | null | undefined)[];
    }[],
  ): Promise<void> {
    for (const entry of entries) {
      const type = notifiedType(entry.action);
      if (!type) continue;
      await notify({
        db: this.db,
        taskBoardItemId: entry.taskBoardItemId,
        type,
        actorId: entry.actorId,
        alsoSubscribe: entry.alsoSubscribe,
      });
    }
  }

  /** Resolve a legacy review token to its claim for a task. Null when the token
   *  doesn't belong to this task.
   *
   *  LEGACY: claims are no longer written — reviewer identity is an HMAC now
   *  (`tools/task-board/review-token.ts`). This only serves runs dispatched
   *  before that deploy; delete it with the table once they've drained. */
  async resolveReviewClaimByToken(
    taskBoardItemId: string,
    token: string,
  ): Promise<{ reviewer: string; cycleAt: Date } | null> {
    const row = await this.db
      .selectFrom("task_board_review_claims")
      .select(["reviewer", "cycle_at"])
      .where("task_board_item_id", "=", taskBoardItemId)
      .where("token", "=", token)
      .executeTakeFirst();
    return row ? { reviewer: row.reviewer, cycleAt: row.cycle_at } : null;
  }

  /** Append several activity events in one insert — same semantics as
   *  `recordActivity`, batched so a caller earning multiple timeline entries
   *  from one change (e.g. a status+assignee+tags update) pays a single DB
   *  round-trip instead of one per entry. */
  async recordActivities(
    entries: {
      taskBoardItemId: string;
      action: TaskBoardActivityAction;
      actorId: string | null;
      data?: Record<string, unknown>;
      /** Users this event enrolls as followers (see `notify`). */
      alsoSubscribe?: (string | null | undefined)[];
    }[],
  ): Promise<void> {
    if (entries.length === 0) return;
    const now = new Date().toISOString();
    const fresh: typeof entries = [];
    for (const entry of entries) {
      const coalesced =
        COALESCED_ACTIONS.has(entry.action) &&
        (await this.touchRecentActivity(entry, now));
      if (!coalesced) fresh.push(entry);
    }
    if (fresh.length === 0) return;
    const rows = fresh.map((params) => ({
      ...params,
      id: generatePrefixedId("act"),
    }));
    await this.db
      .insertInto("task_board_activity")
      .values(
        rows.map((params) => ({
          id: params.id,
          task_board_item_id: params.taskBoardItemId,
          action: params.action,
          actor_id: params.actorId,
          data: params.data ? JSON.stringify(params.data) : null,
          occurred_at: now,
        })),
      )
      .execute();
    announceBoardMoves(rows);
    await this.fanOut(fresh);
  }

  /**
   * Move this actor's recent entry of the same action to `now`, if there is
   * one. True when it landed, meaning no new row is needed.
   *
   * Writing prose is a stream of saves, not a stream of events: the dialog
   * autosaves as you type, so one paragraph used to leave a dozen identical
   * "updated the description" lines burying everything else on the timeline.
   */
  private async touchRecentActivity(
    entry: { taskBoardItemId: string; action: string; actorId: string | null },
    now: string,
  ): Promise<boolean> {
    const since = new Date(
      Date.parse(now) - ACTIVITY_COALESCE_WINDOW_MS,
    ).toISOString();
    const result = await this.db
      .updateTable("task_board_activity")
      .set({ occurred_at: new Date(now) })
      .where(
        "id",
        "=",
        this.db
          .selectFrom("task_board_activity")
          .select("id")
          .where("task_board_item_id", "=", entry.taskBoardItemId)
          .where("action", "=", entry.action as TaskBoardActivityAction)
          .where((eb) =>
            entry.actorId === null
              ? eb("actor_id", "is", null)
              : eb("actor_id", "=", entry.actorId),
          )
          .where("occurred_at", ">=", new Date(since))
          .orderBy("occurred_at", "desc")
          .limit(1),
      )
      .executeTakeFirst();
    return (result.numUpdatedRows ?? 0n) > 0n;
  }

  /** A task's activity, oldest first (timeline order). Tenant-scoped through
   *  the task, which is the only thing carrying an org. */
  async listActivity(
    taskBoardItemId: string,
    organizationId: string,
  ): Promise<TaskBoardActivity[]> {
    const rows = await this.db
      .selectFrom("task_board_activity as a")
      .innerJoin("task_board_items as item", "item.id", "a.task_board_item_id")
      .selectAll("a")
      .where("item.organization_id", "=", organizationId)
      .where("a.task_board_item_id", "=", taskBoardItemId)
      .orderBy("a.occurred_at", "asc")
      .execute();
    return rows.map((row) => ({
      id: row.id,
      taskBoardItemId: row.task_board_item_id,
      action: row.action,
      actorId: row.actor_id,
      data:
        typeof row.data === "string" ? JSON.parse(row.data) : (row.data ?? {}),
      occurredAt:
        row.occurred_at instanceof Date
          ? row.occurred_at.toISOString()
          : row.occurred_at,
    }));
  }

  /** A null actor is a machine path; a `reason` marks a move that meant something
   *  other than "not done" (Rerun-from-Done stamps `reason: "rerun"`).
   *  Sending a card back from Post-deploy Validation counts as leaving Done:
   *  that is where a merged PR lands (`merged` was, on the previous board). */
  async hasHumanRejectedDone(
    taskBoardItemId: string,
    organizationId: string,
  ): Promise<boolean> {
    const laneLeft = sql<string>`a.data->>'from'`;
    const laneEntered = sql<string>`a.data->>'to'`;
    const moveReason = sql<string>`a.data->>'reason'`;
    const byMember = "a.actor_id";

    const override = await this.db
      .selectFrom("task_board_activity as a")
      .innerJoin("task_board_items as item", "item.id", "a.task_board_item_id")
      .select("a.id")
      .where("item.organization_id", "=", organizationId)
      .where("a.task_board_item_id", "=", taskBoardItemId)
      .where("a.action", "=", "status_changed")
      .where(byMember, "is not", null)
      .where((eb) =>
        eb.or([
          eb(laneLeft, "in", [LANES.done, "merged"]),
          // Moving on to Done agrees with the ship; anything else sends it back.
          eb.and([
            eb(laneLeft, "=", LANES.shipped),
            eb(laneEntered, "not in", [LANES.done, LANES.archive]),
          ]),
        ]),
      )
      .where(moveReason, "is", null)
      .limit(1)
      .executeTakeFirst();
    return override !== undefined;
  }

  /** A task's comments, oldest first (thread order). Tenant-scoped through the
   *  task, which is the only thing carrying an org. Flat — the caller nests
   *  roots and replies by `parentId`. */
  async listComments(
    taskBoardItemId: string,
    organizationId: string,
  ): Promise<TaskBoardComment[]> {
    const rows = await this.db
      .selectFrom("task_board_comments as c")
      .innerJoin("task_board_items as item", "item.id", "c.task_board_item_id")
      .selectAll("c")
      .where("item.organization_id", "=", organizationId)
      .where("c.task_board_item_id", "=", taskBoardItemId)
      .orderBy("c.created_at", "asc")
      .execute();
    return rows.map((row) => commentFromDbRow(row));
  }

  /** Post a comment (or a reply, when `parentId` is set). Returns null when the
   *  task isn't in this org, so a caller can't comment across tenants. */
  async createComment(params: {
    taskBoardItemId: string;
    organizationId: string;
    parentId?: string | null;
    authorId: string;
    /** The agent run writing it, when one is. */
    threadId?: string | null;
    /** Omitted: a reply takes the audience of the comment it answers, and a
     *  root is for humans. */
    audience?: TaskCommentAudience;
    body: string;
  }): Promise<TaskBoardComment | null> {
    const task = await this.db
      .selectFrom("task_board_items")
      .select("id")
      .where("id", "=", params.taskBoardItemId)
      .where("organization_id", "=", params.organizationId)
      .executeTakeFirst();
    if (!task) return null;

    // A reply hangs off a root of the same task; replying to a reply would give
    // the UI a depth it can't render, so flatten it onto the root.
    let parentId: string | null = null;
    let audience = params.audience ?? "human";
    if (params.parentId) {
      const parent = await this.db
        .selectFrom("task_board_comments")
        .select(["id", "parent_id", "audience"])
        .where("id", "=", params.parentId)
        .where("task_board_item_id", "=", params.taskBoardItemId)
        .executeTakeFirst();
      if (!parent) return null;
      parentId = parent.parent_id ?? parent.id;
      audience = params.audience ?? parent.audience;
    }

    const row = await this.db
      .insertInto("task_board_comments")
      .values({
        id: generatePrefixedId("cmt"),
        task_board_item_id: params.taskBoardItemId,
        parent_id: parentId,
        author_id: params.authorId,
        thread_id: params.threadId ?? null,
        audience,
        body: params.body,
      })
      .returningAll()
      .executeTakeFirstOrThrow();
    return commentFromDbRow(row);
  }

  /** Edit a comment's body and/or a thread's resolved flag. Null when the
   *  comment isn't in this org, or a body edit is attempted by someone other
   *  than its author — resolving a thread is a shared, not an authored,
   *  action, so that one is open to anyone with access to the task. */
  async updateComment(params: {
    id: string;
    organizationId: string;
    callerId: string;
    body?: string;
    resolved?: boolean;
  }): Promise<TaskBoardComment | null> {
    const existing = await this.commentInOrg(params.id, params.organizationId);
    if (!existing) return null;
    if (params.body !== undefined && existing.authorId !== params.callerId) {
      return null;
    }
    // resolved is a thread property (see migration 159) — only a root carries
    // it, so resolving a reply would silently no-op the intent.
    if (params.resolved !== undefined && existing.parentId !== null) {
      return null;
    }

    const row = await this.db
      .updateTable("task_board_comments")
      .set({
        ...(params.body === undefined ? {} : { body: params.body }),
        ...(params.resolved === undefined ? {} : { resolved: params.resolved }),
        updated_at: new Date().toISOString(),
      })
      .where("id", "=", params.id)
      .returningAll()
      .executeTakeFirst();
    return row ? commentFromDbRow(row) : null;
  }

  /** Delete a comment; a root takes its replies with it (FK cascade). False
   *  when the comment isn't in this org, or isn't the caller's own — except a
   *  Super Agent comment, which nobody's `authorId` ever matches, so any org
   *  member (already access-checked) may remove it; it's working for the org,
   *  not a person whose comment they shouldn't be able to erase. */
  async deleteComment(
    id: string,
    organizationId: string,
    callerId: string,
  ): Promise<boolean> {
    const existing = await this.commentInOrg(id, organizationId);
    if (!existing) return false;
    if (
      existing.authorId !== callerId &&
      existing.authorId !== SUPER_AGENT_ASSIGNEE_ID
    ) {
      return false;
    }
    await this.db
      .deleteFrom("task_board_comments")
      .where("id", "=", id)
      .execute();
    return true;
  }

  /** The Super Agent's comment a board run's thread on the card hangs off,
   *  on a card of `organizationId` only. Written once per run. */
  async createRunRoot(params: {
    taskBoardItemId: string;
    organizationId: string;
    threadId: string;
    body: string;
  }): Promise<void> {
    await this.db
      .insertInto("task_board_comments")
      .columns([
        "id",
        "task_board_item_id",
        "author_id",
        "thread_id",
        "audience",
        "body",
      ])
      .expression(
        this.db
          .selectFrom("task_board_items")
          .select([
            sql<string>`${runRootCommentId(params.threadId)}::text`.as("id"),
            "id as task_board_item_id",
            sql<string>`${SUPER_AGENT_ASSIGNEE_ID}::text`.as("author_id"),
            sql<string>`${params.threadId}::text`.as("thread_id"),
            sql<string>`'human'`.as("audience"),
            sql<string>`${params.body}::text`.as("body"),
          ])
          .where("id", "=", params.taskBoardItemId)
          .where("organization_id", "=", params.organizationId),
      )
      .onConflict((oc) => oc.column("id").doNothing())
      .execute();
  }

  /** Tie a comment to the agent run it started or speaks to. */
  async setCommentThread(
    id: string,
    organizationId: string,
    threadId: string,
  ): Promise<void> {
    await this.db
      .updateTable("task_board_comments")
      .set({ thread_id: threadId })
      .where("id", "=", id)
      .where(
        "task_board_item_id",
        "in",
        this.db
          .selectFrom("task_board_items")
          .select("id")
          .where("organization_id", "=", organizationId),
      )
      .execute();
  }

  async getComment(
    id: string,
    organizationId: string,
  ): Promise<TaskBoardComment | null> {
    const row = await this.db
      .selectFrom("task_board_comments as c")
      .innerJoin("task_board_items as item", "item.id", "c.task_board_item_id")
      .selectAll("c")
      .where("c.id", "=", id)
      .where("item.organization_id", "=", organizationId)
      .executeTakeFirst();
    return row ? commentFromDbRow(row) : null;
  }

  private async commentInOrg(
    id: string,
    organizationId: string,
  ): Promise<{ authorId: string; parentId: string | null } | null> {
    const row = await this.db
      .selectFrom("task_board_comments as c")
      .innerJoin("task_board_items as item", "item.id", "c.task_board_item_id")
      .select(["c.id", "c.author_id", "c.parent_id"])
      .where("c.id", "=", id)
      .where("item.organization_id", "=", organizationId)
      .executeTakeFirst();
    return row ? { authorId: row.author_id, parentId: row.parent_id } : null;
  }

  private itemFromDbRow(row: {
    harness_id?: TaskBoardHarnessId;
    id: string;
    organization_id: string;
    title: string;
    description: string | null;
    status: string;
    priority: string;
    type?: string;
    assignee_id: string | null;
    assigned_by: string | null;
    repo: string | null;
    repository_id?: string | null;
    virtual_mcp_id?: string | null;
    sprint_id?: string | null;
    due_date: string | Date | null;
    external_url?: string | null;
    preview_routes?: string[] | null;
    source?: "jira" | null;
    sort_order: number;
    key_seq: number;
    retry_attempts?: number;
    review_cycle_started_at?: string | Date | null;
    parent_id?: string | null;
    is_epic?: boolean;
    created_by: string;
    created_at: string | Date;
    updated_by: string;
    updated_at: string | Date;
  }): TaskBoardItem {
    return {
      id: row.id,
      organizationId: row.organization_id,
      title: row.title,
      description: row.description,
      status: row.status as TaskBoardItemStatus,
      priority: row.priority as TaskBoardItemPriority,
      type: (row.type ?? DEFAULT_TASK_TYPE) as TaskBoardItemType,
      assigneeId: row.assignee_id,
      assignedBy: row.assigned_by,
      harnessId: row.harness_id ?? "claude-code",
      parentId: row.parent_id ?? null,
      isEpic: row.is_epic ?? false,
      repo: row.repo,
      repositoryId: row.repository_id ?? null,
      virtualMcpId: row.virtual_mcp_id ?? null,
      sprintId: row.sprint_id ?? null,
      dueDate:
        row.due_date instanceof Date
          ? row.due_date.toISOString()
          : row.due_date,
      externalUrl: row.external_url ?? null,
      previewRoutes: row.preview_routes ?? [],
      source: row.source ?? null,
      sortOrder: row.sort_order,
      keySeq: row.key_seq,
      retryAttempts: row.retry_attempts ?? 0,
      reviewCycleStartedAt:
        row.review_cycle_started_at instanceof Date
          ? row.review_cycle_started_at.toISOString()
          : (row.review_cycle_started_at ?? null),
      // Populated by attachRefs for reads; null/empty for a fresh create.
      threads: [],
      tags: [],
      reviewVerdicts: [],
      statusSince: null,
      createdBy: row.created_by,
      createdAt:
        row.created_at instanceof Date
          ? row.created_at.toISOString()
          : row.created_at,
      updatedBy: row.updated_by,
      updatedAt:
        row.updated_at instanceof Date
          ? row.updated_at.toISOString()
          : row.updated_at,
    };
  }
}
/** A rejected epic or subtask change; the message is for the caller. */
export class TaskBoardHierarchyError extends Error {
  override name = "TaskBoardHierarchyError";
}

/**
 * Whether a card may sit under `parentId`. The parent row is locked, so two
 * concurrent moves can't combine into a shape neither would be allowed alone.
 *
 * The board nests three levels at most: epic, card, subtask. An epic takes no
 * parent, a subtask's parent is a card that is not itself a subtask, and a
 * card with subtasks can't become one. Those rules already rule out cycles;
 * the ancestor walk keeps that true if they loosen.
 */
async function assertParentAllowed(
  db: Kysely<Database>,
  params: {
    organizationId: string;
    /** Null for a card being created, which has no children yet. */
    childId: string | null;
    childIsEpic: boolean;
    parentId: string;
  },
): Promise<void> {
  const { organizationId, childId, parentId } = params;
  if (parentId === childId) {
    throw new TaskBoardHierarchyError("A card can't be its own parent.");
  }
  if (params.childIsEpic) {
    throw new TaskBoardHierarchyError("An epic can't have a parent.");
  }
  const parent = await db
    .selectFrom("task_board_items")
    .select(["id", "parent_id", "is_epic"])
    .where("id", "=", parentId)
    .where("organization_id", "=", organizationId)
    .where("dismissed_at", "is", null)
    .where("source", "is", null)
    .forUpdate()
    .executeTakeFirst();
  if (!parent) {
    throw new TaskBoardHierarchyError(`Parent card not found: ${parentId}`);
  }
  if (parent.is_epic) return;

  if (parent.parent_id) {
    const grandparent = await db
      .selectFrom("task_board_items")
      .select("is_epic")
      .where("id", "=", parent.parent_id)
      .where("organization_id", "=", organizationId)
      .executeTakeFirst();
    if (grandparent && !grandparent.is_epic) {
      throw new TaskBoardHierarchyError(
        "A subtask can't have subtasks of its own.",
      );
    }
  }
  if (!childId) return;

  const child = await db
    .selectFrom("task_board_items")
    .select("id")
    .where("organization_id", "=", organizationId)
    .where("parent_id", "=", childId)
    .limit(1)
    .executeTakeFirst();
  if (child) {
    throw new TaskBoardHierarchyError(
      "A card with subtasks can't become a subtask.",
    );
  }

  // UNION, not UNION ALL: it stops at a row it has seen, so a cycle written
  // some other way can't loop forever.
  const cycle = await sql<{ id: string }>`
    WITH RECURSIVE ancestors AS (
      SELECT id, parent_id FROM task_board_items
      WHERE id = ${parentId} AND organization_id = ${organizationId}
      UNION
      SELECT t.id, t.parent_id FROM task_board_items t
      JOIN ancestors a ON t.id = a.parent_id
      WHERE t.organization_id = ${organizationId}
    )
    SELECT id FROM ancestors WHERE id = ${childId} LIMIT 1
  `.execute(db);
  if (cycle.rows.length > 0) {
    throw new TaskBoardHierarchyError(
      "That parent is already under this card.",
    );
  }
}

/**
 * Resolve a parent or epic change on `id` into the columns to write.
 *
 * Making a card an epic lifts it out of its parent. Turning an epic back into
 * a card releases its children to the top level: under a plain card they
 * would become hidden subtasks, and their own subtasks would sit a level
 * deeper than anything shows.
 */
async function applyHierarchy(
  db: Kysely<Database>,
  id: string,
  organizationId: string,
  change: { parentId?: string | null; isEpic?: boolean },
): Promise<{ parent_id: string | null; is_epic: boolean }> {
  const current = await db
    .selectFrom("task_board_items")
    .select(["parent_id", "is_epic"])
    .where("id", "=", id)
    .where("organization_id", "=", organizationId)
    .forUpdate()
    .executeTakeFirst();
  if (!current) throw new Error(`Task board item not found: ${id}`);

  const isEpic = change.isEpic ?? current.is_epic;
  if (isEpic && change.parentId) {
    throw new TaskBoardHierarchyError("An epic can't have a parent.");
  }
  if (current.is_epic && !isEpic) {
    await db
      .updateTable("task_board_items")
      .set({ parent_id: null })
      .where("organization_id", "=", organizationId)
      .where("parent_id", "=", id)
      .execute();
  }
  const parentId = isEpic
    ? null
    : change.parentId !== undefined
      ? change.parentId
      : current.parent_id;
  if (parentId && parentId !== current.parent_id) {
    await assertParentAllowed(db, {
      organizationId,
      childId: id,
      childIsEpic: isEpic,
      parentId,
    });
  }
  return { parent_id: parentId, is_epic: isEpic };
}
