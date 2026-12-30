/**
 * Reading a board's issues in bulk into its channel conversation: the
 * backfill of a newly picked board. What changes later is the webhook's.
 *
 * A page is one JQL search over the board's scope with the fields a thread
 * is made of, the comments past the embedded page, and the page's
 * changelogs in one bulk read; then PR 2a's mapper and the same writes as
 * the webhook's (`channel-ingest.ts`).
 *
 * An older read must not land over a newer one the webhook wrote meanwhile:
 * an issue whose thread was written after the page was read is left alone
 * (`messageWrittenAt`). A write between that check and this one is lost until
 * the issue's next event.
 */

import type { ChannelEvent, ChannelsStorage } from "@/storage/channels";
import {
  type Board,
  boardIssueEvents,
  ingestInBatches,
  type JiraChannelDeps,
  type JiraChannelTarget,
  loadBoards,
  ownAccountId,
  projectOnBoard,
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

export interface JiraSyncDeps extends JiraChannelDeps {
  channels: Pick<
    ChannelsStorage,
    | "ingest"
    | "recordAvatarPaths"
    | "listConversationRaws"
    | "findMessages"
    | "messageWrittenAt"
    | "mergeConversationCursor"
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
}

const message = (err: unknown) =>
  err instanceof Error ? err.message : String(err);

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
  };
}

/** The backfill's search: the board's issues updated in the last `days`. */
export const backfillJql = (scopeJql: string, days: number) =>
  `(${scopeJql}) AND updated >= -${days}d ORDER BY updated DESC`;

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
