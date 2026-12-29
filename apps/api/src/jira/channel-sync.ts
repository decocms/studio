/**
 * Reading a board's issues in bulk into its channel conversation, for what
 * webhooks don't cover: the backfill of a newly picked board, the
 * reconciliation sweep (webhooks Jira dropped, or nobody configured), and
 * the weekly sweep for issues gone from a board.
 *
 * A page is one JQL search over the board's scope with the fields a thread
 * is made of, the comments past the embedded page, and the page's
 * changelogs in one bulk read; then PR 2a's mapper and the same writes as
 * the webhook's (`channel-ingest.ts`).
 *
 * An older read must not land over a newer one the webhook wrote meanwhile:
 * an issue whose thread was written after the page was read is left alone
 * (`messageWrittenAt`). The narrow window left (a write between that check
 * and this one) only holds a read older than an update made after the page
 * was read, and the board's cursor never moves past the read: the next
 * sweep reads that issue again.
 */

import type { ChannelEvent, ChannelsStorage } from "@/storage/channels";
import {
  type Board,
  boardIssueEvents,
  deleteEvent,
  ingestInBatches,
  type JiraChannelDeps,
  type JiraChannelTarget,
  loadBoards,
  ownAccountId,
  projectOnBoard,
  rethrowTransient,
} from "./channel-ingest";
import {
  issueThreadId,
  type JiraParsedIssue,
  jiraPeopleEvents,
  parseJiraIssue,
  unnamedMentionIds,
} from "./channel-mapper";
import { type JiraChannelIssueRead, JiraUserDirectory } from "./client";

export const BACKFILL_DEFAULT_DAYS = 90;

/** The sweep reads this far before its cursor: Jira's index lags a little. */
const SWEEP_OVERLAP_MS = 10 * 60 * 1000;

/** A board the sweep never read starts this far back (history is the backfill's). */
const SWEEP_FIRST_WINDOW_MS = 15 * 60 * 1000;

/** Pages of 100 issues per board per sweep tick. */
const SWEEP_MAX_PAGES = 10;

/** Pages of ids (5000 each) per board per delete sweep. */
const DELETE_MAX_PAGES = 20;

/** A thread written this recently may not be in Jira's search index yet. */
const DELETE_GRACE_MS = 60 * 60 * 1000;

/** What the backfill and the sweep keep on a board's conversation (`raw.cursor`). */
export interface BoardCursor {
  /** Every issue updated before this is in. */
  at?: string;
  backfill?: {
    days: number;
    startedAt: string;
    finishedAt: string | null;
    issues: number;
  };
}

export interface JiraSyncDeps extends JiraChannelDeps {
  channels: Pick<
    ChannelsStorage,
    | "ingest"
    | "recordAvatarPaths"
    | "messageFiles"
    | "listConversationRaws"
    | "findMessages"
    | "messageWrittenAt"
    | "mergeConversationCursor"
    | "listThreadRoots"
    | "connectionAccounts"
  >;
}

export interface BoardPageResult {
  nextPageToken: string | null;
  /** Issues the search returned. */
  read: number;
  /** Issues written to the board's conversation. */
  written: number;
  /** Issues left alone: written after the page was read, or off the board. */
  skipped: number;
  /** The last issue's `updated`, as ISO: the search's order decides which. */
  lastUpdated: string | null;
}

function cursorOf(board: Board): BoardCursor {
  const cursor = board.cursor;
  return cursor && typeof cursor === "object" ? (cursor as BoardCursor) : {};
}

const message = (err: unknown) =>
  err instanceof Error ? err.message : String(err);

function updatedOf(parsed: JiraParsedIssue): string | null {
  const value = parsed.issue.fields.updated;
  if (!value) return null;
  const at = Date.parse(value.replace(/([+-]\d{2})(\d{2})$/, "$1:$2"));
  return Number.isFinite(at) ? new Date(at).toISOString() : null;
}

/** An issue as the search sent it, with what it embedded of its comments. */
function embeddedComments(issue: unknown): {
  id: string | null;
  comments: unknown[];
  complete: boolean;
} {
  const raw = issue as {
    id?: unknown;
    fields?: { comment?: { comments?: unknown; total?: unknown } | null };
  } | null;
  const id = typeof raw?.id === "string" ? raw.id : null;
  const embedded = raw?.fields?.comment;
  const comments = Array.isArray(embedded?.comments) ? embedded.comments : [];
  const total = typeof embedded?.total === "number" ? embedded.total : 0;
  return { id, comments, complete: comments.length >= total };
}

/**
 * One page of a search over a board's scope, read and written into the
 * board's conversation. `jql` must already be narrowed to the board.
 */
export async function syncBoardPage(
  deps: JiraSyncDeps,
  target: JiraChannelTarget,
  board: Board,
  page: { jql: string; nextPageToken?: string; sprintFieldId: string | null },
): Promise<BoardPageResult> {
  const readAt = deps.now?.() ?? new Date();
  const found = await deps.client.searchChannelIssues({
    jql: page.jql,
    nextPageToken: page.nextPageToken,
    sprintFieldId: page.sprintFieldId,
  });
  const issues = found.issues.map((issue) => ({
    issue,
    ...embeddedComments(issue),
  }));
  const ids = issues.flatMap((i) => (i.id ? [i.id] : []));
  const changelogs = await deps.client.bulkChangelogs(ids);
  const parsed: JiraParsedIssue[] = [];
  let skipped = 0;
  for (const entry of issues) {
    if (!entry.id) {
      skipped++;
      continue;
    }
    let comments = { comments: entry.comments, complete: entry.complete };
    if (!entry.complete) {
      comments = await deps.client.listChannelComments(entry.id);
    }
    const read: JiraChannelIssueRead = {
      issue: entry.issue,
      comments: comments.comments,
      commentsComplete: comments.complete,
      changelog: changelogs.get(entry.id) ?? [],
    };
    try {
      parsed.push(parseJiraIssue(read));
    } catch (err) {
      skipped++;
      console.warn(
        `[jira-channel] issue ${entry.id} of ${board.conversationId} not read: ${message(err)}`,
      );
    }
  }
  const lastUpdated = parsed.length ? updatedOf(parsed.at(-1)!) : null;

  const written = await deps.channels.messageWrittenAt(
    target.organizationId,
    target.connectionId,
    board.conversationId,
    parsed.map((p) => issueThreadId(p.issue.id)),
  );
  const fresh = parsed.filter((p) => {
    const at = written.get(issueThreadId(p.issue.id));
    return projectOnBoard(p, board) && !(at && at > readAt);
  });
  skipped += parsed.length - fresh.length;

  const stored = await deps.channels.findMessages(
    target.organizationId,
    target.connectionId,
    [board.conversationId],
    { threadIds: fresh.map((p) => issueThreadId(p.issue.id)) },
  );
  // Read only when the page has an issue to write.
  let account: string | null | undefined;
  const names = await new JiraUserDirectory(deps.client).resolve(
    fresh.flatMap(unnamedMentionIds),
  );
  const events: ChannelEvent[] = [];
  let people = false;
  for (const issue of fresh) {
    const thread = issueThreadId(issue.issue.id);
    account ??= await ownAccountId(deps, target);
    const own = jiraPeopleEvents(issue);
    people ||= own.length > 0;
    events.push(
      ...own,
      ...boardIssueEvents(
        issue,
        stored.filter((m) => m.threadId === thread),
        {
          siteUrl: target.siteUrl,
          conversationId: board.conversationId,
          ownAccountId: account,
          names,
        },
      ),
    );
  }
  await ingestInBatches(deps, target, events);
  if (people) await deps.afterPeople?.();
  return {
    nextPageToken: found.nextPageToken,
    read: found.issues.length,
    written: fresh.length,
    skipped,
    lastUpdated,
  };
}

/** The backfill's search: the board's issues updated in the last `days`. */
export const backfillJql = (scopeJql: string, days: number) =>
  `(${scopeJql}) AND updated >= -${days}d ORDER BY updated DESC`;

/**
 * The sweep's search: what changed since `since`, oldest first, so a sweep
 * cut short moves its cursor to where it stopped. Relative minutes, since an
 * absolute JQL date reads in the credential account's time zone.
 */
function sweepJql(scopeJql: string, since: Date, now: Date): string {
  const minutes = Math.max(
    1,
    Math.ceil((now.getTime() - since.getTime()) / 60_000),
  );
  return `(${scopeJql}) AND updated >= "-${minutes}m" ORDER BY updated ASC`;
}

/** The connection's boards with their refreshed conversations written. */
export async function readBoards(
  deps: JiraSyncDeps,
  target: JiraChannelTarget,
  now: Date,
): Promise<{ boards: Board[]; errors: string[] }> {
  const { boards, errors } = await loadBoards(deps, target, now);
  await ingestInBatches(
    deps,
    target,
    boards.flatMap((b) => (b.refreshed ? [b.refreshed] : [])),
  );
  return { boards, errors };
}

export interface SweepResult {
  boards: number;
  written: number;
  errors: string[];
  /** The oldest board cursor after the sweep: everything before it is in. */
  cursorAt: string | null;
}

/**
 * The reconciliation sweep of one connection: each board's issues updated
 * since its cursor (less `SWEEP_OVERLAP_MS`), written, and the cursor moved
 * to when the search began, or to the last issue read when the pages ran
 * out first. A board that fails is named in `errors`; a 429 or 5xx throws.
 */
export async function sweepJiraConnection(
  deps: JiraSyncDeps,
  target: JiraChannelTarget,
  opts: {
    sprintFieldId: string | null;
    copyPending?: (board: Board) => Promise<void>;
  },
): Promise<SweepResult> {
  const now = deps.now?.() ?? new Date();
  const { boards, errors } = await readBoards(deps, target, now);
  const result: SweepResult = {
    boards: boards.length,
    written: 0,
    errors,
    cursorAt: null,
  };
  const cursors: string[] = [];
  for (const board of boards) {
    const cursor = cursorOf(board);
    const since = cursor.at
      ? new Date(Date.parse(cursor.at) - SWEEP_OVERLAP_MS)
      : new Date(now.getTime() - SWEEP_FIRST_WINDOW_MS);
    const jql = sweepJql(board.scopeJql, since, now);
    let nextPageToken: string | undefined;
    let last: string | null = null;
    let truncated = false;
    try {
      for (let page = 0; ; page++) {
        if (page >= SWEEP_MAX_PAGES) {
          truncated = true;
          break;
        }
        const read = await syncBoardPage(deps, target, board, {
          jql,
          nextPageToken,
          sprintFieldId: opts.sprintFieldId,
        });
        result.written += read.written;
        last = read.lastUpdated ?? last;
        nextPageToken = read.nextPageToken ?? undefined;
        if (!nextPageToken) break;
      }
    } catch (err) {
      rethrowTransient(err);
      errors.push(`${board.conversationId}: ${message(err)}`);
      if (cursor.at) cursors.push(cursor.at);
      continue;
    }
    const at = truncated ? (last ?? cursor.at) : now.toISOString();
    if (truncated) {
      console.warn(
        `[jira-channel] sweep of ${board.conversationId} stopped after ${SWEEP_MAX_PAGES} pages; the next tick goes on from ${at}`,
      );
    }
    if (at) {
      await deps.channels.mergeConversationCursor(
        target.organizationId,
        target.connectionId,
        board.conversationId,
        { at },
      );
      cursors.push(at);
    }
    await opts.copyPending?.(board);
  }
  result.cursorAt = cursors.sort()[0] ?? null;
  return result;
}

export interface DeleteSweepResult {
  boards: number;
  /** Issue threads deleted. */
  removed: number;
  /** Boards whose scope had more pages than the sweep reads: left as they are. */
  stoppedEarly: string[];
  errors: string[];
}

/**
 * The weekly sweep for issues gone from a board (deleted in Jira, or out of
 * its scope with no webhook to say so): each thread the board's
 * conversation holds whose issue the scope no longer returns loses all its
 * messages. A board whose scope runs past `DELETE_MAX_PAGES` is skipped,
 * since an unread page would read as gone. Threads written in the last hour
 * stay: Jira's search index may not have their issue yet.
 */
export async function sweepJiraDeletes(
  deps: JiraSyncDeps,
  target: JiraChannelTarget,
): Promise<DeleteSweepResult> {
  const now = deps.now?.() ?? new Date();
  const { boards, errors } = await readBoards(deps, target, now);
  const result: DeleteSweepResult = {
    boards: boards.length,
    removed: 0,
    stoppedEarly: [],
    errors,
  };
  for (const board of boards) {
    try {
      const inScope = new Set<string>();
      let nextPageToken: string | undefined;
      let complete = false;
      for (let page = 0; page < DELETE_MAX_PAGES; page++) {
        const found = await deps.client.searchIssueIds({
          jql: `(${board.scopeJql})`,
          nextPageToken,
        });
        for (const id of found.ids) inScope.add(id);
        nextPageToken = found.nextPageToken ?? undefined;
        if (!nextPageToken) {
          complete = true;
          break;
        }
      }
      if (!complete) {
        result.stoppedEarly.push(board.conversationId);
        console.warn(
          `[jira-channel] delete sweep of ${board.conversationId} stopped after ${DELETE_MAX_PAGES} pages of ids; nothing removed there`,
        );
        continue;
      }
      const roots = await deps.channels.listThreadRoots(
        target.organizationId,
        target.connectionId,
        board.conversationId,
        "issue:",
        new Date(now.getTime() - DELETE_GRACE_MS),
      );
      const gone = roots.filter(
        (id) => !inScope.has(id.slice("issue:".length)),
      );
      if (gone.length === 0) continue;
      const stored = await deps.channels.findMessages(
        target.organizationId,
        target.connectionId,
        [board.conversationId],
        { threadIds: gone },
      );
      await ingestInBatches(
        deps,
        target,
        stored.map((m) => deleteEvent(m.conversationId, m.id)),
      );
      result.removed += gone.length;
    } catch (err) {
      rethrowTransient(err);
      result.errors.push(`${board.conversationId}: ${message(err)}`);
    }
  }
  return result;
}
