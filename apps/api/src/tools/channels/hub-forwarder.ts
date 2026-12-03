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
 *
 * The hub's copy of a message doesn't say where a worker stored its files
 * (`channel-uploads.ts`), so each batch looks them up where Studio would have
 * put them, and removes the folder of a message deleted or withheld there.
 */

import type { Pool } from "pg";
import type {
  ChannelConversationRules,
  ChannelEvent,
  ChannelSourceSync,
  ChannelsStorage,
} from "@/storage/channels";
import { planEventFiles, removeMediaDirs } from "./channel-uploads";
import { channelMediaDir, MEDIA_VOLUME } from "./hub-media";

/** Rows per connection per tick, conversations and messages together. */
const HUB_BATCH = 1000;

/**
 * Conversations a rules pass re-reads per connection. Passes walk the
 * connection's conversations window by window, so each one is re-read every
 * `ceil(total / RULES_BATCH)` passes.
 */
const RULES_BATCH = 5000;

/**
 * Message folders removed per connection per tick. A batch with more ends at
 * the message of the last one, and the next tick goes on from there.
 */
const MEDIA_REMOVALS_PER_TICK = 50;

/** The org's `home` volume, as far as the forwarder uses it. */
export interface ForwarderFiles {
  /** Which of `paths` are there, files and folders: one lookup. */
  entryKinds(
    volume: string,
    paths: string[],
  ): Promise<Map<string, "file" | "dir">>;
  delete(volume: string, path: string, opts: { actor: string }): Promise<void>;
}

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
}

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
        raw: { withheld: m.withheld },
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
          m.author_id, m.author_name, m.ts,
          CASE WHEN m.withheld THEN NULL ELSE m.text END AS text,
          CASE WHEN m.withheld THEN NULL ELSE m.derived_text END AS derived_text,
          CASE WHEN m.withheld THEN NULL ELSE m.attachments END AS attachments,
          m.kind, m.reply_to, m.thread_id, m.offset_ms, m.duration_ms,
          m.edited_at, m.deleted_at, m.withheld,
          ${mirroredAt("m")} AS mirrored_at
        FROM channels.messages m
        JOIN channels.conversations c ON c.id = m.conversation_id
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
          `SELECT external_id, name, email, phone FROM channels.people
            WHERE id = ANY($1::text[])`,
          [authors],
        )
      ).rows
    : [];
  return { ...batch, people };
}

type HubBatch = Awaited<ReturnType<typeof readHub>>;

/** `batch` up to and including its message `last`. */
function cutAt(batch: HubBatch, last: HubMessage): HubBatch {
  const cursor = { at: last.mirrored_at, id: last.id };
  return {
    ...batch,
    conversations: batch.conversations.filter((c) => !after(c, cursor)),
    messages: batch.messages.slice(0, batch.messages.indexOf(last) + 1),
    cursor,
  };
}

/**
 * A batch as events, each attachment with the `path` of its file when a
 * worker stored one, and the folders to remove (messages deleted or withheld
 * at the hub that still have one). One lookup, and none for a batch without
 * attachments, deletes or withheld messages. With more than `maxRemovals`
 * folders to remove, the batch is cut after that many.
 */
export async function resolveBatchFiles(
  source: string,
  batch: HubBatch,
  files: Pick<ForwarderFiles, "entryKinds"> | undefined,
  maxRemovals: number = MEDIA_REMOVALS_PER_TICK,
): Promise<{ batch: HubBatch; events: ChannelEvent[]; remove: string[] }> {
  const events = toEvents(source, batch);
  if (!files) return { batch, events, remove: [] };
  const plan = planEventFiles(source, events);
  if (plan.paths.length === 0 && plan.removed.length === 0) {
    return { batch, events, remove: [] };
  }
  const kinds = await files.entryKinds(MEDIA_VOLUME, [
    ...plan.paths,
    ...plan.removed,
  ]);
  const live = new Set(
    [...kinds].flatMap(([path, kind]) => (kind === "file" ? [path] : [])),
  );
  const remove = plan.removed.filter((dir) => kinds.get(dir) === "dir");
  const lastDir = remove.length > maxRemovals ? remove[maxRemovals - 1] : null;
  const last =
    lastDir &&
    batch.messages.find(
      (m) =>
        channelMediaDir(source, m.conversation_external_id, m.external_id) ===
        lastDir,
    );
  if (!last) return { batch, events: plan.locate(live), remove };
  const cut = cutAt(batch, last);
  return {
    batch: cut,
    events: planEventFiles(source, toEvents(source, cut)).locate(live),
    remove: remove.slice(0, maxRemovals),
  };
}

/**
 * One connection's tick. Never throws: a failure is recorded on the
 * connection (the cursor stays) and the next connection still runs.
 */
export async function forwardConnection(
  storage: ChannelsStorage,
  source: Pool,
  connection: ChannelSourceSync,
  /**
   * `rulesPass`: also run that rules pass (see `readHubRules`). `files`: the
   * org's files, to find and remove message media; without it neither happens.
   */
  opts: {
    limit?: number;
    rulesPass?: number;
    files?: ForwarderFiles;
    maxRemovals?: number;
  } = {},
): Promise<{ forwarded: number; error?: string }> {
  const hubConnectionId = `${connection.source}:${connection.externalId}`;
  try {
    const { batch, events, remove } = await resolveBatchFiles(
      connection.source,
      await readHub(
        source,
        hubConnectionId,
        connection.cursor,
        opts.limit ?? HUB_BATCH,
      ),
      opts.files,
      opts.maxRemovals,
    );
    if (batch.cursor) {
      await storage.ingest(connection.organizationId, connection.id, events);
    }
    // After the messages, like the workers' route. A folder that can't be
    // removed stays: the cursor moves on all the same.
    const { files } = opts;
    if (files) {
      const failures: string[] = [];
      for (const dir of remove) {
        await removeMediaDirs(files, [dir]).catch((err) =>
          failures.push(err instanceof Error ? err.message : String(err)),
        );
      }
      if (failures.length > 0) {
        console.warn(
          `[channels-forwarder] connection ${connection.id}: ${failures.length} of ${remove.length} media folders not removed: ${failures[0]}`,
        );
      }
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
