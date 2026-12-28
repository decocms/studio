/**
 * Thin Jira Cloud client (Basic auth: email + API token).
 *
 * Deliberately not an SDK: the integration needs a handful of endpoints.
 *
 * Issue reads go through JQL search over the board's SAVED FILTER
 * ({@link JiraClient.getBoardScopeJql}), not through the Agile API's
 * `/board/{id}/issue`. That endpoint answers "what is on the board", which
 * silently excludes whatever sits in the board's Backlog tab — the normal
 * place work arrives. The filter is the board's own definition of its scope,
 * backlog included.
 */

import { RetryError, retry } from "@decocms/shared/std";
import { getSettings } from "@/settings";
import { type AdfMedia, markdownToAdf } from "./markdown-adf";
import {
  collectWikiMentionAccountIds,
  mentionMarkdown,
  plainMentionMarkdown,
  UNKNOWN_MENTION,
  wikiToMarkdown,
} from "./wiki-markdown";

const REQUEST_TIMEOUT_MS = 15_000;

/** The longest wait between a read's in-place retries. */
const MAX_RETRY_TIMEOUT_MS = 5_000;

/** Attachment bytes can be large; the download gets its own budget. */
const UPLOAD_TIMEOUT_MS = 60_000;

/** Account ids per `/user/bulk` request. Jira allows 200, but each id spends
 *  ~56 URL bytes, so 200 would build a ~11KB request line — past the 4KB cap
 *  common in proxies, and a 414 is a 4xx: not retried, latching every mention
 *  to `@unknown`. 50 keeps the URL under ~3KB and costs ~1 extra request per
 *  50 distinct people in a page. */
const USER_LOOKUP_CHUNK = 50;

export interface JiraBoard {
  id: number;
  /**
   * The board's own name. For team-managed projects Jira auto-generates this as
   * "<KEY> board" and never shows it in its own UI, so on its own it is not
   * what a human recognizes — pair it with `projectName`.
   */
  name: string;
  type: string;
  /** Project the board lives in, when Jira exposes it. */
  projectKey?: string;
  /** The project's name — what Jira's own board header shows. */
  projectName?: string;
}

export interface JiraBoardList {
  boards: JiraBoard[];
  /** The site holds more boards than were read. */
  truncated: boolean;
}

/** Boards one listing reads at most: 20 pages of Jira's 50. */
export const MAX_LISTED_BOARDS = 1000;

/** Jira's own ceiling for a page of `/rest/agile/1.0/board`. */
const BOARD_PAGE_SIZE = 50;

/** How long `listAllBoardsCached` answers from what it read. */
const BOARDS_TTL_MS = 5 * 60 * 1000;
const BOARDS_CACHE_SIZE = 100;

const boardsCache = new Map<
  string,
  { at: number; list: Promise<JiraBoardList> }
>();

/**
 * `listAllBoards` behind a short cache. Reading 1000 boards is 20 sequential
 * requests, and a picker asks again every time it opens. `key` names the
 * credential (an integration or connection id); `refresh` skips the cache.
 * Concurrent callers share one read, and a failed read is not kept.
 */
export function listAllBoardsCached(
  key: string,
  client: Pick<JiraClient, "listAllBoards">,
  options: { refresh?: boolean } = {},
): Promise<JiraBoardList> {
  const hit = boardsCache.get(key);
  if (!options.refresh && hit && Date.now() - hit.at < BOARDS_TTL_MS) {
    return hit.list;
  }
  const list = client.listAllBoards();
  const entry = { at: Date.now(), list };
  boardsCache.delete(key);
  boardsCache.set(key, entry);
  list.catch(() => {
    if (boardsCache.get(key) === entry) boardsCache.delete(key);
  });
  for (const oldest of boardsCache.keys()) {
    if (boardsCache.size <= BOARDS_CACHE_SIZE) break;
    boardsCache.delete(oldest);
  }
  return list;
}

/** Forget what `listAllBoardsCached` read for `key` (a disconnected site). */
export function dropCachedBoards(key: string): void {
  boardsCache.delete(key);
}

export interface JiraBoardColumn {
  name: string;
  /** Status NAMES grouped under this column. */
  statuses: string[];
}

export interface JiraIssueFields {
  summary: string;
  status: { name: string };
  priority: { name: string } | null;
  issuetype: { name: string; hierarchyLevel?: number } | null;
  /** ISO-ish timestamp, e.g. "2026-08-18T11:15:00.000-0300". */
  updated: string;
  /** Atlassian Document Format tree, or null. */
  description: unknown;
  /** Embedded comment page — may be partial; check `total`. */
  comment?: { comments: JiraComment[]; total: number } | null;
}

export interface JiraIssue {
  id: string;
  key: string;
  fields: JiraIssueFields;
}

export interface JiraAttachment {
  id: string;
  filename: string;
  size: number;
  mimeType?: string;
}

/** One status change on an issue: a changelog entry that moved it. */
export interface JiraStatusChange {
  /** The changelog entry's id — the transition's identity. */
  id: string;
  /** Epoch milliseconds. */
  at: number;
  /** Null when Jira attributes the change to no one. */
  by: JiraUser | null;
  fromId: string | null;
  from: string | null;
  toId: string | null;
  to: string;
}

export interface JiraUser {
  accountId: string;
  displayName: string;
}

export interface JiraComment {
  id: string;
  author: JiraUser | null;
  /** Atlassian Document Format tree. */
  body: unknown;
  created: string;
}

/** What creating an issue of one type in one project takes. */
export interface JiraCreateMeta {
  issueTypeId: string;
  issueTypeName: string;
  /** Null when the type's create screen has no story points field. */
  storyPointsFieldId: string | null;
  /** Null when the type's create screen has no sprint field. */
  sprintFieldId: string | null;
}

/** Team-managed projects' story points field; company-managed ones name a
 *  plain number field "Story Points", hence the name fallback. */
const STORY_POINTS_CUSTOM_TYPE = "com.pyxis.greenhopper.jira:jsw-story-points";
const STORY_POINTS_NAME = /^story points?( estimate)?$/i;
const SPRINT_CUSTOM_TYPE = "com.pyxis.greenhopper.jira:gh-sprint";

const ISSUE_FIELDS =
  "summary,status,priority,issuetype,updated,description,comment";

/** Issues per search page. Jira's own ceiling for a fields-bearing search. */
const SEARCH_PAGE_SIZE = 100;

/** Ids per page of an ids-only search; Jira's ceiling when only ids are asked. */
const ID_SEARCH_PAGE_SIZE = 5000;

/** What a channel thread is made of, read by search (`searchChannelIssues`). */
const CHANNEL_SEARCH_FIELDS =
  "summary,description,status,assignee,reporter,priority,issuetype,labels,created,updated,attachment,parent,comment,project";

/** Status changes per bulk-changelog page; Jira caps the page lower if it must. */
const CHANGELOG_PAGE_SIZE = 1000;

/** An issue with more moves than this is not one a rule reasons about. */
const MAX_CHANGELOG_PAGES = 5;

/** A channel thread mirrors at most this much of an issue's history. */
const MAX_CHANNEL_CHANGELOG_PAGES = 20;
const MAX_CHANNEL_COMMENTS = 2_000;

/** A board as its channel conversation keeps it. */
export interface JiraChannelBoard {
  id: string;
  name: string;
  type: string;
  projectKey: string | null;
  filterId: string | null;
  scopeJql: string;
  projectKeys: string[];
  columns: Array<{ name: string; statusIds: string[] }>;
}

/**
 * An issue read for its channel thread, as Jira sent it (the mapper
 * validates). `commentsComplete` is false when a cap cut them short.
 */
export interface JiraChannelIssueRead {
  issue: unknown;
  comments: unknown[];
  commentsComplete: boolean;
  changelog: unknown[];
}

function asString(value: unknown): string | null {
  return typeof value === "string" && value !== "" ? value : null;
}

/** A changelog author, or null when the entry has none an agent could mention. */
function asJiraUser(value: unknown): JiraUser | null {
  if (typeof value !== "object" || value === null) return null;
  const { accountId, displayName } = value as {
    accountId?: unknown;
    displayName?: unknown;
  };
  const id = asString(accountId);
  if (!id) return null;
  return { accountId: id, displayName: asString(displayName) ?? id };
}

/** The status move one changelog entry records, or null if it records none.
 *  The bulk endpoint gives `created` in epoch ms; the issue endpoint in ISO. */
function statusChangeOf(history: {
  id?: unknown;
  created?: unknown;
  author?: unknown;
  items?: Array<{
    fieldId?: unknown;
    from?: unknown;
    fromString?: unknown;
    to?: unknown;
    toString?: unknown;
  }>;
}): JiraStatusChange | null {
  const item = history.items?.find((i) => i.fieldId === "status");
  const to = asString(item?.toString);
  const id =
    typeof history.id === "number" ? String(history.id) : asString(history.id);
  const at =
    typeof history.created === "number"
      ? history.created
      : Date.parse(asString(history.created) ?? "");
  if (!item || !to || !id || !Number.isFinite(at)) return null;
  return {
    id,
    at,
    by: asJiraUser(history.author),
    fromId: asString(item.from),
    from: asString(item.fromString),
    toId: asString(item.to),
    to,
  };
}

/** A non-2xx answer from Jira, carrying the status so a caller can react to a
 *  specific one (a 400 means the request body was refused, not the request). */
class JiraRequestError extends Error {
  constructor(
    message: string,
    readonly status: number,
    /** What `Retry-After` asked for, when Jira sent one. */
    readonly retryAfterMs: number | null = null,
    /** Which limit a 429 hit (`RateLimit-Reason`), when Jira said. */
    readonly rateLimitReason: string | null = null,
  ) {
    super(message);
    this.name = "JiraRequestError";
  }
}

/** `Retry-After` in seconds or as an HTTP date. */
function parseRetryAfter(header: string | null): number | null {
  if (!header) return null;
  const seconds = Number(header);
  if (Number.isFinite(seconds)) return Math.max(0, seconds * 1000);
  const at = Date.parse(header);
  return Number.isFinite(at) ? Math.max(0, at - Date.now()) : null;
}

/**
 * For a 429 or a 5xx from Jira, how long it asked to wait (0 when it named
 * no time); null for any other failure, which waiting won't fix.
 */
export function jiraRetryDelayMs(error: unknown): number | null {
  // Reads give up through `retry`, whose RetryError carries the last failure.
  const failure = error instanceof RetryError ? error.cause : error;
  if (!(failure instanceof JiraRequestError)) return null;
  if (failure.status !== 429 && failure.status < 500) return null;
  return failure.retryAfterMs ?? 0;
}

/** Jira's refusal of a request (a 4xx other than 429), in its words; else null. */
export function jiraRefusalOf(error: unknown): string | null {
  const failure = error instanceof RetryError ? error.cause : error;
  if (!(failure instanceof JiraRequestError)) return null;
  if (failure.status < 400 || failure.status >= 500 || failure.status === 429) {
    return null;
  }
  return failure.message;
}

/** The limit a 429 names (`RateLimit-Reason`), for the log; null otherwise. */
export function jiraRateLimitReason(error: unknown): string | null {
  const failure = error instanceof RetryError ? error.cause : error;
  return failure instanceof JiraRequestError ? failure.rateLimitReason : null;
}

/**
 * Determine if a fetch error should be retried. Transient failures (5xx, timeout,
 * network error) should retry; permanent failures (4xx, auth) should fail fast.
 */
function isRetriableError(error: unknown): boolean {
  // Retry 5xx and 429 (rate limit); do NOT retry 4xx (auth, not found, etc.).
  if (error instanceof JiraRequestError) {
    // A wait longer than the in-place backoff is the caller's to sit out
    // (a durable sleep): retrying sooner only spends more of the quota.
    if (error.status === 429) {
      return (error.retryAfterMs ?? 0) <= MAX_RETRY_TIMEOUT_MS;
    }
    return error.status >= 500;
  }
  const message = error instanceof Error ? error.message : String(error);
  // Malformed JSON is deterministic, not transient — don't retry it.
  if (/returned invalid JSON/.test(message)) return false;
  // No status — a raw fetch/network throw. Retry with caution.
  return true;
}

/**
 * "acme.atlassian.net" or a pasted URL → "https://acme.atlassian.net".
 *
 * Restricted to Jira Cloud's own domain on purpose: this URL is fetched
 * server-side with the tenant's credentials attached and the response body
 * surfaces to the tenant, so accepting an arbitrary host would make an
 * `org:manage` principal able to read anything the API pod can reach — a link
 * local address, an internal service, a look-alike domain harvesting the
 * token. Self-hosted Data Center would need an explicit allowlist, not a
 * loosening of this.
 *
 * The one exception is opt-in and for a stand-in Jira on the developer's own
 * machine: `JIRA_ALLOW_LOCAL_SITE_URL` admits `http://localhost:<port>` and
 * `http://127.0.0.1:<port>`, nothing else. Off unless set, so a deployment
 * that never heard of it behaves exactly as before.
 */
const JIRA_CLOUD_HOST = /^[a-z0-9][a-z0-9-]*\.atlassian\.net$/;
const LOCAL_HOSTS = new Set(["localhost", "127.0.0.1"]);

function localSiteUrlsAllowed(): boolean {
  try {
    return getSettings().jiraAllowLocalSiteUrl;
  } catch {
    // Settings not initialized (unit tests): the strict rule applies.
    return false;
  }
}

export function normalizeSiteUrl(input: string): string {
  const raw = input.trim().replace(/\/+$/, "");
  const withScheme = /^https?:\/\//i.test(raw) ? raw : `https://${raw}`;
  let url: URL;
  try {
    url = new URL(withScheme);
  } catch {
    throw new Error(`Invalid Jira site URL: ${input}`);
  }
  const hostname = url.hostname.toLowerCase();
  if (LOCAL_HOSTS.has(hostname) && localSiteUrlsAllowed()) {
    return `http://${hostname}${url.port ? `:${url.port}` : ""}`;
  }
  if (!JIRA_CLOUD_HOST.test(hostname)) {
    throw new Error(
      `Invalid Jira site URL: ${input} — expected <your-site>.atlassian.net`,
    );
  }
  return `https://${hostname}`;
}

/** A filter's JQL with its `ORDER BY` trimmed, so a caller can AND onto it. */
function stripOrderBy(jql: string): string {
  return jql.replace(/\s+order\s+by\s+[\s\S]*$/i, "").trim();
}

/**
 * A caller's JQL narrowed to a scope: `(<scope>) AND (<clause>) ORDER BY …`.
 *
 * The clause must be self-contained. `a) OR (project = X` would close the
 * scope's group and OR its way out of it, so a clause whose parentheses do
 * not balance outside quoted strings is refused rather than wrapped.
 */
export function narrowJql(scope: string, jql: string): string {
  const match = jql.match(/(^|\s)order\s+by\s[\s\S]*$/i);
  const clause = (match ? jql.slice(0, match.index) : jql).trim();
  const orderBy = match ? ` ${match[0].trim()}` : "";
  let depth = 0;
  let quote: string | null = null;
  for (let i = 0; i < clause.length; i++) {
    const char = clause[i];
    if (quote) {
      if (char === "\\") i++;
      else if (char === quote) quote = null;
    } else if (char === '"' || char === "'") {
      quote = char;
    } else if (char === "(") {
      depth++;
    } else if (char === ")" && --depth < 0) {
      break;
    }
  }
  if (depth !== 0 || quote) {
    throw new Error(
      "The JQL's parentheses or quotes do not balance — send one self-contained condition",
    );
  }
  return clause
    ? `(${scope}) AND (${clause})${orderBy}`
    : `(${scope})${orderBy}`;
}

/** Guard for interpolating a board id into a path. */
export function assertBoardId(boardId: string): string {
  if (!/^\d+$/.test(boardId)) {
    throw new Error(`Invalid Jira board id: ${boardId}`);
  }
  return boardId;
}

export class JiraClient {
  private readonly baseUrl: string;
  private readonly authHeader: string;

  constructor(siteUrl: string, email: string, apiToken: string) {
    this.baseUrl = normalizeSiteUrl(siteUrl);
    this.authHeader = `Basic ${Buffer.from(`${email}:${apiToken}`).toString("base64")}`;
  }

  /**
   * `idempotent: false` skips retrying — a timeout/network error can happen
   * after Jira already applied the write, so resubmitting a mutation (create
   * a comment, transition an issue) risks doing it twice. Reads and the
   * idempotent transition-status GET are safe to retry.
   */
  private async request<T>(
    path: string,
    init?: RequestInit,
    { idempotent = true }: { idempotent?: boolean } = {},
  ): Promise<T> {
    const attempt = async () => {
      const response = await fetch(`${this.baseUrl}${path}`, {
        ...init,
        headers: {
          Authorization: this.authHeader,
          Accept: "application/json",
          // Only a string body is JSON. A FormData body must keep the boundary
          // `fetch` computes for it — naming the type here truncates the upload.
          ...(typeof init?.body === "string"
            ? { "Content-Type": "application/json" }
            : {}),
          ...(init?.headers as Record<string, string> | undefined),
        },
        signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
      });
      let body: string;
      try {
        body = await response.text();
      } catch (cause) {
        // Distinct from a legit empty body: don't silently coerce to "".
        throw new Error(`Jira ${path} failed to read response body`, {
          cause,
        });
      }
      if (!response.ok) {
        throw new JiraRequestError(
          `Jira ${path} failed (${response.status}): ${body.slice(0, 300)}`,
          response.status,
          parseRetryAfter(response.headers.get("retry-after")),
          response.headers.get("ratelimit-reason"),
        );
      }
      // Transition POSTs answer 204 with an empty body.
      if (body === "") return undefined as T;
      try {
        return JSON.parse(body) as T;
      } catch (cause) {
        throw new Error(
          `Jira ${path} returned invalid JSON: ${body.slice(0, 300)}`,
          { cause },
        );
      }
    };
    if (!idempotent) return attempt();
    return retry(attempt, {
      maxAttempts: 3,
      minTimeout: 100,
      maxTimeout: MAX_RETRY_TIMEOUT_MS,
      multiplier: 2,
      jitter: 1,
      isRetriable: isRetriableError,
    });
  }

  /** Cheapest authenticated call — used to validate credentials on save. */
  async myself(): Promise<{ accountId: string; displayName: string }> {
    return this.request("/rest/api/3/myself");
  }

  /**
   * Display names for up to `USER_LOOKUP_CHUNK` account ids per query — the
   * mention resolver. `/user/bulk` needs the "Browse users and groups" global
   * permission and answers 403 without it; it also omits ids it won't disclose
   * rather than erroring, so the result can be shorter than the input. Paged
   * because Jira clamps `maxResults` to its own ceiling, silently.
   */
  async listUsersByAccountId(
    accountIds: string[],
  ): Promise<Array<{ accountId: string; displayName: string }>> {
    if (accountIds.length === 0) return [];
    const users: Array<{ accountId: string; displayName: string }> = [];
    let startAt = 0;
    for (;;) {
      const query = new URLSearchParams({
        startAt: String(startAt),
        maxResults: String(accountIds.length),
      });
      for (const accountId of accountIds) query.append("accountId", accountId);
      const page = await this.request<{
        values?: Array<{ accountId: string; displayName: string }>;
        total?: number;
      }>(`/rest/api/3/user/bulk?${query}`);
      const values = page.values ?? [];
      users.push(...values);
      // `total` is the disclosed count, which is <= the ids asked for; an empty
      // page is the fallback signal if Jira omits it. `isLast` is not used —
      // it is optional in the response and absent means "stop" if trusted.
      const total =
        typeof page.total === "number" ? page.total : accountIds.length;
      if (values.length === 0 || users.length >= total) break;
      startAt += values.length;
    }
    return users;
  }

  /**
   * Boards visible to the credentials, page by page, up to `limit` — the board
   * picker and anything else that lists a site's boards. Jira returns them in
   * no useful order, so a caller that wants a particular board has to read
   * them all and search locally: Jira's own `name` filter matches only the
   * board's name, which for team-managed projects is a generated
   * "<KEY> board" that people never see. `truncated` is true when the site
   * holds more boards than `limit`.
   */
  async listAllBoards(limit = MAX_LISTED_BOARDS): Promise<JiraBoardList> {
    const boards: JiraBoard[] = [];
    let startAt = 0;
    for (;;) {
      const room = limit - boards.length;
      const query = new URLSearchParams({
        startAt: String(startAt),
        maxResults: String(Math.min(BOARD_PAGE_SIZE, room)),
      });
      const page = await this.request<{
        values?: Array<{
          id: number;
          name: string;
          type: string;
          location?: { projectKey?: string; projectName?: string };
        }>;
        isLast?: boolean;
      }>(`/rest/agile/1.0/board?${query}`);
      const values = page.values ?? [];
      boards.push(
        ...values.slice(0, room).map((board) => ({
          id: board.id,
          name: board.name,
          type: board.type,
          projectKey: board.location?.projectKey,
          projectName: board.location?.projectName,
        })),
      );
      // Jira may send more than `maxResults`; what did not fit is still more.
      if (values.length > room) return { boards, truncated: true };
      // A missing `isLast` reads as "more", so an empty page ends the loop.
      if (page.isLast === true || values.length === 0) {
        return { boards, truncated: false };
      }
      if (boards.length >= limit) return { boards, truncated: true };
      startAt += values.length;
    }
  }

  /** The board's columns with their status NAMES, in board order — what the
   *  settings UI shows (tenants know column names, not raw statuses). */
  /** Each column's status ids, left to right — the board's order, in one
   *  request, for telling a move forward from one back. */
  async getBoardColumnStatusIds(boardId: string): Promise<string[][]> {
    const config = await this.request<{
      columnConfig?: {
        columns?: Array<{ statuses?: Array<{ id: string }> }>;
      };
    }>(`/rest/agile/1.0/board/${assertBoardId(boardId)}/configuration`);
    return (config.columnConfig?.columns ?? []).map((column) =>
      (column.statuses ?? []).map((status) => status.id),
    );
  }

  async getBoardColumns(boardId: string): Promise<JiraBoardColumn[]> {
    const config = await this.request<{
      columnConfig?: {
        columns?: Array<{ name: string; statuses?: Array<{ id: string }> }>;
      };
    }>(`/rest/agile/1.0/board/${assertBoardId(boardId)}/configuration`);
    const nameById = new Map<string, string>();
    const columns: JiraBoardColumn[] = [];
    for (const column of config.columnConfig?.columns ?? []) {
      const statuses: string[] = [];
      for (const status of column.statuses ?? []) {
        if (!nameById.has(status.id)) {
          const detail = await this.request<{ name: string }>(
            `/rest/api/3/status/${encodeURIComponent(status.id)}`,
          );
          nameById.set(status.id, detail.name);
        }
        statuses.push(nameById.get(status.id) ?? status.id);
      }
      columns.push({ name: column.name, statuses });
    }
    return columns;
  }

  /**
   * The JQL that defines what a board covers — its saved filter's own query,
   * with any `ORDER BY` trimmed so the caller can AND onto it.
   *
   * The filter, not `project = <the board's project>`: a board scoped to one
   * team inside a shared project, or spanning several projects, is only
   * described by its filter, and reading its whole project instead would
   * watch another team's issues.
   *
   * Which is why an unreadable filter FAILS rather than falling back to the
   * project — a filter can be shared with fewer people than the board it
   * drives, and the safe answer to "I can't see the scope" is to stop, not to
   * guess a wider one. The tenant sees the error and shares the filter. Only
   * a board with no filter at all (`/configuration` says so) is
   * scoped by its project, because then nothing narrower exists.
   */
  async getBoardScopeJql(boardId: string): Promise<string> {
    const id = assertBoardId(boardId);
    const config = await this.request<{ filter?: { id?: string } | null }>(
      `/rest/agile/1.0/board/${id}/configuration`,
    );
    return this.scopeOf(id, config.filter?.id);
  }

  private async scopeOf(
    id: string,
    filterId: string | undefined,
  ): Promise<string> {
    if (filterId && /^\d+$/.test(String(filterId))) {
      let jql: string;
      try {
        const filter = await this.request<{ jql?: string }>(
          `/rest/api/3/filter/${filterId}`,
        );
        jql = stripOrderBy(filter.jql ?? "");
      } catch (cause) {
        throw new Error(
          `Jira board ${id} is driven by filter ${filterId}, which these credentials cannot read — share that filter with the integration's account (reading the board's project instead would include issues that are not on this board)`,
          { cause },
        );
      }
      if (jql) return jql;
    }
    const board = await this.request<{
      location?: { projectKey?: string } | null;
    }>(`/rest/agile/1.0/board/${id}`);
    const projectKey = board.location?.projectKey;
    if (!projectKey) {
      throw new Error(
        `Jira board ${id} exposes neither a filter nor a project — nothing to watch`,
      );
    }
    return `project = ${JSON.stringify(projectKey)}`;
  }

  /**
   * What a board's channel conversation keeps of it: its name and type, its
   * scope (by the same rule as {@link getBoardScopeJql}, so an unreadable
   * filter fails), the projects it spans and its columns' status ids.
   */
  async getChannelBoard(boardId: string): Promise<JiraChannelBoard> {
    const id = assertBoardId(boardId);
    const config = await this.request<{
      filter?: { id?: string } | null;
      columnConfig?: {
        columns?: Array<{ name?: string; statuses?: Array<{ id?: string }> }>;
      };
    }>(`/rest/agile/1.0/board/${id}/configuration`);
    const filterId = config.filter?.id ? String(config.filter.id) : null;
    const scopeJql = await this.scopeOf(id, filterId ?? undefined);
    const board = await this.request<{
      name?: string;
      type?: string;
      location?: { projectKey?: string } | null;
    }>(`/rest/agile/1.0/board/${id}`);
    const projectKeys = new Set<string>();
    for (let startAt = 0; projectKeys.size < 1000; ) {
      const page = await this.request<{
        values?: Array<{ key?: string }>;
        isLast?: boolean;
      }>(
        `/rest/agile/1.0/board/${id}/project?startAt=${startAt}&maxResults=50`,
      );
      const values = page.values ?? [];
      for (const project of values) {
        if (project.key) projectKeys.add(project.key);
      }
      if (page.isLast !== false || values.length === 0) break;
      startAt += values.length;
    }
    const projectKey = board.location?.projectKey ?? null;
    if (projectKey) projectKeys.add(projectKey);
    return {
      id,
      name: board.name ?? `Board ${id}`,
      type: board.type ?? "unknown",
      projectKey,
      filterId,
      scopeJql,
      projectKeys: [...projectKeys].sort(),
      columns: (config.columnConfig?.columns ?? []).map((column) => ({
        name: column.name ?? "",
        statusIds: (column.statuses ?? []).flatMap((status) =>
          status.id ? [String(status.id)] : [],
        ),
      })),
    };
  }

  /**
   * Whether an issue matches a board's scope (`getBoardScopeJql`'s answer).
   * Unlike {@link isOnBoard}, a 400 throws: the issue was just read, so a
   * refused query says the scope is broken, not that the issue is off it.
   */
  async matchesScope(scopeJql: string, issueId: string): Promise<boolean> {
    if (!/^\d+$/.test(issueId)) {
      throw new Error(`Invalid Jira issue id: ${issueId}`);
    }
    const query = new URLSearchParams({
      jql: narrowJql(scopeJql, `id = ${issueId}`),
      maxResults: "1",
      fields: "id",
    });
    const page = await this.request<{ issues?: unknown[] }>(
      `/rest/api/3/search/jql?${query}`,
    );
    return (page.issues?.length ?? 0) > 0;
  }

  /**
   * One issue as its channel thread mirrors it: every field, the schema of
   * each (to find the sprint field, whose id differs per site), its whole
   * changelog and its comments. Null when Jira says it doesn't exist, which
   * is also what it says to a credential that may no longer see it.
   */
  async getChannelIssue(issueId: string): Promise<JiraChannelIssueRead | null> {
    const path = `/rest/api/3/issue/${encodeURIComponent(issueId)}`;
    let issue: {
      fields?: { comment?: { comments?: unknown[]; total?: number } | null };
      changelog?: { histories?: unknown[]; total?: number } | null;
    };
    try {
      issue = await this.request(`${path}?fields=*all&expand=changelog,schema`);
    } catch (err) {
      if (err instanceof JiraRequestError && err.status === 404) return null;
      throw err;
    }
    let changelog = issue.changelog?.histories ?? [];
    if ((issue.changelog?.total ?? 0) > changelog.length) {
      changelog = [];
      for (let page = 0; page < MAX_CHANNEL_CHANGELOG_PAGES; page++) {
        const result = await this.request<{
          values?: unknown[];
          isLast?: boolean;
        }>(`${path}/changelog?startAt=${changelog.length}&maxResults=100`);
        const values = result.values ?? [];
        changelog.push(...values);
        if (result.isLast !== false || values.length === 0) break;
      }
    }
    const embedded = issue.fields?.comment;
    const inline = embedded?.comments ?? [];
    const { comments, complete } =
      inline.length >= (embedded?.total ?? 0)
        ? { comments: inline, complete: true }
        : await this.listChannelComments(issueId);
    return { issue, comments, commentsComplete: complete, changelog };
  }

  /**
   * Every comment of an issue as Jira sent it, oldest first, up to the
   * channel's cap; `complete` is false when the cap cut them short.
   */
  async listChannelComments(
    issueId: string,
  ): Promise<{ comments: unknown[]; complete: boolean }> {
    const path = `/rest/api/3/issue/${encodeURIComponent(issueId)}/comment`;
    const comments: unknown[] = [];
    for (;;) {
      const page = await this.request<{
        comments?: unknown[];
        total?: number;
      }>(`${path}?startAt=${comments.length}&maxResults=100&orderBy=created`);
      const values = page.comments ?? [];
      comments.push(...values);
      const complete = comments.length >= (page.total ?? 0);
      if (complete || values.length === 0) return { comments, complete };
      if (comments.length >= MAX_CHANNEL_COMMENTS) {
        return { comments, complete: false };
      }
    }
  }

  /**
   * The site's cloud id, from its public `/_edge/tenant_info`: what names
   * the site for good (its host can be renamed). Null when it can't be read.
   */
  async tenantCloudId(): Promise<string | null> {
    try {
      const info = await this.request<{ cloudId?: unknown }>(
        "/_edge/tenant_info",
      );
      const id = asString(info?.cloudId);
      return id && /^[0-9a-f-]{8,64}$/i.test(id) ? id.toLowerCase() : null;
    } catch {
      return null;
    }
  }

  /**
   * The id of the site's sprint field (a custom field, its id differs per
   * site); null when the site has none.
   */
  async sprintFieldId(): Promise<string | null> {
    const fields =
      await this.request<
        Array<{ id?: unknown; schema?: { custom?: unknown } | null }>
      >("/rest/api/3/field");
    const sprint = (Array.isArray(fields) ? fields : []).find(
      (field) => field.schema?.custom === SPRINT_CUSTOM_TYPE,
    );
    return asString(sprint?.id);
  }

  /**
   * One page of a JQL search with what a channel thread is made of, the
   * issues as Jira sent them (the mapper validates). With `sprintFieldId`,
   * each issue carries the schema entry that names that field, as the issue
   * endpoint's `expand=schema` would.
   */
  async searchChannelIssues(params: {
    jql: string;
    nextPageToken?: string;
    sprintFieldId?: string | null;
  }): Promise<{ issues: unknown[]; nextPageToken: string | null }> {
    const sprint = params.sprintFieldId;
    const query = new URLSearchParams({
      jql: params.jql,
      maxResults: String(SEARCH_PAGE_SIZE),
      fields: sprint
        ? `${CHANNEL_SEARCH_FIELDS},${sprint}`
        : CHANNEL_SEARCH_FIELDS,
    });
    if (params.nextPageToken) query.set("nextPageToken", params.nextPageToken);
    const page = await this.request<{
      issues?: unknown[];
      nextPageToken?: string | null;
    }>(`/rest/api/3/search/jql?${query}`);
    const issues = (page.issues ?? []).map((issue) =>
      sprint && issue && typeof issue === "object"
        ? { ...issue, schema: { [sprint]: { custom: SPRINT_CUSTOM_TYPE } } }
        : issue,
    );
    return { issues, nextPageToken: page.nextPageToken ?? null };
  }

  /** One page of the ids of the issues a JQL matches: the cheapest search. */
  async searchIssueIds(params: {
    jql: string;
    nextPageToken?: string;
  }): Promise<{ ids: string[]; nextPageToken: string | null }> {
    const query = new URLSearchParams({
      jql: params.jql,
      maxResults: String(ID_SEARCH_PAGE_SIZE),
      fields: "id",
    });
    if (params.nextPageToken) query.set("nextPageToken", params.nextPageToken);
    const page = await this.request<{
      issues?: Array<{ id?: unknown }>;
      nextPageToken?: string | null;
    }>(`/rest/api/3/search/jql?${query}`);
    const ids = (page.issues ?? []).flatMap((issue) => {
      const id =
        typeof issue.id === "number" ? String(issue.id) : asString(issue.id);
      return id ? [id] : [];
    });
    return { ids, nextPageToken: page.nextPageToken ?? null };
  }

  /**
   * The whole changelog of several issues in one go (the bulk endpoint),
   * oldest first per issue, each entry shaped as the issue endpoint's
   * (`id` and `created` as strings). Capped: an issue cut short keeps what
   * was read.
   */
  async bulkChangelogs(issueIds: string[]): Promise<Map<string, unknown[]>> {
    const out = new Map<string, unknown[]>();
    if (issueIds.length === 0) return out;
    let nextPageToken: string | undefined;
    for (let page = 0; page < MAX_CHANNEL_CHANGELOG_PAGES; page++) {
      const result = await this.request<{
        issueChangeLogs?: Array<{
          issueId?: unknown;
          changeHistories?: Array<Record<string, unknown>>;
        }>;
        nextPageToken?: string | null;
      }>("/rest/api/3/changelog/bulkfetch", {
        method: "POST",
        body: JSON.stringify({
          issueIdsOrKeys: issueIds,
          maxResults: CHANGELOG_PAGE_SIZE,
          ...(nextPageToken ? { nextPageToken } : {}),
        }),
      });
      for (const log of result.issueChangeLogs ?? []) {
        const issueId =
          typeof log.issueId === "number"
            ? String(log.issueId)
            : asString(log.issueId);
        if (!issueId) continue;
        const histories = out.get(issueId) ?? [];
        for (const history of log.changeHistories ?? []) {
          histories.push({
            ...history,
            id:
              typeof history.id === "number" ? String(history.id) : history.id,
            created:
              typeof history.created === "number"
                ? new Date(history.created).toISOString()
                : history.created,
          });
        }
        out.set(issueId, histories);
      }
      nextPageToken = result.nextPageToken ?? undefined;
      if (!nextPageToken) break;
    }
    return out;
  }

  /**
   * The project a board lives in, from its location. What a chat creates an
   * issue in: there is no run issue to take the project from.
   */
  async getBoardProjectKey(boardId: string): Promise<string> {
    const board = await this.request<{
      location?: { projectKey?: string } | null;
    }>(`/rest/agile/1.0/board/${encodeURIComponent(boardId)}`);
    const projectKey = board.location?.projectKey;
    if (!projectKey) {
      throw new Error(
        `Jira board ${boardId} is not tied to a single project, so there is no project to create the issue in`,
      );
    }
    return projectKey;
  }

  /**
   * Whether the issue is on the board — matches the board's own scope, the
   * same query the trigger watches. A key Jira does not know is a 400 from
   * search, and simply not on the board.
   */
  async isOnBoard(boardId: string, issueKey: string): Promise<boolean> {
    const scope = await this.getBoardScopeJql(boardId);
    const query = new URLSearchParams({
      jql: narrowJql(scope, `key = "${issueKey.replace(/["\\]/g, "")}"`),
      maxResults: "1",
      fields: "summary",
    });
    try {
      const page = await this.request<{ issues?: unknown[] }>(
        `/rest/api/3/search/jql?${query}`,
      );
      return (page.issues?.length ?? 0) > 0;
    } catch (err) {
      if (err instanceof JiraRequestError && err.status === 400) return false;
      throw err;
    }
  }

  /**
   * One page of a JQL search, newest pagination (`nextPageToken`).
   *
   * `/rest/api/3/search/jql` has no `total` and no `startAt` — it walks a
   * cursor, which is also what makes it safe under a query ordered by `updated`
   * while issues are being updated: an offset would skip or repeat rows as the
   * result set shifts under it.
   */
  async searchIssues(params: {
    jql: string;
    nextPageToken?: string;
  }): Promise<{ issues: JiraIssue[]; nextPageToken: string | null }> {
    const query = new URLSearchParams({
      jql: params.jql,
      maxResults: String(SEARCH_PAGE_SIZE),
      fields: ISSUE_FIELDS,
    });
    if (params.nextPageToken) query.set("nextPageToken", params.nextPageToken);
    const page = await this.request<{
      issues?: Array<{
        id: string;
        key: string;
        fields: JiraIssueFields & Record<string, unknown>;
      }>;
      nextPageToken?: string | null;
    }>(`/rest/api/3/search/jql?${query}`);
    return {
      issues: page.issues ?? [],
      nextPageToken: page.nextPageToken ?? null,
    };
  }

  /**
   * Every status change an issue has had, oldest first.
   *
   * The bulk changelog endpoint, filtered to the status field: an issue's
   * full changelog is mostly attachments and field edits, and paging through
   * it to find the moves costs a request per hundred entries.
   */
  async listStatusChanges(issueIdOrKey: string): Promise<JiraStatusChange[]> {
    type Page = {
      issueChangeLogs?: Array<{
        changeHistories?: Array<{
          id?: unknown;
          created?: unknown;
          author?: unknown;
          items?: Array<{
            fieldId?: unknown;
            from?: unknown;
            fromString?: unknown;
            to?: unknown;
            toString?: unknown;
          }>;
        }>;
      }>;
      nextPageToken?: string | null;
    };
    const out: JiraStatusChange[] = [];
    let nextPageToken: string | undefined;
    for (let page = 0; page < MAX_CHANGELOG_PAGES; page++) {
      const result = await this.request<Page>(
        "/rest/api/3/changelog/bulkfetch",
        {
          method: "POST",
          body: JSON.stringify({
            issueIdsOrKeys: [issueIdOrKey],
            fieldIds: ["status"],
            maxResults: CHANGELOG_PAGE_SIZE,
            ...(nextPageToken ? { nextPageToken } : {}),
          }),
        },
      );
      for (const log of result.issueChangeLogs ?? []) {
        for (const history of log.changeHistories ?? []) {
          const change = statusChangeOf(history);
          if (change) out.push(change);
        }
      }
      nextPageToken = result.nextPageToken ?? undefined;
      if (!nextPageToken) break;
    }
    return out.sort((a, b) => a.at - b.at || Number(a.id) - Number(b.id));
  }

  /** One issue with what a run's opening message shows. */
  async getIssue(issueId: string): Promise<{
    id: string;
    key: string;
    fields: {
      summary: string;
      status: { name: string };
      description: unknown;
      attachment?: JiraAttachment[];
      reporter?: JiraUser | null;
      assignee?: JiraUser | null;
    };
  }> {
    return this.request(
      `/rest/api/3/issue/${encodeURIComponent(issueId)}?fields=summary,status,description,attachment,reporter,assignee`,
    );
  }

  /**
   * The bytes of one attachment, as the upstream response so a route can
   * stream them. Jira answers the content URL with a 303 to the media CDN;
   * `fetch` follows it, and the platform drops the Authorization header on
   * the cross-origin hop, which the CDN's signed URL does not need.
   */
  async downloadAttachment(attachmentId: string): Promise<Response> {
    return fetch(
      `${this.baseUrl}/rest/api/3/attachment/content/${encodeURIComponent(attachmentId)}`,
      {
        headers: { Authorization: this.authHeader },
        redirect: "follow",
        signal: AbortSignal.timeout(UPLOAD_TIMEOUT_MS),
      },
    );
  }

  /** Transitions available from the issue's CURRENT status — Jira never sets
   *  status directly; you post the transition whose `to` is the target. */
  async listTransitions(
    issueId: string,
  ): Promise<Array<{ id: string; name: string; to: { name: string } }>> {
    const page = await this.request<{
      transitions?: Array<{ id: string; name: string; to: { name: string } }>;
    }>(`/rest/api/3/issue/${encodeURIComponent(issueId)}/transitions`);
    return page.transitions ?? [];
  }

  /** The issue's current status name — the idempotency check for a status
   *  push that may have already landed (crash between the POST and our own
   *  bookkeeping), so a retry reads the world instead of re-POSTing. */
  async getStatusName(issueId: string): Promise<string | null> {
    const issue = await this.request<{
      fields?: { status?: { name?: string } };
    }>(`/rest/api/3/issue/${encodeURIComponent(issueId)}?fields=status`);
    return issue.fields?.status?.name ?? null;
  }

  async transitionIssue(issueId: string, transitionId: string): Promise<void> {
    await this.request<void>(
      `/rest/api/3/issue/${encodeURIComponent(issueId)}/transitions`,
      {
        method: "POST",
        body: JSON.stringify({ transition: { id: transitionId } }),
      },
      { idempotent: false },
    );
  }

  /** All comments on an issue, oldest first. */
  async listComments(issueId: string): Promise<JiraComment[]> {
    const comments: JiraComment[] = [];
    let startAt = 0;
    while (comments.length < 1_000) {
      const page = await this.request<{
        comments: JiraComment[];
        total: number;
      }>(
        `/rest/api/3/issue/${encodeURIComponent(issueId)}/comment?startAt=${startAt}&maxResults=100&orderBy=created`,
      );
      comments.push(...page.comments);
      if (comments.length >= page.total || page.comments.length === 0) break;
      startAt += page.comments.length;
    }
    return comments;
  }

  /**
   * Post a comment (as the credential's account). Returns the Jira id.
   *
   * `markdown` is a board comment, rendered to ADF so the issue shows
   * formatted text instead of raw `**syntax**`. `header` is prepended as its
   * own plain paragraph — it carries a tenant-supplied display name, which
   * must not be parsed as markup.
   *
   * A 400 is Jira refusing the document, so nothing was created and reposting
   * cannot duplicate: fall back once to the flat plain-text body rather than
   * losing the comment, since the write is deliberately non-retriable. Any
   * other status propagates.
   */
  async addComment(
    issueId: string,
    markdown: string,
    {
      header,
      footer,
      media,
    }: {
      header?: string;
      footer?: string;
      media?: ReadonlyMap<string, AdfMedia>;
    } = {},
  ): Promise<{ id: string }> {
    const path = `/rest/api/3/issue/${encodeURIComponent(issueId)}/comment`;
    const post = (body: unknown) =>
      this.request<{ id: string }>(
        path,
        { method: "POST", body: JSON.stringify({ body }) },
        { idempotent: false },
      );
    try {
      return await post(markdownToAdf(markdown, { header, footer, media }));
    } catch (err) {
      if (!(err instanceof JiraRequestError) || err.status !== 400) throw err;
      console.warn(`[jira] comment rejected as ADF, posting flat: ${err}`);
      return post(
        textToAdf([header, markdown, footer].filter((part) => part).join("\n")),
      );
    }
  }

  /**
   * Upload one file to the issue.
   *
   * `X-Atlassian-Token: no-check` is required — Jira rejects a multipart
   * attachment POST without it as XSRF, whatever the credential.
   */
  async uploadAttachment(
    issueIdOrKey: string,
    filename: string,
    bytes: Uint8Array,
    contentType = "application/octet-stream",
  ): Promise<JiraAttachment> {
    const form = new FormData();
    form.append(
      "file",
      new Blob([bytes as BlobPart], { type: contentType }),
      filename,
    );
    const created = await this.request<JiraAttachment[]>(
      `/rest/api/3/issue/${encodeURIComponent(issueIdOrKey)}/attachments`,
      {
        method: "POST",
        body: form,
        headers: { "X-Atlassian-Token": "no-check" },
      },
      // A retried upload would leave a duplicate attachment on the issue.
      { idempotent: false },
    );
    const attachment = created[0];
    if (!attachment) {
      throw new Error(
        `Jira accepted the upload of ${filename} but named no attachment`,
      );
    }
    return attachment;
  }

  /**
   * The media-services uuid of an attachment — what an ADF `media` node
   * addresses. The numeric attachment id is NOT it; Jira answers a comment
   * carrying one with `ATTACHMENT_VALIDATION_ERROR`.
   *
   * The content endpoint answers 303 to the media CDN and the uuid is the last
   * path segment of that `Location`. Read WITHOUT following the redirect: the
   * hop is a file download, and the platform drops Authorization across it
   * anyway (see `downloadAttachment`).
   */
  async attachmentMediaUuid(attachmentId: string): Promise<string | null> {
    const response = await fetch(
      `${this.baseUrl}/rest/api/3/attachment/content/${encodeURIComponent(attachmentId)}`,
      {
        headers: { Authorization: this.authHeader },
        redirect: "manual",
        signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
      },
    );
    return mediaUuidFromLocation(response.headers.get("location"));
  }

  /**
   * A remote link on the issue — how a pull request and a deploy preview get
   * onto the card as links a person can click, rather than buried in a comment.
   *
   * `globalId` makes it idempotent: posting the same one twice updates that
   * link instead of adding a second.
   */
  async addRemoteLink(
    issueIdOrKey: string,
    link: { url: string; title: string; summary?: string; globalId?: string },
  ): Promise<{ id: number }> {
    return this.request<{ id: number }>(
      `/rest/api/3/issue/${encodeURIComponent(issueIdOrKey)}/remotelink`,
      {
        method: "POST",
        body: JSON.stringify({
          ...(link.globalId ? { globalId: link.globalId } : {}),
          object: {
            url: link.url,
            title: link.title,
            ...(link.summary ? { summary: link.summary } : {}),
          },
        }),
      },
      { idempotent: false },
    );
  }

  /**
   * The issue's web links, oldest first.
   *
   * What a review run needs before anything else: the pull request it is
   * supposed to review is on the card as one of these, put there by the run
   * that implemented the issue.
   */
  async listRemoteLinks(
    issueIdOrKey: string,
  ): Promise<Array<{ url: string; title: string }>> {
    const links = await this.request<
      Array<{ object?: { url?: unknown; title?: unknown } }>
    >(`/rest/api/3/issue/${encodeURIComponent(issueIdOrKey)}/remotelink`);
    return links.flatMap((link) => {
      const url = link.object?.url;
      if (typeof url !== "string" || url === "") return [];
      const title = link.object?.title;
      return [{ url, title: typeof title === "string" ? title : url }];
    });
  }

  /**
   * What creating an issue of `issueType` in the project takes: the type's id
   * and the ids of the two fields a caller may set by meaning rather than by
   * id — story points and sprint are custom fields whose ids differ per site.
   *
   * `issueType` is matched against the type's name case-insensitively, or its
   * id. The error names the project's types, which is what a caller needs to
   * pick again.
   */
  async getCreateMeta(
    projectKey: string,
    issueType: string,
  ): Promise<JiraCreateMeta> {
    const project = encodeURIComponent(projectKey);
    const types = await this.request<{
      issueTypes?: Array<{ id: string; name: string; subtask?: boolean }>;
    }>(`/rest/api/3/issue/createmeta/${project}/issuetypes?maxResults=200`);
    const wanted = issueType.trim().toLowerCase();
    const candidates = (types.issueTypes ?? []).filter((t) => !t.subtask);
    const type = candidates.find(
      (t) => t.name.toLowerCase() === wanted || t.id === wanted,
    );
    if (!type) {
      throw new Error(
        `${projectKey} has no issue type "${issueType}" — it has: ${
          candidates.map((t) => t.name).join(", ") || "none"
        }`,
      );
    }
    const meta = await this.request<{
      fields?: Array<{
        fieldId: string;
        name: string;
        schema?: { custom?: string };
      }>;
    }>(
      `/rest/api/3/issue/createmeta/${project}/issuetypes/${encodeURIComponent(type.id)}?maxResults=200`,
    );
    const fields = meta.fields ?? [];
    const storyPoints =
      fields.find((f) => f.schema?.custom === STORY_POINTS_CUSTOM_TYPE) ??
      fields.find((f) => STORY_POINTS_NAME.test(f.name));
    const sprint = fields.find((f) => f.schema?.custom === SPRINT_CUSTOM_TYPE);
    return {
      issueTypeId: type.id,
      issueTypeName: type.name,
      storyPointsFieldId: storyPoints?.fieldId ?? null,
      sprintFieldId: sprint?.fieldId ?? null,
    };
  }

  /** The board's active sprint, or null when it has none running. */
  async getActiveSprint(
    boardId: string,
  ): Promise<{ id: number; name: string } | null> {
    const page = await this.request<{
      values?: Array<{ id: number; name: string }>;
    }>(`/rest/agile/1.0/board/${assertBoardId(boardId)}/sprint?state=active`);
    const sprint = page.values?.[0];
    return sprint ? { id: sprint.id, name: sprint.name } : null;
  }

  /**
   * Create an issue. `fields` carries the custom fields `getCreateMeta`
   * resolved, keyed by their ids.
   *
   * Not retried: a timeout can land after Jira created the issue. A 400 is
   * Jira refusing the request, so nothing was created and it is safe to post
   * once more with the description flattened — the same fallback a comment
   * gets. A 400 about a field fails the second time too, and propagates.
   */
  async createIssue(params: {
    projectKey: string;
    issueTypeId: string;
    summary: string;
    description?: string;
    /** A last line under the description (`markdownToAdf`'s `footer`). */
    footer?: string;
    fields?: Record<string, unknown>;
  }): Promise<{ id: string; key: string }> {
    const post = (description: unknown) =>
      this.request<{ id: string; key: string }>(
        "/rest/api/3/issue",
        {
          method: "POST",
          body: JSON.stringify({
            fields: {
              ...params.fields,
              project: { key: params.projectKey },
              issuetype: { id: params.issueTypeId },
              summary: params.summary,
              ...(description ? { description } : {}),
            },
          }),
        },
        { idempotent: false },
      );
    const { description = "", footer } = params;
    if (!description && !footer) return post(undefined);
    try {
      return await post(markdownToAdf(description, { footer }));
    } catch (err) {
      if (!(err instanceof JiraRequestError) || err.status !== 400) throw err;
      console.warn(`[jira] description rejected as ADF, posting flat: ${err}`);
      return post(
        textToAdf([description, footer].filter((part) => part).join("\n")),
      );
    }
  }

  /** Assign the issue to an account, or unassign it (`null`). */
  async assignIssue(
    issueIdOrKey: string,
    accountId: string | null,
  ): Promise<void> {
    await this.request<void>(
      `/rest/api/3/issue/${encodeURIComponent(issueIdOrKey)}/assignee`,
      { method: "PUT", body: JSON.stringify({ accountId }) },
    );
  }

  /** Add and remove labels; adding one it has, or removing one it lacks, is a no-op. */
  async editLabels(
    issueIdOrKey: string,
    change: { add: readonly string[]; remove: readonly string[] },
  ): Promise<void> {
    await this.request<void>(
      `/rest/api/3/issue/${encodeURIComponent(issueIdOrKey)}`,
      {
        method: "PUT",
        body: JSON.stringify({
          update: {
            labels: [
              ...change.add.map((label) => ({ add: label })),
              ...change.remove.map((label) => ({ remove: label })),
            ],
          },
        }),
      },
    );
  }

  /**
   * The account id of the person with this email, among the site's users
   * the credential sees. Jira hides most addresses, so a search that finds
   * exactly one person counts too; none, or several without the address,
   * is null.
   */
  async findUserByEmail(email: string): Promise<string | null> {
    const query = new URLSearchParams({ query: email, maxResults: "10" });
    const found = await this.request<
      Array<{
        accountId?: unknown;
        accountType?: unknown;
        emailAddress?: unknown;
      }>
    >(`/rest/api/3/user/search?${query}`);
    const people = (Array.isArray(found) ? found : []).filter(
      (user) =>
        typeof user.accountId === "string" &&
        user.accountId !== "" &&
        user.accountType !== "app",
    );
    const wanted = email.trim().toLowerCase();
    const exact = people.find(
      (user) =>
        typeof user.emailAddress === "string" &&
        user.emailAddress.toLowerCase() === wanted,
    );
    const person = exact ?? (people.length === 1 ? people[0] : undefined);
    return person ? String(person.accountId) : null;
  }

  /** The keys of the issues linked to this one, by link type name. */
  async listLinkedIssueKeys(
    issueIdOrKey: string,
    linkType: string,
  ): Promise<string[]> {
    const issue = await this.request<{
      fields?: {
        issuelinks?: Array<{
          type?: { name?: string };
          inwardIssue?: { key?: string };
          outwardIssue?: { key?: string };
        }>;
      };
    }>(
      `/rest/api/3/issue/${encodeURIComponent(issueIdOrKey)}?fields=issuelinks`,
    );
    return (issue.fields?.issuelinks ?? []).flatMap((link) => {
      if (link.type?.name !== linkType) return [];
      const key = link.inwardIssue?.key ?? link.outwardIssue?.key;
      return key ? [key] : [];
    });
  }

  /** Link two issues. Not retried: a second POST adds a second link. */
  async linkIssues(
    linkType: string,
    inwardKey: string,
    outwardKey: string,
  ): Promise<void> {
    await this.request<void>(
      "/rest/api/3/issueLink",
      {
        method: "POST",
        body: JSON.stringify({
          type: { name: linkType },
          inwardIssue: { key: inwardKey },
          outwardIssue: { key: outwardKey },
        }),
      },
      { idempotent: false },
    );
  }

  /** Attachments on the issue. */
  async listAttachments(issueId: string): Promise<JiraAttachment[]> {
    const issue = await this.request<{
      fields?: { attachment?: JiraAttachment[] };
    }>(`/rest/api/3/issue/${encodeURIComponent(issueId)}?fields=attachment`);
    return issue.fields?.attachment ?? [];
  }
}

/** Plain text → minimal ADF: one paragraph per non-empty line. The fallback
 *  for a body `markdownToAdf` renders into something Jira refuses. */
export function textToAdf(text: string): unknown {
  const lines = text.split("\n").filter((line) => line.trim() !== "");
  return {
    type: "doc",
    version: 1,
    content:
      lines.length > 0
        ? lines.map((line) => ({
            type: "paragraph",
            content: [{ type: "text", text: line }],
          }))
        : [{ type: "paragraph", content: [] }],
  };
}

interface MentionAttrs {
  id?: unknown;
  text?: unknown;
}

/** The display name ADF usually ships inside the mention itself (`"@Jane Doe"`),
 *  normalized without its `@`. Absent on mentions written through the API, and
 *  on some older bodies — those need the account-id lookup. */
function mentionLabel(attrs: MentionAttrs | undefined): string | null {
  const text = typeof attrs?.text === "string" ? attrs.text.trim() : "";
  const label = text.startsWith("@") ? text.slice(1).trim() : text;
  return label === "" ? null : label;
}

function mentionText(
  attrs: MentionAttrs | undefined,
  names: ReadonlyMap<string, string>,
): string {
  const id = typeof attrs?.id === "string" && attrs.id !== "" ? attrs.id : "";
  const name = mentionLabel(attrs) ?? (id ? names.get(id) : undefined);
  if (!id && !name) return UNKNOWN_MENTION;
  return mentionMarkdown(id || undefined, name);
}

/** Account ids in a body that a name lookup has to resolve, so a run can batch
 *  them into one request instead of rendering opaque ids. Mentions that already
 *  carry their name (the common ADF case) contribute nothing. */
export function collectMentionAccountIds(body: unknown): string[] {
  const ids = new Set<string>();
  collectMentions(body, ids);
  return [...ids];
}

function collectMentions(body: unknown, ids: Set<string>): void {
  if (typeof body === "string") {
    for (const id of collectWikiMentionAccountIds(body)) ids.add(id);
    return;
  }
  if (!body || typeof body !== "object") return;
  const node = body as {
    type?: string;
    attrs?: MentionAttrs;
    content?: unknown[];
  };
  if (node.type === "mention") {
    const id = typeof node.attrs?.id === "string" ? node.attrs.id : "";
    if (id && !mentionLabel(node.attrs)) ids.add(id);
    return;
  }
  for (const child of Array.isArray(node.content) ? node.content : []) {
    collectMentions(child, ids);
  }
}

interface AdfNode {
  type?: string;
  text?: string;
  attrs?: Record<string, unknown> & MentionAttrs;
  content?: unknown[];
  marks?: unknown[];
}

/**
 * How a body is rendered: a card's summary drops marks and media
 * (`jiraBodyToText`), a channel message keeps them (`adfToMarkdown`).
 */
interface AdfRender {
  marks: boolean;
  mention(attrs: MentionAttrs | undefined): string;
  /** A `media`/`mediaInline` node; "" drops it. */
  media(attrs: Record<string, unknown> | undefined): string;
}

function adfNode(value: unknown): AdfNode | null {
  return value && typeof value === "object" ? (value as AdfNode) : null;
}

function adfChildren(node: AdfNode): unknown[] {
  return Array.isArray(node.content) ? node.content : [];
}

function attrText(node: AdfNode, key: string): string {
  const value = node.attrs?.[key];
  return typeof value === "string" ? value : "";
}

/**
 * The inline run of a node: text, breaks, mentions, and the small widgets ADF
 * uses for links, emoji and dates.
 *
 * Without `r.marks`, marks (bold, links, code) are dropped: the card is a
 * summary that links back to the issue. Anything unrecognized recurses, so a
 * node type Atlassian adds later still contributes its text instead of
 * vanishing.
 */
function inlineText(value: unknown, r: AdfRender): string {
  const node = adfNode(value);
  if (!node) return "";
  switch (node.type) {
    case "text":
      return r.marks
        ? markedText(node.text ?? "", marksOf(node))
        : (node.text ?? "");
    case "hardBreak":
      return "\n";
    case "mention":
      return r.mention(node.attrs);
    case "mediaInline":
      return r.media(node.attrs);
    case "emoji":
      return attrText(node, "text") || attrText(node, "shortName");
    case "inlineCard":
    case "blockCard":
      return attrText(node, "url");
    case "date":
      return attrText(node, "timestamp");
    case "status":
      return attrText(node, "text");
    default:
      return inlineChildren(node, r);
  }
}

interface AdfMark {
  type: string;
  href: string | null;
}

function marksOf(node: AdfNode): AdfMark[] {
  return (Array.isArray(node.marks) ? node.marks : []).flatMap((value) => {
    const mark = adfNode(value);
    if (!mark?.type) return [];
    const href = mark.attrs?.href;
    return [{ type: mark.type, href: typeof href === "string" ? href : null }];
  });
}

/** Adjacent text with the same marks renders as one run: `**a****b**` would
 *  not read as bold. */
function inlineChildren(node: AdfNode, r: AdfRender): string {
  const children = adfChildren(node);
  if (!r.marks) return children.map((child) => inlineText(child, r)).join("");
  const runs: Array<string | { text: string; marks: AdfMark[]; key: string }> =
    [];
  for (const child of children) {
    const text = adfNode(child);
    if (text?.type !== "text") {
      runs.push(inlineText(child, r));
      continue;
    }
    const marks = marksOf(text);
    const key = JSON.stringify(marks);
    const last = runs.at(-1);
    if (typeof last === "object" && last.key === key) {
      last.text += text.text ?? "";
    } else {
      runs.push({ text: text.text ?? "", marks, key });
    }
  }
  return runs
    .map((run) =>
      typeof run === "string" ? run : markedText(run.text, run.marks),
    )
    .join("");
}

/** Only addresses a reader can follow safely; anything else stays text. */
function safeHref(href: string | null): string | null {
  if (!href || !/^(https?:|mailto:)/i.test(href.trim())) return null;
  return href.trim().replace(/[\s()<>]/g, (c) => encodeURIComponent(c));
}

function codeSpan(text: string): string {
  const longest = Math.max(
    0,
    ...[...text.matchAll(/`+/g)].map((match) => match[0].length),
  );
  const fence = "`".repeat(longest + 1);
  return longest ? `${fence} ${text} ${fence}` : `${fence}${text}${fence}`;
}

/** Markers hug the text: `** bold **` is not bold, so edge spaces go outside. */
function markedText(text: string, marks: AdfMark[]): string {
  const [, lead = "", core = "", trail = ""] =
    /^(\s*)([\s\S]*?)(\s*)$/.exec(text) ?? [];
  if (core === "" || marks.length === 0) return text;
  const has = (type: string) => marks.some((mark) => mark.type === type);
  let out = has("code") ? codeSpan(core) : core;
  if (has("em")) out = `*${out}*`;
  if (has("strong")) out = `**${out}**`;
  if (has("strike")) out = `~~${out}~~`;
  const href = safeHref(
    marks.find((mark) => mark.type === "link")?.href ?? null,
  );
  if (href) out = `[${out}](${href})`;
  return lead + out + trail;
}

/** Indent every line but the first, so a list item's second paragraph stays
 *  inside the item instead of ending it. Blank lines are left blank rather than
 *  padded — the separator between an item's paragraphs must not carry trailing
 *  whitespace. */
function hangingIndent(text: string, width: number): string {
  const pad = " ".repeat(width);
  return text
    .split("\n")
    .map((line, index) => (index === 0 || line === "" ? line : pad + line))
    .join("\n");
}

function prefixLines(text: string, prefix: string): string {
  return text
    .split("\n")
    .map((line) => (line === "" ? prefix.trimEnd() : prefix + line))
    .join("\n");
}

/** One list, its items marked and their continuation lines indented under the
 *  marker. `marker` decides bullet vs number vs checkbox. */
function listText(
  node: AdfNode,
  r: AdfRender,
  marker: (item: AdfNode, index: number) => string,
): string {
  const items = adfChildren(node)
    .map(adfNode)
    .filter((item): item is AdfNode => item !== null);
  return items
    .map((item, index) => {
      const bullet = marker(item, index);
      const body = blockTexts(adfChildren(item), r).join("\n\n");
      return bullet + hangingIndent(body, bullet.length);
    })
    .join("\n");
}

/**
 * A table cell flattened to one line: a newline or a bare pipe would each break
 * the row apart, so they are folded and escaped rather than emitted.
 *
 * Backslashes are escaped BEFORE pipes, and the order is load-bearing. A cell
 * reading `a\|b` would otherwise come out as `a\\|b`, where markdown reads the
 * pair as one literal backslash and the pipe as a live column separator — the
 * exact break the escape exists to prevent.
 */
function cellText(value: unknown, r: AdfRender): string {
  const node = adfNode(value);
  if (!node) return "";
  return blockTexts(adfChildren(node), r)
    .join(" ")
    .replace(/\s*\n\s*/g, " ")
    .replace(/\\/g, "\\\\")
    .replace(/\|/g, "\\|")
    .trim();
}

/**
 * An ADF table as a markdown one.
 *
 * The delimiter row goes under the first row whether or not it is made of
 * header cells: markdown has no way to render a table without one, and a body
 * row promoted to a header reads far better than a table that does not render.
 */
function tableText(node: AdfNode, r: AdfRender): string {
  const rows = adfChildren(node)
    .map(adfNode)
    .filter((row): row is AdfNode => row?.type === "tableRow")
    .map((row) => adfChildren(row).map((cell) => cellText(cell, r)));
  if (rows.length === 0) return "";
  const width = Math.max(...rows.map((row) => row.length));
  const line = (cells: string[]) =>
    `| ${[...cells, ...Array(width - cells.length).fill("")].join(" | ")} |`;
  const [header, ...body] = rows as [string[], ...string[][]];
  return [
    line(header),
    `| ${Array(width).fill("---").join(" | ")} |`,
    ...body.map(line),
  ].join("\n");
}

/** The block-level nodes of one container, each rendered whole, with the empty
 *  ones dropped so a stray media node does not leave a blank paragraph. */
function blockTexts(values: unknown[], r: AdfRender): string[] {
  return values
    .map((value) => blockText(value, r))
    .filter((text) => text.trim() !== "");
}

/**
 * One block, rendered as the markdown the card's description field is written
 * in (that is already the contract — a v2 wiki body goes through
 * {@link wikiToMarkdown}).
 *
 * Every container that holds siblings has to say how they are separated. The
 * previous version answered that only for `doc` and concatenated everywhere
 * else, so a table came out as its cells run together and a list as its items
 * run together — the text was all present and none of it was readable.
 */
function blockText(value: unknown, r: AdfRender): string {
  const node = adfNode(value);
  if (!node) return "";
  switch (node.type) {
    case "doc":
      return blockTexts(adfChildren(node), r).join("\n\n");
    case "heading": {
      const level = Number(node.attrs?.level);
      const depth = Number.isInteger(level)
        ? Math.min(Math.max(level, 1), 6)
        : 1;
      return `${"#".repeat(depth)} ${inlineText(node, r)}`;
    }
    case "bulletList":
      return listText(node, r, () => "- ");
    case "orderedList": {
      const start = Number(node.attrs?.order);
      const first = Number.isInteger(start) && start > 0 ? start : 1;
      return listText(node, r, (_item, index) => `${first + index}. `);
    }
    case "taskList":
      return listText(node, r, (item) =>
        attrText(item, "state") === "DONE" ? "- [x] " : "- [ ] ",
      );
    case "codeBlock": {
      const code = inlineText(node, { ...r, marks: false });
      // A fence the code itself contains would end the block early.
      const fence = r.marks && code.includes("```") ? "````" : "```";
      return `${fence}${attrText(node, "language")}\n${code}\n${fence}`;
    }
    case "blockquote":
    case "panel":
      return prefixLines(blockTexts(adfChildren(node), r).join("\n\n"), "> ");
    case "rule":
      return "---";
    case "table":
      return tableText(node, r);
    case "expand":
    case "nestedExpand": {
      const title = attrText(node, "title").trim();
      const body = blockTexts(adfChildren(node), r).join("\n\n");
      return title ? `**${title}**\n\n${body}` : body;
    }
    case "media":
      return r.media(node.attrs);
    case "mediaSingle":
    case "mediaGroup":
      return blockTexts(adfChildren(node), r).join("\n\n");
    default:
      return inlineText(node, r);
  }
}

/** Jira rich body → the markdown a card's description is written in. The Agile
 *  API returns v2-style STRING bodies (wiki markup — converted by
 *  {@link wikiToMarkdown}); REST v3 returns an ADF tree, rendered block by
 *  block: headings, lists, task lists, code blocks, quotes and tables all keep
 *  their shape. ADF marks and media are dropped — the card links back to the
 *  issue for full fidelity. */
export function jiraBodyToText(
  adf: unknown,
  names: ReadonlyMap<string, string> = new Map(),
): string {
  if (typeof adf === "string") return wikiToMarkdown(adf, names);
  if (!adf || typeof adf !== "object") return "";
  return blockText(adf, {
    marks: false,
    mention: (attrs) => mentionText(attrs, names),
    media: () => "",
  });
}

/**
 * Jira rich body → the markdown a channel message keeps: what
 * {@link jiraBodyToText} renders, plus marks (bold, italics, code, strike,
 * links), mentions as `@Name`, and media as a placeholder naming the
 * attachment it shows when one of `attachments` has its file name.
 */
export function adfToMarkdown(
  body: unknown,
  opts: {
    names?: ReadonlyMap<string, string>;
    attachments?: ReadonlyArray<{ filename: string }>;
  } = {},
): string {
  const names = opts.names ?? new Map<string, string>();
  const mention = (id: string | undefined, label: string | undefined) =>
    plainMentionMarkdown(label ?? (id ? names.get(id) : undefined));
  if (typeof body === "string") return wikiToMarkdown(body, names, mention);
  if (!body || typeof body !== "object") return "";
  const files = new Set((opts.attachments ?? []).map((a) => a.filename));
  return blockText(body, {
    marks: true,
    mention: (attrs) =>
      mention(
        typeof attrs?.id === "string" && attrs.id !== "" ? attrs.id : undefined,
        mentionLabel(attrs) ?? undefined,
      ),
    media: (attrs) => {
      // The node addresses a media-services id, not the attachment's; the
      // file name in `alt` is what ties it to one.
      const alt = typeof attrs?.alt === "string" ? attrs.alt : "";
      return files.has(alt)
        ? `[attachment: ${alt.replace(/([\\[\]])/g, "\\$1")}]`
        : "[attachment]";
    },
  });
}

/**
 * Account id → display name, resolved once per client.
 *
 * Unresolved ids are cached as such: a deleted account, or a credential
 * without the "Browse users and groups" global permission, must not re-cost a
 * request for every issue that mentions it. A lookup failure degrades the text
 * to `@unknown` — it never fails the read, which would strand every other
 * field over a cosmetic detail.
 */
export class JiraUserDirectory {
  private readonly names = new Map<string, string | null>();
  private lookupsDisabled = false;

  constructor(private readonly client: JiraClient) {}

  async resolve(accountIds: string[]): Promise<ReadonlyMap<string, string>> {
    const missing = this.lookupsDisabled
      ? []
      : [...new Set(accountIds.filter((id) => !this.names.has(id)))];
    for (let at = 0; at < missing.length; at += USER_LOOKUP_CHUNK) {
      const chunk = missing.slice(at, at + USER_LOOKUP_CHUNK);
      // Seeded before the call so ids Jira silently omits aren't re-requested.
      for (const id of chunk) this.names.set(id, null);
      try {
        for (const user of await this.client.listUsersByAccountId(chunk)) {
          if (user.displayName)
            this.names.set(user.accountId, user.displayName);
        }
      } catch (err) {
        // Latched, not retried per id: a credential without the permission
        // would otherwise cost one failing round-trip per mentioned account.
        this.lookupsDisabled = true;
        console.warn(
          "[jira] user lookup failed, mentions render as @unknown for this run:",
          err instanceof Error ? err.message : err,
        );
        break;
      }
    }
    const resolved = new Map<string, string>();
    for (const id of accountIds) {
      const name = this.names.get(id);
      if (name) resolved.set(id, name);
    }
    return resolved;
  }
}

/**
 * The media uuid out of the `Location` the attachment-content endpoint
 * redirects to, or null when the header is absent or shaped differently.
 *
 * Pure, so the parse is unit-tested: the uuid is what an ADF `media` node
 * addresses, and getting it wrong makes Jira reject the whole comment.
 */
export function mediaUuidFromLocation(location: string | null): string | null {
  if (!location) return null;
  const match =
    /\/([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})(?:[/?]|$)/i.exec(
      location,
    );
  return match?.[1] ?? null;
}
