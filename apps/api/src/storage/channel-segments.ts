/**
 * Segments of channel conversations for message-trigger automations
 * (migrations 305 and 313): which segment a matched message joins, the
 * Studio thread each segment's turns go to, and what the segment's turns have
 * delivered.
 *
 * A turn delivers a segment's messages in the order they arrived here, not
 * by the timestamp their source gave them: a late copy with an older
 * timestamp than what was delivered still goes out, and a timestamp in the
 * future can't hold the segment's delivery back.
 *
 * Hourly caps bound what one automation and one organization can start (new
 * segments, turns), so a flood in one organization can't open turns without
 * end. Each placement also prunes its conversation's old rows (as
 * `claimTriggerFire` prunes its own), and each claimed turn the
 * organization's old turn rows.
 */

import {
  type SegmentationConfig,
  type SegmentDecision,
  type SegmentState,
  segmentKey,
  segmentMessage,
} from "@decocms/shared/channels/segment";
import {
  CHANNEL_TRIGGER,
  type StoredChannelTrigger,
} from "@decocms/shared/automations/channel-trigger";
import { threadOf, threadRootId } from "@decocms/shared/channels/threads";
import { generatePrefixedId } from "@decocms/shared/utils/generate-id";
import { type Kysely, sql } from "kysely";
import { DEX_SYSTEM_KEY } from "@/automations/builtin";
import type { Database } from "./types";

/** Open segments segmentation reads per conversation, newest first. */
const OPEN_SEGMENTS = 50;

const MINUTE_MS = 60_000;
const HOUR_MS = 60 * MINUTE_MS;
const DAY_MS = 24 * HOUR_MS;

/** A segment with no message for this long is deleted (its Studio thread
 *  stays), and a message older than this leaves its segment. */
const SEGMENT_RETENTION_MS = 30 * DAY_MS;
/** Turn rows are only read for the last hour. */
const TURN_RETENTION_MS = DAY_MS;
/** Rows one prune deletes at most; the next placement takes the rest. */
const PRUNE_BATCH = 500;

/** What one automation and one organization may start in an hour. */
export interface ChannelSegmentCaps {
  turnsPerSegmentPerHour: number;
  turnsPerAutomationPerHour: number;
  turnsPerOrgPerHour: number;
  newSegmentsPerAutomationPerHour: number;
  newSegmentsPerOrgPerHour: number;
}

export const CHANNEL_SEGMENT_CAPS: ChannelSegmentCaps = {
  turnsPerSegmentPerHour: 30,
  turnsPerAutomationPerHour: 200,
  turnsPerOrgPerHour: 600,
  newSegmentsPerAutomationPerHour: 100,
  newSegmentsPerOrgPerHour: 300,
};

export interface SegmentedMessage {
  organizationId: string;
  automationId: string;
  triggerId: string;
  connectionId: string;
  conversationId: string;
  messageId: string;
  authorId: string | null;
  ts: Date;
  threadId: string | null;
  replyTo: string | null;
  /** A top-level message starts its own platform thread here. */
  topLevelThreads: boolean;
  /** The trigger's `thread_id`: the Studio thread a new segment takes. */
  adoptThreadId?: string | null;
  /** The thread the source's agent has for the conversation now: the
   *  segment moves to it (a reset there), else takes `adoptThreadId`. */
  agentThreadId?: string | null;
}

export interface SegmentPlacement {
  segmentId: string;
  segmentKey: string;
  decision: SegmentDecision;
  /** The segment's first message no turn has delivered yet. */
  firstUndeliveredId: string;
}

/**
 * A position in a segment: when a message arrived and its id. `at` is the
 * arrival as Postgres prints it, so the cursor keeps its microseconds.
 */
export interface SegmentCursor {
  at: string;
  id: string;
}

/** What a placement is held to besides segmentation. */
export interface PlacementLimits {
  /** Messages the automation takes from one conversation per minute. */
  perConversationPerMinute: number;
  now: Date;
}

/** A turn's messages: after `after` (none: from the first) through
 *  `through`. */
export interface TurnRange {
  after: SegmentCursor | null;
  through: SegmentCursor;
}

/** What `take` took: nothing when `through` is null. `more`: messages are
 *  left behind it. */
export type TakenTurn =
  | { after: SegmentCursor | null; through: null; more: false }
  | (TurnRange & { more: boolean });

/** A segment with messages no turn delivered (`pendingSegments`). */
export interface PendingSegment {
  organizationId: string;
  segmentId: string;
  firstMessageId: string;
}

/** Why a message was not placed. */
export type PlacementRefusal =
  | "conversation_rate"
  | "automation_segments"
  | "org_segments"
  | "automation_turns"
  | "org_turns";

export type PlaceOutcome =
  | ({ placed: true } & SegmentPlacement)
  | { placed: false; why: PlacementRefusal };

/** Why a turn was not claimed. */
export type TurnRefusal = "segment_turns" | "automation_turns" | "org_turns";

export interface TurnClaim {
  /** The turn's message id: a retried delivery claims the same turn. */
  turnId: string;
  segmentId: string;
  automationId: string;
  organizationId: string;
}

/** The account a channel connection ingests as. */
export interface ConnectionAccountRow {
  externalId: string;
  name: string | null;
}

export interface TurnSegment {
  id: string;
  organizationId: string;
  automationId: string;
  triggerId: string | null;
  segmentKey: string;
  connectionId: string;
  conversationId: string;
  threadId: string | null;
}

export interface UndeliveredMessage {
  id: string;
  ts: Date;
  /** Where it is in the segment's delivery order. */
  cursor: SegmentCursor;
  authorId: string | null;
  authorName: string | null;
  text: string | null;
  /** What the source read from it beyond `text` (a transcript, the text a
   *  file holds, what it answers); none when that is all `text` shows. */
  derivedText?: string | null;
  replyTo: string | null;
  threadId: string | null;
  /** Has attachments, and is neither deleted nor withheld. */
  hasFiles?: boolean;
}

/** What a message says, for a turn that tells of it without delivering it. */
export interface SaidMessage {
  id: string;
  ts: Date;
  authorId: string | null;
  authorName: string | null;
  text: string | null;
  /** In a direct chat. */
  direct: boolean;
}

/** Where a segment's messages are stored: its own organization's
 *  connection, or the one a virtual connection reads through its key. */
export interface ReadSource {
  organizationId: string;
  connectionId: string;
}

/** What a conversation brings to the filter and to segmentation. */
export interface ConversationFacts {
  kind: string | null;
  labelValueIds: Set<string>;
}

/** A hand-over Dex's DM automation took: its trigger, and the turn
 *  debounced for it (a `SegmentTurnInput`; stored as `pump`). */
export interface HandedOver {
  triggerId: string;
  pump: {
    organizationId: string;
    segmentId: string;
    firstMessageId: string;
    /** The trigger's debounce; none on a take of an earlier release. */
    debounce?: { quiet_ms: number; max_wait_ms: number };
  };
}

/** How long a hand-over's take is kept: far past the source's retries. */
const HANDOVER_RETENTION_MS = 30 * 24 * 60 * 60 * 1000;

/** Undelivered: after the segment's `delivered_through`, by arrival and id. */
const PENDING = sql<boolean>`(s.delivered_through_ts IS NULL
  OR (m.created_at, m.message_id) > (s.delivered_through_ts, coalesce(s.delivered_through_id, '')))`;

export class ChannelSegmentsStorage {
  constructor(
    private readonly db: Kysely<Database>,
    private readonly caps: ChannelSegmentCaps = CHANNEL_SEGMENT_CAPS,
  ) {}

  /** Each connection's own account, by connection id. */
  async connectionAccounts(
    organizationId: string,
    connectionIds: string[],
  ): Promise<Map<string, ConnectionAccountRow>> {
    const found = new Map<string, ConnectionAccountRow>();
    if (connectionIds.length === 0) return found;
    const rows = await this.db
      .selectFrom("channels.connections")
      .select(["id", "external_id", "name"])
      .where("organization_id", "=", organizationId)
      .where("id", "in", connectionIds)
      .execute();
    for (const row of rows) {
      found.set(row.id, { externalId: row.external_id, name: row.name });
    }
    return found;
  }

  /** Each conversation's kind and label values, keyed by connection and
   *  conversation (`<connection>\0<conversation>`). */
  async conversationFacts(
    organizationId: string,
    conversations: { connectionId: string; conversationId: string }[],
  ): Promise<Map<string, ConversationFacts>> {
    const found = new Map<string, ConversationFacts>();
    if (conversations.length === 0) return found;
    const pairs = sql.join(
      conversations.map(
        (c) => sql`(${c.connectionId}::text, ${c.conversationId}::text)`,
      ),
    );
    const { rows } = await sql<{
      connection_id: string;
      external_id: string;
      kind: string | null;
      label_value_ids: string[] | null;
    }>`
      SELECT c.connection_id, c.external_id, c.kind,
        (SELECT array_agg(l.label_value_id) FROM channels.conversation_labels l
          WHERE l.connection_id = c.connection_id
            AND l.conversation_id = c.external_id) AS label_value_ids
      FROM channels.conversations c
      WHERE c.organization_id = ${organizationId}
        AND (c.connection_id, c.external_id) IN (${pairs})
    `.execute(this.db);
    for (const row of rows) {
      found.set(`${row.connection_id}\u0000${row.external_id}`, {
        kind: row.kind,
        labelValueIds: new Set(row.label_value_ids ?? []),
      });
    }
    return found;
  }

  /**
   * Put a message in its segment: decide with `segmentMessage`, create or
   * extend the segment, record the message in it. One placement at a time per
   * automation and conversation, since each reads the segments the last one
   * wrote; the per-conversation rate is counted under the same lock, so two
   * placements never both take the last slot.
   *
   * Refused, and nothing written, past the conversation's rate, past the
   * hour's new segments of the automation or the organization (for a message
   * that opens one), or once the automation or the organization spent the
   * hour's turns. Without `limits` (a copy of a message placed before, held
   * to them then) none of these applies.
   */
  async place(
    config: SegmentationConfig,
    message: SegmentedMessage,
    limits?: PlacementLimits,
  ): Promise<PlaceOutcome> {
    const now = limits?.now.getTime() ?? Date.now();
    // Inside the caller's transaction when it runs in one.
    const within = <T>(fn: (trx: Kysely<Database>) => Promise<T>) =>
      this.db.isTransaction ? fn(this.db) : this.db.transaction().execute(fn);
    return await within(async (trx) => {
      await sql`SELECT pg_advisory_xact_lock(hashtext(${`chseg:${message.automationId}:${message.connectionId}:${message.conversationId}`}))`.execute(
        trx,
      );
      await this.pruneConversation(trx, message, new Date(now));

      const hourAgo = new Date(now - HOUR_MS);
      if (limits) {
        const recent = await trx
          .selectFrom("channel_segment_messages as m")
          .innerJoin("channel_segments as s", "s.id", "m.segment_id")
          .select(sql<number>`count(*)::int`.as("n"))
          .where("s.automation_id", "=", message.automationId)
          .where("m.connection_id", "=", message.connectionId)
          .where("m.conversation_id", "=", message.conversationId)
          .where("m.created_at", ">=", new Date(now - MINUTE_MS))
          .executeTakeFirst();
        if ((recent?.n ?? 0) >= limits.perConversationPerMinute) {
          return { placed: false, why: "conversation_rate" } as const;
        }
        const turns = await this.turnCounts(trx, {
          automationId: message.automationId,
          organizationId: message.organizationId,
          since: hourAgo,
        });
        if (turns.automation >= this.caps.turnsPerAutomationPerHour) {
          return { placed: false, why: "automation_turns" } as const;
        }
        if (turns.org >= this.caps.turnsPerOrgPerHour) {
          return { placed: false, why: "org_turns" } as const;
        }
      }

      const segments = trx
        .selectFrom("channel_segments as s")
        .leftJoin("threads as t", "t.id", "s.thread_id")
        .select([
          "s.segment_key",
          "s.scope_author_id",
          "s.native_thread",
          "s.last_message_at",
          "t.status as thread_status",
        ])
        .where("s.automation_id", "=", message.automationId)
        .where("s.connection_id", "=", message.connectionId)
        .where("s.conversation_id", "=", message.conversationId);
      const open = await segments
        .where("s.closed_at", "is", null)
        .orderBy("s.last_message_at", "desc")
        .limit(OPEN_SEGMENTS)
        .execute();
      // The message's platform thread's segment, however old.
      const thread = threadOf({
        thread_id: message.threadId,
        conversation_id: message.conversationId,
      });
      const threadKey = thread
        ? segmentKey(
            message.connectionId,
            message.conversationId,
            threadRootId(thread),
          )
        : null;
      const rows =
        threadKey && !open.some((s) => s.segment_key === threadKey)
          ? [
              ...open,
              ...(await segments
                .where("s.segment_key", "=", threadKey)
                .execute()),
            ]
          : open;
      const replied = message.replyTo
        ? await trx
            .selectFrom("channel_segment_messages as m")
            .innerJoin("channel_segments as s", "s.id", "m.segment_id")
            .select("s.segment_key")
            .where("s.automation_id", "=", message.automationId)
            .where("m.connection_id", "=", message.connectionId)
            .where("m.conversation_id", "=", message.conversationId)
            .where("m.message_id", "=", message.replyTo)
            .executeTakeFirst()
        : undefined;

      const states: SegmentState[] = rows.map((s) => ({
        key: s.segment_key,
        scope_author_id: s.scope_author_id,
        native_thread: s.native_thread,
        last_message_at: new Date(s.last_message_at).toISOString(),
        // A run waiting on input asked a question: in conversation scope
        // anyone may answer it, in author scope its author.
        awaiting_answer_from:
          s.thread_status === "requires_action"
            ? (s.scope_author_id ?? "*")
            : null,
      }));
      const decision = segmentMessage(config, {
        message: {
          id: message.messageId,
          conversation_id: message.conversationId,
          author_id: message.authorId,
          ts: message.ts.toISOString(),
          thread_id: message.threadId,
          reply_to: message.replyTo,
        },
        conversation: {
          connection_id: message.connectionId,
          top_level_threads: message.topLevelThreads,
        },
        segments: states,
        replied_segment_key: replied?.segment_key ?? null,
      });

      // Only a thread the automation's runs may write: in its org, with its
      // agent, started by its creator. Anything else is null, and the turn
      // opens one.
      const adopt = (id: string | null | undefined) =>
        id
          ? sql<string | null>`(SELECT t.id FROM threads t
              JOIN automations a ON a.id = ${message.automationId}
              WHERE t.id = ${id}
                AND t.organization_id = a.organization_id
                AND t.organization_id = ${message.organizationId}
                AND t.virtual_mcp_id = a.virtual_mcp_id
                AND t.created_by = a.created_by)`
          : sql<null>`NULL::text`;

      if (
        limits &&
        decision.kind === "new" &&
        !rows.some((s) => s.segment_key === decision.key)
      ) {
        const opened = await trx
          .selectFrom("channel_segments")
          .select([
            sql<number>`count(*)::int`.as("org"),
            sql<number>`(count(*) FILTER (WHERE automation_id = ${message.automationId}))::int`.as(
              "automation",
            ),
          ])
          .where("organization_id", "=", message.organizationId)
          .where("opened_at", ">=", hourAgo)
          .executeTakeFirst();
        if (
          (opened?.automation ?? 0) >= this.caps.newSegmentsPerAutomationPerHour
        ) {
          return { placed: false, why: "automation_segments" } as const;
        }
        if ((opened?.org ?? 0) >= this.caps.newSegmentsPerOrgPerHour) {
          return { placed: false, why: "org_segments" } as const;
        }
      }

      // A source's clock ahead of ours never pushes the segment's activity
      // into the future (the dispatcher already drops one far ahead).
      const lastMessageAt = new Date(Math.min(message.ts.getTime(), now));
      const segment = await trx
        .insertInto("channel_segments")
        .values({
          id: generatePrefixedId("chs"),
          organization_id: message.organizationId,
          automation_id: message.automationId,
          trigger_id: message.triggerId,
          segment_key: decision.key,
          connection_id: message.connectionId,
          conversation_id: message.conversationId,
          anchor_message_id:
            thread && decision.key === threadKey
              ? threadRootId(thread)
              : message.messageId,
          scope_author_id:
            decision.kind === "new" ? decision.scope_author_id : null,
          native_thread: decision.key === threadKey,
          thread_id: sql<
            string | null
          >`coalesce(${adopt(message.agentThreadId)}, ${adopt(message.adoptThreadId)})`,
          last_message_at: lastMessageAt,
          delivered_through_id: null,
          closed_why: null,
        })
        .onConflict((oc) =>
          oc.columns(["automation_id", "segment_key"]).doUpdateSet({
            trigger_id: sql<string>`excluded.trigger_id`,
            last_message_at: sql<Date>`greatest(channel_segments.last_message_at, excluded.last_message_at)`,
            closed_at: null,
            closed_why: null,
            // The source agent's thread when it names one; else one left
            // without a thread (none to take then, or its thread deleted)
            // takes the trigger's when it can now.
            thread_id: sql<
              string | null
            >`coalesce(${adopt(message.agentThreadId)}, channel_segments.thread_id, excluded.thread_id)`,
          }),
        )
        .returning("id")
        .executeTakeFirstOrThrow();

      await trx
        .insertInto("channel_segment_messages")
        .values({
          segment_id: segment.id,
          connection_id: message.connectionId,
          conversation_id: message.conversationId,
          message_id: message.messageId,
          ts: message.ts,
          // The clock now, not the transaction's start: placements of one
          // conversation are serialized by the lock above, so arrival order
          // is commit order and a turn never skips past an uncommitted row.
          created_at: sql<Date>`clock_timestamp()`,
        })
        .onConflict((oc) => oc.doNothing())
        .execute();

      const { rows: pending } = await sql<{ message_id: string }>`
        SELECT m.message_id FROM channel_segment_messages m
        JOIN channel_segments s ON s.id = m.segment_id
        WHERE m.segment_id = ${segment.id} AND ${PENDING}
        ORDER BY m.created_at, m.message_id
        LIMIT 1
      `.execute(trx);
      return {
        placed: true as const,
        segmentId: segment.id,
        segmentKey: decision.key,
        decision,
        firstUndeliveredId: pending[0]?.message_id ?? message.messageId,
      };
    });
  }

  /** A segment as its turn reads it. */
  async turnSegment(segmentId: string): Promise<TurnSegment | null> {
    const row = await this.db
      .selectFrom("channel_segments")
      .select([
        "id",
        "organization_id",
        "automation_id",
        "trigger_id",
        "segment_key",
        "connection_id",
        "conversation_id",
        "thread_id",
      ])
      .where("id", "=", segmentId)
      .executeTakeFirst();
    if (!row) return null;
    return {
      id: row.id,
      organizationId: row.organization_id,
      automationId: row.automation_id,
      triggerId: row.trigger_id,
      segmentKey: row.segment_key,
      connectionId: row.connection_id,
      conversationId: row.conversation_id,
      threadId: row.thread_id,
    };
  }

  /** The segment's messages after what it delivered, in arrival order, as
   *  the conversation stores them now (no text for a deleted or withheld
   *  one). `from`: where they are stored, when not under the segment's own
   *  organization and connection. */
  async undelivered(
    segmentId: string,
    limit: number,
    from?: ReadSource,
    range?: TurnRange,
  ): Promise<UndeliveredMessage[]> {
    const which = range
      ? sql<boolean>`(m.created_at, m.message_id) <= (${range.through.at}::timestamptz, ${range.through.id})
          AND ${
            range.after
              ? sql<boolean>`(m.created_at, m.message_id) > (${range.after.at}::timestamptz, ${range.after.id})`
              : sql<boolean>`true`
          }`
      : PENDING;
    const { rows } = await sql<{
      message_id: string;
      ts: Date;
      arrived_at: string;
      author_id: string | null;
      author_name: string | null;
      text: string | null;
      derived_text: string | null;
      reply_to: string | null;
      thread_id: string | null;
      has_files: boolean;
    }>`
      SELECT m.message_id, m.ts, m.created_at::text AS arrived_at, c.author_id,
        coalesce(c.author_name, p.name) AS author_name,
        CASE WHEN c.deleted_at IS NULL
          AND NOT coalesce(c.raw @> '{"withheld": true}'::jsonb, false)
          THEN coalesce(c.text, c.derived_text) END AS text,
        CASE WHEN c.deleted_at IS NULL
          AND NOT coalesce(c.raw @> '{"withheld": true}'::jsonb, false)
          AND c.text IS NOT NULL THEN c.derived_text END AS derived_text,
        c.reply_to, c.thread_id,
        coalesce(c.deleted_at IS NULL
          AND NOT coalesce(c.raw @> '{"withheld": true}'::jsonb, false)
          AND c.attachments @> '[{}]'::jsonb, false) AS has_files
      FROM channel_segment_messages m
      JOIN channel_segments s ON s.id = m.segment_id
      LEFT JOIN channels.messages c
        ON c.organization_id = ${from ? from.organizationId : sql.ref("s.organization_id")}
        AND c.connection_id = ${from ? from.connectionId : sql.ref("m.connection_id")}
        AND c.conversation_id = m.conversation_id
        AND c.external_id = m.message_id
      LEFT JOIN channels.people p
        ON p.connection_id = c.connection_id
        AND p.external_id = c.author_id
      WHERE m.segment_id = ${segmentId} AND ${which}
      ORDER BY m.created_at, m.message_id
      LIMIT ${limit}
    `.execute(this.db);
    return rows.map((r) => ({
      id: r.message_id,
      ts: new Date(r.ts),
      cursor: { at: r.arrived_at, id: r.message_id },
      authorId: r.author_id,
      authorName: r.author_name,
      text: r.text,
      derivedText: r.derived_text,
      replyTo: r.reply_to,
      threadId: r.thread_id,
      hasFiles: r.has_files,
    }));
  }

  /** What these messages of a conversation say, or the latest ones said in a
   *  span of it, oldest first. None that is deleted, withheld or wordless. */
  async said(
    from: ReadSource,
    conversationId: string,
    which:
      | { ids: string[] }
      | { after: Date; until: Date; threadId: string | null; limit: number },
  ): Promise<SaidMessage[]> {
    const chosen =
      "ids" in which
        ? sql<boolean>`c.external_id = any(${which.ids}::text[])`
        : sql<boolean>`c.ts > ${which.after} AND c.ts <= ${which.until}
            AND c.thread_id IS NOT DISTINCT FROM ${which.threadId}::text`;
    const { rows } = await sql<{
      external_id: string;
      ts: Date;
      author_id: string | null;
      author_name: string | null;
      text: string | null;
      direct: boolean;
    }>`
      SELECT c.external_id, c.ts, c.author_id,
        coalesce(c.author_name, p.name) AS author_name,
        coalesce(c.text, c.derived_text) AS text,
        coalesce(v.kind = 'direct', false) AS direct
      FROM channels.messages c
      LEFT JOIN channels.people p
        ON p.connection_id = c.connection_id
        AND p.external_id = c.author_id
      LEFT JOIN channels.conversations v
        ON v.connection_id = c.connection_id
        AND v.external_id = c.conversation_id
      WHERE c.organization_id = ${from.organizationId}
        AND c.connection_id = ${from.connectionId}
        AND c.conversation_id = ${conversationId}
        AND ${chosen}
        AND c.deleted_at IS NULL
        AND NOT coalesce(c.raw @> '{"withheld": true}'::jsonb, false)
        AND coalesce(c.text, c.derived_text, '') <> ''
      ORDER BY c.ts DESC, c.external_id DESC
      LIMIT ${"ids" in which ? which.ids.length : which.limit}
    `.execute(this.db);
    return rows.reverse().map((r) => ({
      id: r.external_id,
      ts: new Date(r.ts),
      authorId: r.author_id,
      authorName: r.author_name,
      text: r.text,
      direct: r.direct,
    }));
  }

  /** Where the automation placed a message no turn has delivered yet, and
   *  that segment's first such message; null once delivered or never placed. */
  async placedPending(
    automationId: string,
    message: {
      connectionId: string;
      conversationId: string;
      messageId: string;
    },
  ): Promise<{ segmentId: string; firstUndeliveredId: string } | null> {
    const { rows } = await sql<{ segment_id: string; first_id: string }>`
      SELECT m.segment_id, (
        SELECT f.message_id FROM channel_segment_messages f
        WHERE f.segment_id = m.segment_id
          AND (s.delivered_through_ts IS NULL
            OR (f.created_at, f.message_id) > (s.delivered_through_ts, coalesce(s.delivered_through_id, '')))
        ORDER BY f.created_at, f.message_id
        LIMIT 1
      ) AS first_id
      FROM channel_segment_messages m
      JOIN channel_segments s ON s.id = m.segment_id
      WHERE s.automation_id = ${automationId}
        AND m.connection_id = ${message.connectionId}
        AND m.conversation_id = ${message.conversationId}
        AND m.message_id = ${message.messageId}
        AND ${PENDING}
      LIMIT 1
    `.execute(this.db);
    const row = rows[0];
    return row
      ? { segmentId: row.segment_id, firstUndeliveredId: row.first_id }
      : null;
  }

  /** The segment's next turn, not taken: how many messages it has (at most
   *  `limit`), and which of them arrived less than `ms` ago. */
  async nextTurn(
    segmentId: string,
    limit: number,
    ms: number,
  ): Promise<{ size: number; recent: string[] }> {
    const { rows } = await sql<{ message_id: string; recent: boolean }>`
      SELECT m.message_id,
        m.created_at > now() - ${ms} * interval '1 millisecond' AS recent
      FROM channel_segment_messages m
      JOIN channel_segments s ON s.id = m.segment_id
      WHERE m.segment_id = ${segmentId} AND ${PENDING}
      ORDER BY m.created_at, m.message_id
      LIMIT ${limit}
    `.execute(this.db);
    return {
      size: rows.length,
      recent: rows.flatMap((r) => (r.recent ? r.message_id : [])),
    };
  }

  /** Segments with a message since `since` and one not delivered yet, or
   *  a take older than `takenBefore` not finished (its turn stopped), with
   *  the first such message; the `limit` most recent. */
  async pendingSegments(
    since: Date,
    takenBefore: Date,
    limit: number,
  ): Promise<PendingSegment[]> {
    const { rows } = await sql<{
      organization_id: string;
      segment_id: string;
      message_id: string;
    }>`
      SELECT s.organization_id, s.id AS segment_id,
        coalesce(p.message_id, s.delivered_through_id) AS message_id
      FROM channel_segments s
      LEFT JOIN LATERAL (
        SELECT m.message_id FROM channel_segment_messages m
        WHERE m.segment_id = s.id AND ${PENDING}
        ORDER BY m.created_at, m.message_id
        LIMIT 1
      ) p ON true
      WHERE s.last_message_at >= ${since}
        AND (p.message_id IS NOT NULL OR s.taken_at < ${takenBefore})
      ORDER BY s.last_message_at DESC
      LIMIT ${limit}
    `.execute(this.db);
    return rows.map((r) => ({
      organizationId: r.organization_id,
      segmentId: r.segment_id,
      firstMessageId: r.message_id,
    }));
  }

  /**
   * Take the segment's next turn: up to `limit` messages not delivered yet,
   * marked delivered at once, so no other turn (nor a pump of the previous
   * version) delivers them too. The turn delivers them by the range
   * returned (`undelivered` with `range`) and then `finishTake`s. A take
   * not finished (its turn stopped: cancelled, handed off, crashed) is
   * taken again whole. Messages placed before `staleBefore` are no longer
   * news: passed over, delivered to no one. Null when the segment is gone.
   */
  async take(
    segmentId: string,
    limit: number,
    staleBefore: Date,
  ): Promise<TakenTurn | null> {
    return await this.db.transaction().execute(async (trx) => {
      const { rows: held } = await sql<{
        at: string | null;
        id: string | null;
        taken: boolean;
        retake: boolean;
        after_at: string | null;
        after_id: string | null;
      }>`
        SELECT delivered_through_ts::text AS at, delivered_through_id AS id,
          taken_at IS NOT NULL AS taken,
          taken_at IS NOT NULL AND delivered_through_ts >= ${staleBefore}
            AS retake,
          taken_after_ts::text AS after_at, taken_after_id AS after_id
        FROM channel_segments WHERE id = ${segmentId} FOR UPDATE
      `.execute(trx);
      const segment = held[0];
      if (!segment) return null;
      const cursor = (at: string | null, id: string | null) =>
        at === null ? null : { at, id: id ?? "" };
      let after = cursor(segment.at, segment.id);
      const pending = (n: number) => sql<{
        message_id: string;
        arrived_at: string;
      }>`
        SELECT m.message_id, m.created_at::text AS arrived_at
        FROM channel_segment_messages m
        JOIN channel_segments s ON s.id = m.segment_id
        WHERE m.segment_id = ${segmentId} AND ${PENDING}
        ORDER BY m.created_at, m.message_id
        LIMIT ${n}
      `;
      if (segment.retake && after) {
        const { rows: next } = await pending(1).execute(trx);
        await trx
          .updateTable("channel_segments")
          .set({ taken_at: sql<Date>`now()` })
          .where("id", "=", segmentId)
          .execute();
        return {
          after: cursor(segment.after_at, segment.after_id),
          through: after,
          more: next.length > 0,
        };
      }
      // Arrival order: what is stale comes first.
      const { rows: stale } = await sql<{ n: number; at: string; id: string }>`
        SELECT count(*)::int AS n, max(m.created_at)::text AS at,
          (array_agg(m.message_id ORDER BY m.created_at DESC, m.message_id DESC))[1] AS id
        FROM channel_segment_messages m
        JOIN channel_segments s ON s.id = m.segment_id
        WHERE m.segment_id = ${segmentId} AND ${PENDING}
          AND m.created_at < ${staleBefore}
      `.execute(trx);
      const old = stale[0];
      if (old && old.n > 0) {
        console.warn(
          `[automations] channel segment ${segmentId}: ${old.n} messages placed too long ago to answer; passed over`,
        );
        after = { at: old.at, id: old.id };
        await trx
          .updateTable("channel_segments")
          .set({
            delivered_through_ts: sql<Date>`${old.at}::timestamptz`,
            delivered_through_id: old.id,
          })
          .where("id", "=", segmentId)
          .execute();
      }
      const { rows } = await pending(limit + 1).execute(trx);
      const turn = rows.slice(0, limit);
      const last = turn.at(-1);
      if (!last) {
        // A take left too long ago to answer: passed over too.
        if (segment.taken) await this.clearTake(trx, segmentId);
        return { after, through: null, more: false };
      }
      const through = { at: last.arrived_at, id: last.message_id };
      await trx
        .updateTable("channel_segments")
        .set({
          delivered_through_ts: sql<Date>`${through.at}::timestamptz`,
          delivered_through_id: through.id,
          taken_at: sql<Date>`now()`,
          taken_after_ts: after ? sql<Date>`${after.at}::timestamptz` : null,
          taken_after_id: after?.id ?? null,
        })
        .where("id", "=", segmentId)
        .execute();
      return { after, through, more: rows.length > limit };
    });
  }

  /** The turn that took through `through` delivered it, or dropped it. */
  async finishTake(segmentId: string, through: SegmentCursor): Promise<void> {
    await this.clearTake(this.db, segmentId, through.id);
  }

  private async clearTake(
    db: Kysely<Database>,
    segmentId: string,
    throughId?: string,
  ): Promise<void> {
    let update = db
      .updateTable("channel_segments")
      .set({ taken_at: null, taken_after_ts: null, taken_after_id: null })
      .where("id", "=", segmentId);
    if (throughId)
      update = update.where("delivered_through_id", "=", throughId);
    await update.execute();
  }

  /** Every active `channel_trigger` on one of `eventTypes`, across orgs;
   *  the caller reads which run as a conversation and how. */
  async conversationEventTriggers(
    eventTypes: ReadonlySet<string>,
  ): Promise<StoredChannelTrigger[]> {
    if (eventTypes.size === 0) return [];
    return (
      this.db
        .selectFrom("automation_triggers as t")
        .innerJoin("automations as a", "a.id", "t.automation_id")
        .select(["t.type", "t.connection_id", "t.event_type", "t.params"])
        .where("t.type", "=", CHANNEL_TRIGGER)
        .where("t.event_type", "in", [...eventTypes])
        .where("a.active", "=", true)
        // People's, and the one built-in that takes channel messages.
        .where((eb) =>
          eb.or([
            eb("a.system_key", "is", null),
            eb("a.system_key", "=", DEX_SYSTEM_KEY),
          ]),
        )
        .execute()
    );
  }

  /** Give the segment its thread unless it has one; returns the thread it
   *  has. */
  async bindThread(segmentId: string, threadId: string): Promise<string> {
    const bound = await this.db
      .updateTable("channel_segments")
      .set({ thread_id: threadId })
      .where("id", "=", segmentId)
      .where("thread_id", "is", null)
      .returning("thread_id")
      .executeTakeFirst();
    if (bound?.thread_id) return bound.thread_id;
    const row = await this.db
      .selectFrom("channel_segments")
      .select("thread_id")
      .where("id", "=", segmentId)
      .executeTakeFirst();
    return row?.thread_id ?? threadId;
  }

  /** Dex's DM automation took this hand-over (its claim key). Kept apart
   *  from the trigger, whose claims go with it, so a retry still finds it
   *  once the trigger or automation is deleted. The first take stands: one
   *  by another trigger (a second Dex automation on the chat) throws, so
   *  this take's transaction is undone. */
  async markHandedOver(eventKey: string, take: HandedOver): Promise<void> {
    const first = await this.db
      .insertInto("channel_handovers")
      .values({
        event_key: eventKey,
        organization_id: take.pump.organizationId,
        trigger_id: take.triggerId,
        pump: JSON.stringify(take.pump),
      })
      .onConflict((oc) =>
        oc.column("event_key").doUpdateSet({
          trigger_id: (eb) => eb.ref("channel_handovers.trigger_id"),
        }),
      )
      .returning("trigger_id")
      .executeTakeFirstOrThrow();
    if (first.trigger_id !== take.triggerId) {
      throw new Error(
        `hand-over ${eventKey} already taken by trigger ${first.trigger_id}`,
      );
    }
  }

  /** Of these claim keys, the hand-overs taken (`markHandedOver`). Prunes
   *  old ones first, outside any hand-over's transaction. */
  async handedOver(eventKeys: string[]): Promise<Map<string, HandedOver>> {
    const found = new Map<string, HandedOver>();
    if (eventKeys.length === 0) return found;
    await this.db
      .deleteFrom("channel_handovers")
      .where("created_at", "<", new Date(Date.now() - HANDOVER_RETENTION_MS))
      .execute();
    const rows = await this.db
      .selectFrom("channel_handovers")
      .select(["event_key", "trigger_id", "pump"])
      .where("event_key", "in", eventKeys)
      .execute();
    for (const r of rows) {
      found.set(r.event_key, {
        triggerId: r.trigger_id,
        pump: r.pump as HandedOver["pump"],
      });
    }
    return found;
  }

  /** Move what the segment delivered forward to `through`; never back. */
  async markDelivered(
    segmentId: string,
    through: SegmentCursor,
  ): Promise<void> {
    await this.db
      .updateTable("channel_segments")
      .set({
        delivered_through_ts: sql<Date>`${through.at}::timestamptz`,
        delivered_through_id: through.id,
      })
      .where("id", "=", segmentId)
      .where(
        sql<boolean>`(delivered_through_ts IS NULL
          OR (delivered_through_ts, coalesce(delivered_through_id, '')) < (${through.at}::timestamptz, ${through.id}))`,
      )
      .execute();
  }

  /**
   * Claim one turn of a segment against the hourly caps of the segment, its
   * automation and its organization. Claims of one organization run one at a
   * time, so two pumps never both take the last turn. A turn already claimed
   * (a retried delivery) stays claimed.
   */
  async claimTurn(
    claim: TurnClaim,
    now: Date = new Date(),
  ): Promise<{ claimed: true } | { claimed: false; why: TurnRefusal }> {
    return await this.db.transaction().execute(async (trx) => {
      await sql`SELECT pg_advisory_xact_lock(hashtext(${`chseg-turns:${claim.organizationId}`}))`.execute(
        trx,
      );
      await sql`
        DELETE FROM channel_segment_turns WHERE id IN (
          SELECT id FROM channel_segment_turns
          WHERE organization_id = ${claim.organizationId}
            AND created_at < ${new Date(now.getTime() - TURN_RETENTION_MS)}
          LIMIT ${PRUNE_BATCH})
      `.execute(trx);
      const claimed = await trx
        .selectFrom("channel_segment_turns")
        .select("id")
        .where("id", "=", claim.turnId)
        .executeTakeFirst();
      if (claimed) return { claimed: true } as const;
      const since = new Date(now.getTime() - HOUR_MS);
      const counts = await this.turnCounts(trx, {
        automationId: claim.automationId,
        organizationId: claim.organizationId,
        since,
        segmentId: claim.segmentId,
      });
      if (counts.segment >= this.caps.turnsPerSegmentPerHour) {
        return { claimed: false, why: "segment_turns" } as const;
      }
      if (counts.automation >= this.caps.turnsPerAutomationPerHour) {
        return { claimed: false, why: "automation_turns" } as const;
      }
      if (counts.org >= this.caps.turnsPerOrgPerHour) {
        return { claimed: false, why: "org_turns" } as const;
      }
      await trx
        .insertInto("channel_segment_turns")
        .values({
          id: claim.turnId,
          segment_id: claim.segmentId,
          automation_id: claim.automationId,
          organization_id: claim.organizationId,
          created_at: now,
        })
        .onConflict((oc) => oc.column("id").doNothing())
        .execute();
      return { claimed: true } as const;
    });
  }

  /** Turns of the organization since `since`: its own, the automation's and
   *  (with `segmentId`) the segment's. */
  private async turnCounts(
    db: Kysely<Database>,
    q: {
      organizationId: string;
      automationId: string;
      since: Date;
      segmentId?: string;
    },
  ): Promise<{ org: number; automation: number; segment: number }> {
    const row = await db
      .selectFrom("channel_segment_turns")
      .select([
        sql<number>`count(*)::int`.as("org"),
        sql<number>`(count(*) FILTER (WHERE automation_id = ${q.automationId}))::int`.as(
          "automation",
        ),
        sql<number>`(count(*) FILTER (WHERE segment_id = ${q.segmentId ?? null}))::int`.as(
          "segment",
        ),
      ])
      .where("organization_id", "=", q.organizationId)
      .where("created_at", ">=", q.since)
      .executeTakeFirst();
    return {
      org: row?.org ?? 0,
      automation: row?.automation ?? 0,
      segment: row?.segment ?? 0,
    };
  }

  /**
   * Prune-on-write for one automation's conversation: segments with no
   * message for `SEGMENT_RETENTION_MS` go (their messages and turns with
   * them; their Studio thread stays), and so do older messages of the ones
   * still going. A batch at a time.
   */
  private async pruneConversation(
    db: Kysely<Database>,
    message: Pick<
      SegmentedMessage,
      "automationId" | "connectionId" | "conversationId"
    >,
    now: Date,
  ): Promise<void> {
    const before = new Date(now.getTime() - SEGMENT_RETENTION_MS);
    await sql`
      DELETE FROM channel_segments WHERE id IN (
        SELECT id FROM channel_segments
        WHERE automation_id = ${message.automationId}
          AND connection_id = ${message.connectionId}
          AND conversation_id = ${message.conversationId}
          AND last_message_at < ${before}
        LIMIT ${PRUNE_BATCH})
    `.execute(db);
    await sql`
      DELETE FROM channel_segment_messages
      WHERE (connection_id, conversation_id, message_id, segment_id) IN (
        SELECT m.connection_id, m.conversation_id, m.message_id, m.segment_id
        FROM channel_segment_messages m
        JOIN channel_segments s ON s.id = m.segment_id
        WHERE s.automation_id = ${message.automationId}
          AND s.connection_id = ${message.connectionId}
          AND s.conversation_id = ${message.conversationId}
          AND m.created_at < ${before}
        LIMIT ${PRUNE_BATCH})
    `.execute(db);
  }
}
