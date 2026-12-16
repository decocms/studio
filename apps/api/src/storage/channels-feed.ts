import { type RawBuilder, sql } from "kysely";
import { z } from "zod";

/**
 * The channels message feed (CHANNELS_MESSAGE_FEED): messages across
 * conversations in one time order, filtered in one query. What a caller may
 * read is not decided here: `ChannelsStorage.feedMessages` adds the same
 * conversation filters every other read applies.
 */

/** The text a search matches; must stay identical to the `messages_fts` index. */
export const searchable = sql`to_tsvector('portuguese', coalesce(text, '') || ' ' || coalesce(derived_text, ''))`;

export type FeedOrder = "asc" | "desc";

/**
 * Where a page ended: the last message's time, the connection it is listed
 * under, its conversation and its id. Every source of one feed (the org's
 * own messages and each virtual connection's) pages from the same position.
 */
export interface FeedPosition {
  ts: string;
  c: string;
  v: string;
  e: string;
}

const FeedCursorSchema = z.object({
  o: z.enum(["asc", "desc"]),
  ts: z.iso.datetime({ offset: true }),
  c: z.string(),
  v: z.string(),
  e: z.string(),
});

export type FeedCursor = z.infer<typeof FeedCursorSchema>;

export const encodeFeedCursor = (order: FeedOrder, at: FeedPosition) =>
  Buffer.from(
    JSON.stringify({ o: order, ts: at.ts, c: at.c, v: at.v, e: at.e }),
  ).toString("base64url");

/** The cursor's position, or null when it isn't one this feed wrote. */
export function decodeFeedCursor(cursor: string): FeedCursor | null {
  try {
    const parsed = FeedCursorSchema.safeParse(
      JSON.parse(Buffer.from(cursor, "base64url").toString()),
    );
    return parsed.success ? parsed.data : null;
  } catch {
    return null;
  }
}

/** A message's place in the feed, as the cursor and the merge compare it. */
export const feedPositionOf = (m: {
  ts: string;
  connection_id: string;
  conversation_id: string;
  id: string;
}): FeedPosition => ({
  ts: m.ts,
  c: m.connection_id,
  v: m.conversation_id,
  e: m.id,
});

/**
 * Whether `a` comes before `b` in `order`. Timestamps are ISO strings in one
 * format, and ids compare by code unit as the query's `collate "C"` does.
 */
export function feedBefore(
  a: FeedPosition,
  b: FeedPosition,
  order: FeedOrder,
): boolean {
  const ka = [a.ts, a.c, a.v, a.e];
  const kb = [b.ts, b.c, b.v, b.e];
  for (let i = 0; i < ka.length; i++) {
    const x = ka[i] ?? "";
    const y = kb[i] ?? "";
    if (x !== y) return order === "asc" ? x < y : x > y;
  }
  return false;
}

export interface FeedFilter {
  /** Inclusive. */
  since?: string;
  /** Exclusive. */
  until?: string;
  connectionIds?: string[];
  conversationIds?: string[];
  sources?: string[];
  /** A piece of the author's id or name, any case. */
  author?: string;
  /** Web-search syntax over text and derived text, as the search tool takes. */
  query?: string;
  kinds?: string[];
  /** Only replies: to a message, or in a thread after its first message. */
  repliesOnly?: boolean;
}

const escapeLike = (value: string) => value.replace(/[\\%_]/g, (c) => `\\${c}`);

/**
 * The feed's filters over message `m`, its author `p` (people, left joined)
 * and its connection `cn`. Deleted messages are never in the feed.
 */
export function feedFilters(filter: FeedFilter): RawBuilder<boolean>[] {
  const where: RawBuilder<boolean>[] = [sql<boolean>`m.deleted_at is null`];
  if (filter.since) {
    where.push(sql<boolean>`m.ts >= ${filter.since}::timestamptz`);
  }
  if (filter.until) {
    where.push(sql<boolean>`m.ts < ${filter.until}::timestamptz`);
  }
  if (filter.connectionIds?.length) {
    where.push(
      sql<boolean>`m.connection_id in (${sql.join(filter.connectionIds)})`,
    );
  }
  if (filter.conversationIds?.length) {
    where.push(
      sql<boolean>`m.conversation_id in (${sql.join(filter.conversationIds)})`,
    );
  }
  if (filter.sources?.length) {
    where.push(sql<boolean>`cn.source in (${sql.join(filter.sources)})`);
  }
  if (filter.kinds?.length) {
    where.push(sql<boolean>`m.kind in (${sql.join(filter.kinds)})`);
  }
  if (filter.author) {
    const like = `%${escapeLike(filter.author)}%`;
    where.push(
      sql<boolean>`(m.author_id ilike ${like} or m.author_name ilike ${like} or p.name ilike ${like})`,
    );
  }
  if (filter.query) {
    where.push(
      sql<boolean>`${searchable} @@ websearch_to_tsquery('portuguese', ${filter.query})`,
    );
  }
  if (filter.repliesOnly) {
    // A thread's first message names the thread too (and on some sources
    // the thread is named after it): only a later one, or one naming
    // another message as its thread, is a reply. Two lookups, each served
    // by one index (the thread's, the primary key).
    where.push(sql<boolean>`(m.reply_to is not null or (m.thread_id is not null and (
      exists (
        select 1 from channels.messages t
        where t.connection_id = m.connection_id
          and t.conversation_id = m.conversation_id
          and t.thread_id = m.thread_id
          and (t.ts, t.external_id) < (m.ts, m.external_id))
      or exists (
        select 1 from channels.messages t
        where t.connection_id = m.connection_id
          and t.conversation_id = m.conversation_id
          and t.external_id = m.thread_id
          and t.external_id <> m.external_id))))`);
  }
  return where;
}

/**
 * The connection id a row is listed under: its own, or the virtual
 * connection's when one connection is read for another org (`as`).
 */
const listedConnection = (as?: string) =>
  as ? sql<string>`${as}::text` : sql<string>`m.connection_id`;

/**
 * Rows after `after` in `order`. The plain bound on `ts` lets the time index
 * start there; the row comparison breaks ties the way the query orders them.
 */
export function feedAfter(
  after: FeedPosition,
  order: FeedOrder,
  as?: string,
): RawBuilder<boolean> {
  const listed = listedConnection(as);
  const row = sql`(m.ts, ${listed} collate "C", m.conversation_id collate "C", m.external_id collate "C")`;
  const at = sql`(${after.ts}::timestamptz, ${after.c}::text collate "C", ${after.v}::text collate "C", ${after.e}::text collate "C")`;
  return order === "asc"
    ? sql<boolean>`m.ts >= ${after.ts}::timestamptz and ${row} > ${at}`
    : sql<boolean>`m.ts <= ${after.ts}::timestamptz and ${row} < ${at}`;
}

/** The feed's order, ties broken by bytes so pages from several places merge. */
export function feedOrderBy(order: FeedOrder, as?: string): RawBuilder<never> {
  const dir = order === "asc" ? sql.raw("asc") : sql.raw("desc");
  return sql<never>`m.ts ${dir}, ${listedConnection(as)} collate "C" ${dir}, m.conversation_id collate "C" ${dir}, m.external_id collate "C" ${dir}`;
}

/** How much of a message's text the feed carries. */
export const FEED_TEXT_LIMIT = 2000;

/** How much of a thread's first message (or the one replied to) it carries. */
export const FEED_CONTEXT_LIMIT = 280;

/**
 * How many of `items`, from the first, fit in `maxBytes` of JSON (each
 * item's UTF-8 bytes, summed). Never fewer than one of a non-empty list, so a
 * page always moves the cursor forward.
 */
export function countWithinBytes(
  items: readonly unknown[],
  maxBytes: number,
): number {
  let used = 0;
  for (let i = 0; i < items.length; i++) {
    used += Buffer.byteLength(JSON.stringify(items[i]));
    if (used > maxBytes) return Math.max(i, 1);
  }
  return items.length;
}

/** `text` cut at `limit` characters, and whether it was. */
export function cut(
  text: string | null,
  limit: number,
): { text: string | null; cut: boolean } {
  if (text === null || text.length <= limit) return { text, cut: false };
  return { text: text.slice(0, limit), cut: true };
}
