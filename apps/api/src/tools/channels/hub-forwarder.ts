/**
 * Copies the channels hub into Studio. The hub's Postgres keeps every channel
 * in one `channels` schema, stamped with `mirrored_at` whenever a row
 * changes; each Studio connection keeps a cursor there and, per tick, takes
 * the next rows of its hub connection (`<source>:<external_id>`) and feeds
 * them to the same ingest the workers' route uses.
 *
 * Personal rows never leave the hub. Sensitive (withheld) messages arrive
 * without content and clear whatever content Studio had for them.
 *
 * Who else may read a conversation comes along too: the hub's `visibility`
 * (pending = internal) and, as `account` labels, the accounts the hub's
 * `org_access` ties it to. The hub changes those without moving `mirrored_at`,
 * so rules passes re-read them, one window of conversations per pass.
 */

import type { Pool } from "pg";
import type {
  ChannelConversationRules,
  ChannelEvent,
  ChannelSourceSync,
  ChannelsStorage,
} from "@/storage/channels";

/** Rows per connection per tick, conversations and messages together. */
const HUB_BATCH = 1000;

/**
 * Conversations a rules pass re-reads per connection. Passes walk the
 * connection's conversations window by window, so each one is re-read every
 * `ceil(total / RULES_BATCH)` passes.
 */
const RULES_BATCH = 5000;

/** The label key the hub's account links arrive under. */
const ACCOUNT_LABEL_KEY = "account";

export interface HubCursor {
  at: string;
  id: string;
}

interface HubRow {
  id: string;
  external_id: string;
  /** ISO, microseconds: the cursor must be exact. */
  mirrored_at: string;
}

export interface HubConversation extends HubRow {
  kind: string | null;
  title: string | null;
  parent_id: string | null;
  space: string | null;
  started_at: Date | null;
  last_message_at: Date | null;
  deleted_at: Date | null;
  /** internal | external | null (pending: nobody outside the owner). */
  visibility: string | null;
  /** The accounts the hub's `org_access` ties it to. */
  accounts: string[] | null;
}

export interface HubMessage extends HubRow {
  conversation_external_id: string;
  author_id: string | null;
  author_name: string | null;
  /** The author's picture, from the hub's linked person (not every source has one). */
  author_photo_url?: string | null;
  ts: Date;
  text: string | null;
  derived_text: string | null;
  kind: string | null;
  reply_to: string | null;
  thread_id: string | null;
  attachments: unknown;
  offset_ms: number | null;
  duration_ms: number | null;
  edited_at: Date | null;
  deleted_at: Date | null;
  withheld: boolean;
}

export interface HubPerson {
  external_id: string;
  name: string | null;
  email: string | null;
  phone: string | null;
  photo_url?: string | null;
}

/** Fetches one message's file and returns the Studio URL it now lives at. */
export type FetchMedia = (m: {
  conversation_id: string;
  message_id: string;
  mimetype: string | undefined;
  bytes: number | undefined;
}) => Promise<string | undefined>;

const after = (a: HubRow, b: HubCursor) =>
  a.mirrored_at > b.at || (a.mirrored_at === b.at && a.id > b.id);

/**
 * The first `limit` rows of both streams in (mirrored_at, id) order, and the
 * cursor after them. Each stream comes sorted and capped at `limit`, so this
 * prefix is exactly what one query over both would have returned.
 */
export function takeInOrder(
  conversations: HubConversation[],
  messages: HubMessage[],
  limit: number,
): {
  conversations: HubConversation[];
  messages: HubMessage[];
  cursor: HubCursor | null;
} {
  let c = 0;
  let m = 0;
  let last: HubRow | null = null;
  while (c + m < limit && (c < conversations.length || m < messages.length)) {
    const conv = conversations[c];
    const msg = messages[m];
    if (conv && (!msg || !after(conv, { at: msg.mirrored_at, id: msg.id }))) {
      last = conv;
      c++;
    } else if (msg) {
      last = msg;
      m++;
    }
  }
  return {
    conversations: conversations.slice(0, c),
    messages: messages.slice(0, m),
    cursor: last ? { at: last.mirrored_at, id: last.id } : null,
  };
}

const opt = <T>(value: T | null): T | undefined => value ?? undefined;

/** Hub ids are `<source>:<id>`; Studio keeps the id at the source. */
const strip = (source: string, id: string | null) =>
  id?.startsWith(`${source}:`) ? id.slice(source.length + 1) : opt(id);

/** Each source shapes its attachments; keep what the ingest contract names. */
function attachmentsOf(value: unknown) {
  if (!Array.isArray(value)) return undefined;
  const str = (v: unknown) => (typeof v === "string" ? v : undefined);
  return value.flatMap((a) => {
    if (!a || typeof a !== "object") return [];
    const r = a as Record<string, unknown>;
    const size = r.bytes ?? r.size;
    return [
      {
        name: str(r.file_name) ?? str(r.filename) ?? str(r.name),
        type: str(r.mimetype) ?? str(r.content_type) ?? str(r.type),
        size:
          typeof size === "number" && Number.isInteger(size) && size >= 0
            ? size
            : undefined,
        url: str(r.url),
      },
    ];
  });
}

/** A hub conversation's visibility and labels, as Studio keeps them. */
export function rulesOf(c: {
  external_id: string;
  visibility: string | null;
  accounts: string[] | null;
}): ChannelConversationRules {
  return {
    id: c.external_id,
    visibility: c.visibility === "external" ? "external" : "internal",
    labels: [...new Set(c.accounts ?? [])]
      .filter((a) => a.trim().length > 0 && a.length <= 200)
      .sort()
      .slice(0, 50)
      .map((value) => ({ key: ACCOUNT_LABEL_KEY, value })),
  };
}

/** Hub rows as ingestion events for a connection of `source`. */
export function toEvents(
  source: string,
  rows: {
    conversations: HubConversation[];
    messages: HubMessage[];
    people: HubPerson[];
  },
): ChannelEvent[] {
  const events: ChannelEvent[] = [];
  for (const c of rows.conversations) {
    events.push({
      type: "conversation.upsert",
      conversation: {
        id: c.external_id,
        kind: opt(c.kind),
        title: opt(c.title),
        parent_id: strip(source, c.parent_id),
        space: opt(c.space),
        started_at: opt(c.started_at),
        last_message_at: opt(c.last_message_at),
        deleted_at: opt(c.deleted_at),
        visibility: rulesOf(c).visibility,
        labels: rulesOf(c).labels,
      },
    });
  }
  for (const p of rows.people) {
    events.push({
      type: "person.upsert",
      person: {
        id: p.external_id,
        name: opt(p.name),
        email: opt(p.email),
        phone: opt(p.phone),
        raw: p.photo_url ? { photo_url: p.photo_url } : undefined,
      },
    });
  }
  for (const m of rows.messages) {
    events.push({
      type: "message.upsert",
      message: {
        id: m.external_id,
        conversation_id: m.conversation_external_id,
        author_id: strip(source, m.author_id),
        author_name: opt(m.author_name),
        ts: m.ts,
        text: m.withheld ? undefined : opt(m.text),
        derived_text: m.withheld ? undefined : opt(m.derived_text),
        kind: opt(m.kind),
        reply_to: opt(m.reply_to),
        thread_id: opt(m.thread_id),
        attachments: m.withheld ? undefined : attachmentsOf(m.attachments),
        offset_ms: opt(m.offset_ms),
        duration_ms: opt(m.duration_ms),
        edited_at: opt(m.edited_at),
        // Always sent, so a message that stops being withheld shows again.
        raw: {
          withheld: m.withheld,
          ...(m.author_photo_url
            ? { author_photo_url: m.author_photo_url }
            : {}),
        },
      },
    });
    if (m.deleted_at) {
      events.push({
        type: "message.delete",
        message: {
          id: m.external_id,
          conversation_id: m.conversation_external_id,
          deleted_at: m.deleted_at,
        },
      });
    }
  }
  return events;
}

const mirroredAt = (t: string) =>
  `to_char(${t}.mirrored_at at time zone 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"')`;

/**
 * After the cursor ($2, $3), in an order Postgres and JS agree on ("C"). The
 * plain `mirrored_at >= $2` is what the (mirrored_at, id) index can range
 * over; the row comparison alone (with COLLATE "C") can't use it.
 *
 * ponytail: a hub transaction stamps mirrored_at at its start, so a row can
 * commit behind a cursor that already passed it. Rows younger than a minute
 * wait a tick; a hub transaction open longer than that can still be missed.
 */
const next = (t: string) =>
  `${t}.mirrored_at < now() - interval '1 minute'
    AND ($2::timestamptz IS NULL
      OR (${t}.mirrored_at >= $2::timestamptz
        AND (${t}.mirrored_at, ${t}.id COLLATE "C") > ($2::timestamptz, $3::text)))`;

/** The accounts the hub ties conversation `c` to. */
const ACCOUNTS_OF = `coalesce((SELECT array_agg(DISTINCT a.account_slug ORDER BY a.account_slug)
    FROM channels.org_access a
    WHERE a.conversation_id = c.id AND a.account_slug IS NOT NULL), '{}') AS accounts`;

/**
 * One window of a hub connection's conversations, with their visibility and
 * accounts: window `pass` modulo how many windows there are.
 */
async function readHubRules(
  source: Pool,
  hubConnectionId: string,
  pass: number,
): Promise<ChannelConversationRules[]> {
  const total = Number(
    (
      await source.query<{ n: string }>(
        `SELECT count(*) AS n FROM channels.conversations
          WHERE primary_connection = $1 AND personal_owner IS NULL`,
        [hubConnectionId],
      )
    ).rows[0]?.n ?? 0,
  );
  if (total === 0) return [];
  const windows = Math.ceil(total / RULES_BATCH);
  const offset = (Math.abs(Math.trunc(pass)) % windows) * RULES_BATCH;
  const { rows } = await source.query<{
    external_id: string;
    visibility: string | null;
    accounts: string[] | null;
  }>(
    `SELECT external_id, visibility, ${ACCOUNTS_OF}
      FROM channels.conversations c
      WHERE primary_connection = $1 AND personal_owner IS NULL
      ORDER BY id COLLATE "C"
      LIMIT $2 OFFSET $3`,
    [hubConnectionId, RULES_BATCH, offset],
  );
  return rows.map(rulesOf);
}

/**
 * The next rows of one hub connection after `cursor`. Explicit columns only:
 * the hub login may not read every column (content_enc).
 */
async function readHub(
  source: Pool,
  hubConnectionId: string,
  cursor: HubCursor | null,
  limit: number,
) {
  const params = [hubConnectionId, cursor?.at ?? null, cursor?.id ?? "", limit];
  const [conversations, messages] = await Promise.all([
    source.query<HubConversation>(
      `SELECT id, external_id, kind, title, parent_id, space, started_at,
          last_message_at, deleted_at, visibility, ${ACCOUNTS_OF},
          ${mirroredAt("c")} AS mirrored_at
        FROM channels.conversations c
        WHERE primary_connection = $1 AND personal_owner IS NULL AND ${next("c")}
        ORDER BY c.mirrored_at, c.id COLLATE "C"
        LIMIT $4`,
      params,
    ),
    source.query<HubMessage>(
      `SELECT m.id, m.external_id, c.external_id AS conversation_external_id,
          m.author_id,
          coalesce(m.author_name, p.name, ps.name) AS author_name,
          ps.photo_url AS author_photo_url, m.ts,
          CASE WHEN m.withheld THEN NULL ELSE m.text END AS text,
          CASE WHEN m.withheld THEN NULL ELSE m.derived_text END AS derived_text,
          CASE WHEN m.withheld THEN NULL ELSE m.attachments END AS attachments,
          m.kind, m.reply_to, m.thread_id, m.offset_ms, m.duration_ms,
          m.edited_at, m.deleted_at, m.withheld,
          ${mirroredAt("m")} AS mirrored_at
        FROM channels.messages m
        JOIN channels.conversations c ON c.id = m.conversation_id
        LEFT JOIN channels.people p ON p.id = m.author_id
        LEFT JOIN channels.persons ps ON ps.id = p.person_id
        WHERE c.primary_connection = $1 AND c.personal_owner IS NULL
          AND m.personal_owner IS NULL AND ${next("m")}
        ORDER BY m.mirrored_at, m.id COLLATE "C"
        LIMIT $4`,
      params,
    ),
  ]);
  const batch = takeInOrder(conversations.rows, messages.rows, limit);
  const authors = [
    ...new Set(
      batch.messages.flatMap((m) => (m.author_id ? [m.author_id] : [])),
    ),
  ];
  const people = authors.length
    ? (
        await source.query<HubPerson>(
          `SELECT p.external_id, coalesce(p.name, ps.name) AS name, p.email, p.phone,
              ps.photo_url
            FROM channels.people p LEFT JOIN channels.persons ps ON ps.id = p.person_id
            WHERE p.id = ANY($1::text[])`,
          [authors],
        )
      ).rows
    : [];
  return { ...batch, people };
}

/** Files fetched at once from the source's worker. */
const MEDIA_PARALLEL = 8;

/**
 * Gives each message whose source kept a file (`r2_key`: WhatsApp) the URL the
 * file has in Studio, as the attachment's `url`. A file the worker no longer
 * has (fetch returns undefined) goes without; a failed fetch throws, so the
 * tick retries from the same cursor. Withheld and deleted messages never get
 * their file.
 */
export async function attachMedia(
  messages: HubMessage[],
  fetchMedia: FetchMedia,
) {
  const jobs = messages.flatMap((m) =>
    m.withheld || m.deleted_at || !Array.isArray(m.attachments)
      ? []
      : m.attachments.flatMap((a: unknown) => {
          const r = a as Record<string, unknown> | null;
          return r && typeof r.r2_key === "string" && !r.deleted_at && !r.url
            ? [{ m, r }]
            : [];
        }),
  );
  for (let i = 0; i < jobs.length; i += MEDIA_PARALLEL) {
    await Promise.all(
      jobs.slice(i, i + MEDIA_PARALLEL).map(async ({ m, r }) => {
        const size = r.bytes ?? r.size;
        const url = await fetchMedia({
          conversation_id: m.conversation_external_id,
          message_id: m.external_id,
          mimetype: typeof r.mimetype === "string" ? r.mimetype : undefined,
          bytes: typeof size === "number" ? size : undefined,
        });
        if (url) r.url = url;
      }),
    );
  }
}

/**
 * One connection's tick. Never throws: a failure is recorded on the
 * connection (the cursor stays) and the next connection still runs.
 */
export async function forwardConnection(
  storage: ChannelsStorage,
  source: Pool,
  connection: ChannelSourceSync,
  /** `rulesPass`: also run that rules pass (see `readHubRules`). */
  opts: { limit?: number; rulesPass?: number; fetchMedia?: FetchMedia } = {},
): Promise<{ forwarded: number; error?: string }> {
  const hubConnectionId = `${connection.source}:${connection.externalId}`;
  try {
    const batch = await readHub(
      source,
      hubConnectionId,
      connection.cursor,
      opts.limit ?? HUB_BATCH,
    );
    if (opts.fetchMedia) await attachMedia(batch.messages, opts.fetchMedia);
    if (batch.cursor) {
      await storage.ingest(
        connection.organizationId,
        connection.id,
        toEvents(connection.source, batch),
      );
    }
    if (opts.rulesPass !== undefined) {
      await storage.applyConversationRules(
        connection.organizationId,
        connection.id,
        await readHubRules(source, hubConnectionId, opts.rulesPass),
      );
    }
    await storage.recordSourceSync(connection.id, batch.cursor);
    return { forwarded: batch.conversations.length + batch.messages.length };
  } catch (err) {
    const error = err instanceof Error ? err.message : String(err);
    await storage.recordSourceError(connection.id, error).catch(() => {});
    return { forwarded: 0, error };
  }
}
