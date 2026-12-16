/**
 * One Jira issue into its site's channel connection: what the webhook runs
 * per event, and what the backfill and the reconciliation sweep will call.
 *
 * The issue is always read back from Jira with the connection's credential;
 * a webhook only says which issue to read. Each of the connection's board
 * conversations gets the issue's thread when the issue matches the board's
 * scope (its filter's JQL, cached on the conversation for an hour) and loses
 * it when it no longer does. Every message is sent with `restore`, so an
 * issue that comes back to a board shows again.
 */

import type { Kysely } from "kysely";
import { z } from "zod";
import type { ChannelEvent, ChannelsStorage } from "@/storage/channels";
import type { Database } from "@/storage/types";
import {
  type ChannelIngestDeps,
  ingestChannelEvents,
} from "@/tools/channels/ingest-events";
import { type JiraClient, jiraRetryDelayMs, JiraUserDirectory } from "./client";
import {
  boardConversationEvent,
  issueThreadId,
  type JiraParsedIssue,
  jiraIssueEvents,
  jiraPeopleEvents,
  parseJiraIssue,
  unnamedMentionIds,
} from "./channel-mapper";

/** How long a board's scope is trusted before it is read again. */
const BOARD_SCOPE_MAX_AGE_MS = 60 * 60 * 1000;

/** Events per `ingest` call. */
const INGEST_BATCH_SIZE = 500;

const BOARD_ID = /^board:(\d+)$/;

/** What ingestion caches on a board's conversation (`raw`). */
const BoardRawSchema = z.object({
  scopeJql: z.string().min(1),
  scopeJqlAt: z.iso.datetime({ offset: true }),
  projectKeys: z.array(z.string()),
});

export interface JiraChannelDeps {
  channels: Pick<
    ChannelsStorage,
    "ingest" | "recordAvatarPaths" | "listConversationRaws" | "findMessages"
  >;
  /** What every source's events go through (`ingestChannelEvents`). */
  db: Kysely<Database>;
  /** The org's files, where a deleted message's copies go from; null keeps them. */
  orgFs?: ChannelIngestDeps["orgFs"];
  client: JiraClient;
  /** Runs once people were stored (the avatar pass). */
  afterPeople?: () => Promise<void>;
  /**
   * Runs once attachment messages were stored, with their ids, to copy
   * their files (`channel-media.ts`). Never throws.
   */
  copyMedia?: (conversationId: string, messageIds: string[]) => Promise<void>;
  now?: () => Date;
}

export interface JiraChannelTarget {
  organizationId: string;
  connectionId: string;
  /** The site the connection reads, normalized (`https://<host>`). */
  siteUrl: string;
}

export interface JiraIngestResult {
  /** Board conversations that hold the issue's thread now. */
  on: string[];
  /** Board conversations it was removed from. */
  removed: string[];
  /** Boards skipped: their scope couldn't be read, so nothing changed there. */
  errors: string[];
}

export interface Board {
  conversationId: string;
  scopeJql: string;
  projectKeys: string[];
  /** The conversation as just read from Jira, when its cache was stale. */
  refreshed: ChannelEvent | null;
  /** How far the backfill and the sweep read (`raw.cursor`), as stored. */
  cursor: unknown;
}

/** A board conversation's cached scope while fresh; null when it must be read again. */
export function cachedBoardScope(
  raw: unknown,
  now: Date,
): { scopeJql: string; projectKeys: string[] } | null {
  const cached = BoardRawSchema.safeParse(raw);
  if (
    !cached.success ||
    now.getTime() - Date.parse(cached.data.scopeJqlAt) >= BOARD_SCOPE_MAX_AGE_MS
  ) {
    return null;
  }
  return {
    scopeJql: cached.data.scopeJql,
    projectKeys: cached.data.projectKeys,
  };
}

const message = (err: unknown) =>
  err instanceof Error ? err.message : String(err);

/** A 429 or a 5xx: the whole run is retried, not one board skipped. */
export function rethrowTransient(err: unknown): void {
  if (jiraRetryDelayMs(err) !== null) throw err;
}

async function boardConversationIds(
  deps: JiraChannelDeps,
  target: JiraChannelTarget,
): Promise<string[]> {
  const rows = await deps.channels.listConversationRaws(
    target.organizationId,
    target.connectionId,
  );
  return rows.flatMap((row) => (BOARD_ID.test(row.id) ? [row.id] : []));
}

/**
 * The connection's boards with their scope, read again from Jira when the
 * cached one is stale; a board whose scope can't be read is in `errors`.
 */
export async function loadBoards(
  deps: JiraChannelDeps,
  target: JiraChannelTarget,
  now: Date,
): Promise<{ boards: Board[]; errors: string[] }> {
  const rows = await deps.channels.listConversationRaws(
    target.organizationId,
    target.connectionId,
  );
  const boards: Board[] = [];
  const errors: string[] = [];
  for (const row of rows) {
    const boardId = BOARD_ID.exec(row.id)?.[1];
    if (!boardId) continue;
    const cached = cachedBoardScope(row.raw, now);
    if (cached) {
      boards.push({
        conversationId: row.id,
        ...cached,
        refreshed: null,
        cursor: row.raw?.cursor,
      });
      continue;
    }
    try {
      const board = await deps.client.getChannelBoard(boardId);
      boards.push({
        conversationId: row.id,
        scopeJql: board.scopeJql,
        projectKeys: board.projectKeys,
        refreshed: boardConversationEvent(
          { host: new URL(target.siteUrl).host },
          board,
          now,
          row.raw?.cursor,
        ),
        cursor: row.raw?.cursor,
      });
    } catch (err) {
      rethrowTransient(err);
      errors.push(`${row.id}: ${message(err)}`);
    }
  }
  return { boards, errors };
}

/**
 * Writes `events` at most `INGEST_BATCH_SIZE` at a time, then hands the
 * attachment messages written to `copyMedia`.
 */
export async function ingestInBatches(
  deps: JiraChannelDeps,
  target: JiraChannelTarget,
  events: ChannelEvent[],
): Promise<void> {
  for (let at = 0; at < events.length; at += INGEST_BATCH_SIZE) {
    const result = await ingestChannelEvents(
      { db: deps.db, channels: deps.channels, orgFs: deps.orgFs ?? null },
      {
        organizationId: target.organizationId,
        id: target.connectionId,
        source: "jira",
      },
      events.slice(at, at + INGEST_BATCH_SIZE),
    );
    if (!result.ok) {
      throw new Error(
        result.blocked
          ? "The organization is blocked: nothing is ingested."
          : `Studio refused the issue's events: ${result.issues.map((i) => i.message).join("; ")}`,
      );
    }
  }
  if (!deps.copyMedia) return;
  const attached = new Map<string, string[]>();
  for (const event of events) {
    if (event.type !== "message.upsert" || !event.message.attachments?.length)
      continue;
    const { conversation_id, id } = event.message;
    attached.set(conversation_id, [
      ...(attached.get(conversation_id) ?? []),
      id,
    ]);
  }
  for (const [conversationId, ids] of attached) {
    await deps.copyMedia(conversationId, ids);
  }
}

export const deleteEvent = (
  conversationId: string,
  id: string,
): ChannelEvent => ({
  type: "message.delete",
  message: { id, conversation_id: conversationId },
});

async function threadMessages(
  deps: JiraChannelDeps,
  target: JiraChannelTarget,
  conversationIds: string[],
  issueId: string,
) {
  return deps.channels.findMessages(
    target.organizationId,
    target.connectionId,
    conversationIds,
    { threadId: issueThreadId(issueId) },
  );
}

/** Message ids a re-read can drop when Jira no longer has them. */
const PRUNABLE = /^(comment|attachment):/;

/**
 * The issue's messages in a board's conversation it is on, and deletes for
 * the comments and attachments of its stored thread (`stored`) Jira no
 * longer has. Comments only when all were read: one past the cap isn't gone.
 */
export function boardIssueEvents(
  parsed: JiraParsedIssue,
  stored: { conversationId: string; id: string }[],
  opts: {
    siteUrl: string;
    conversationId: string;
    names: ReadonlyMap<string, string>;
  },
): ChannelEvent[] {
  const messages = jiraIssueEvents(parsed, opts);
  const current = new Set(
    messages.flatMap((e) =>
      e.type === "message.upsert" ? [e.message.id] : [],
    ),
  );
  const gone = stored.filter(
    (m) =>
      PRUNABLE.test(m.id) &&
      !current.has(m.id) &&
      (parsed.commentsComplete || !m.id.startsWith("comment:")),
  );
  return [...messages, ...gone.map((m) => deleteEvent(m.conversationId, m.id))];
}

/** The issue's project is one of the board's: the board shows only those. */
export const projectOnBoard = (parsed: JiraParsedIssue, board: Board) => {
  const projectKey = parsed.issue.fields.project?.key ?? null;
  return projectKey !== null && board.projectKeys.includes(projectKey);
};

/**
 * Read the issue from Jira and bring every board conversation of the
 * connection in line with it. A board whose scope can't be read is left as
 * it is and named in `errors`; a 429 or 5xx from Jira throws, to retry.
 */
export async function ingestJiraIssue(
  deps: JiraChannelDeps,
  target: JiraChannelTarget,
  issueId: string,
): Promise<JiraIngestResult> {
  const now = deps.now?.() ?? new Date();
  const { boards, errors } = await loadBoards(deps, target, now);
  const result: JiraIngestResult = { on: [], removed: [], errors };
  const read = await deps.client.getChannelIssue(issueId);
  if (!read) {
    const removed = await deleteJiraIssue(deps, target, issueId);
    const refreshed = boards.flatMap((b) => (b.refreshed ? [b.refreshed] : []));
    await ingestInBatches(deps, target, refreshed);
    return { ...result, removed };
  }
  const parsed = parseJiraIssue(read);
  const names = await new JiraUserDirectory(deps.client).resolve(
    unnamedMentionIds(parsed),
  );
  const people = jiraPeopleEvents(parsed);
  let storedPeople = false;
  for (const board of boards) {
    let on: boolean;
    try {
      on =
        projectOnBoard(parsed, board) &&
        (await deps.client.matchesScope(board.scopeJql, parsed.issue.id));
    } catch (err) {
      rethrowTransient(err);
      errors.push(`${board.conversationId}: ${message(err)}`);
      continue;
    }
    const stored = await threadMessages(
      deps,
      target,
      [board.conversationId],
      parsed.issue.id,
    );
    const events: ChannelEvent[] = board.refreshed ? [board.refreshed] : [];
    if (on) {
      events.push(
        ...people,
        ...boardIssueEvents(parsed, stored, {
          siteUrl: target.siteUrl,
          conversationId: board.conversationId,
          names,
        }),
      );
      storedPeople ||= people.length > 0;
      result.on.push(board.conversationId);
    } else if (stored.length) {
      events.push(...stored.map((m) => deleteEvent(m.conversationId, m.id)));
      result.removed.push(board.conversationId);
    }
    await ingestInBatches(deps, target, events);
  }
  if (storedPeople) await deps.afterPeople?.();
  return result;
}

/** The issue is gone from Jira: its thread goes from every board. */
export async function deleteJiraIssue(
  deps: JiraChannelDeps,
  target: JiraChannelTarget,
  issueId: string,
): Promise<string[]> {
  const conversations = await boardConversationIds(deps, target);
  const stored = await threadMessages(deps, target, conversations, issueId);
  await ingestInBatches(
    deps,
    target,
    stored.map((m) => deleteEvent(m.conversationId, m.id)),
  );
  return [...new Set(stored.map((m) => m.conversationId))];
}

/**
 * A comment or attachment deleted in Jira (`comment:<id>`,
 * `attachment:<id>`): its message goes from every board that holds it.
 */
export async function deleteJiraMessage(
  deps: JiraChannelDeps,
  target: JiraChannelTarget,
  messageId: string,
): Promise<string[]> {
  const conversations = await boardConversationIds(deps, target);
  const stored = await deps.channels.findMessages(
    target.organizationId,
    target.connectionId,
    conversations,
    { id: messageId },
  );
  await ingestInBatches(
    deps,
    target,
    stored.map((m) => deleteEvent(m.conversationId, m.id)),
  );
  return stored.map((m) => m.conversationId);
}
