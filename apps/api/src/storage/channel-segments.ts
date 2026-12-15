/**
 * Segments of channel conversations for `channel_message` automations
 * (migration 305): which segment a matched message joins, the Studio thread
 * each segment's turns go to, and what the segment's pump has delivered.
 */

import {
  type SegmentationConfig,
  type SegmentDecision,
  type SegmentState,
  segmentKey,
  segmentMessage,
} from "@decocms/shared/channels/segment";
import { threadOf, threadRootId } from "@decocms/shared/channels/threads";
import { generatePrefixedId } from "@decocms/shared/utils/generate-id";
import { type Kysely, sql } from "kysely";
import type { Database } from "./types";

/** Open segments segmentation reads per conversation, newest first. */
const OPEN_SEGMENTS = 50;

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
  /** The segment's first message its pump has not delivered yet. */
  firstUndeliveredId: string;
}

/** A position in a segment: a message's timestamp and id. */
export interface SegmentCursor {
  ts: Date;
  id: string;
}

export interface PumpSegment {
  id: string;
  organizationId: string;
  automationId: string;
  triggerId: string | null;
  segmentKey: string;
  connectionId: string;
  conversationId: string;
  threadId: string | null;
  /** The status of the segment's thread, null without one. */
  threadStatus: string | null;
  /** The trigger's stored config. */
  triggerParams: string | null;
  /** When the first and the last undelivered messages arrived. */
  firstPendingAt: Date | null;
  lastPendingAt: Date | null;
}

export interface UndeliveredMessage {
  id: string;
  ts: Date;
  authorId: string | null;
  authorName: string | null;
  text: string | null;
  /** What the source read from it beyond `text` (a transcript, the text a
   *  file holds, what it answers); none when that is all `text` shows. */
  derivedText?: string | null;
  replyTo: string | null;
  threadId: string | null;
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

/** A hand-over Dex's DM automation took: its trigger, and the pump started
 *  for it (a `PumpInput`). */
export interface HandedOver {
  triggerId: string;
  pump: {
    organizationId: string;
    segmentId: string;
    firstMessageId: string;
    dm?: { connectionId: string; conversationId: string; userId: string };
  };
}

/** How long a hand-over's take is kept: far past the source's retries. */
const HANDOVER_RETENTION_MS = 30 * 24 * 60 * 60 * 1000;

/** Undelivered: after the segment's `delivered_through`, by (ts, id). */
const PENDING = sql<boolean>`(s.delivered_through_ts IS NULL
  OR (m.ts, m.message_id) > (s.delivered_through_ts, coalesce(s.delivered_through_id, '')))`;

export class ChannelSegmentsStorage {
  constructor(private readonly db: Kysely<Database>) {}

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

  /** Messages the automation took from the conversation since `since`. */
  async recentCount(
    automationId: string,
    connectionId: string,
    conversationId: string,
    since: Date,
  ): Promise<number> {
    const row = await this.db
      .selectFrom("channel_segment_messages as m")
      .innerJoin("channel_segments as s", "s.id", "m.segment_id")
      .select(sql<number>`count(*)::int`.as("n"))
      .where("s.automation_id", "=", automationId)
      .where("m.connection_id", "=", connectionId)
      .where("m.conversation_id", "=", conversationId)
      .where("m.created_at", ">=", since)
      .executeTakeFirst();
    return row?.n ?? 0;
  }

  /**
   * Put a message in its segment: decide with `segmentMessage`, create or
   * extend the segment, record the message in it. One placement at a time per
   * automation and conversation, since each reads the segments the last one
   * wrote.
   */
  async place(
    config: SegmentationConfig,
    message: SegmentedMessage,
  ): Promise<SegmentPlacement> {
    // Inside the caller's transaction when it runs in one.
    const within = <T>(fn: (trx: Kysely<Database>) => Promise<T>) =>
      this.db.isTransaction ? fn(this.db) : this.db.transaction().execute(fn);
    return await within(async (trx) => {
      await sql`SELECT pg_advisory_xact_lock(hashtext(${`chseg:${message.automationId}:${message.connectionId}:${message.conversationId}`}))`.execute(
        trx,
      );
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
      // agent, started by its creator. Anything else is null, and the pump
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
          last_message_at: message.ts,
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
        })
        .onConflict((oc) => oc.doNothing())
        .execute();

      const { rows: pending } = await sql<{ message_id: string }>`
        SELECT m.message_id FROM channel_segment_messages m
        JOIN channel_segments s ON s.id = m.segment_id
        WHERE m.segment_id = ${segment.id} AND ${PENDING}
        ORDER BY m.ts, m.message_id
        LIMIT 1
      `.execute(trx);
      return {
        segmentId: segment.id,
        segmentKey: decision.key,
        decision,
        firstUndeliveredId: pending[0]?.message_id ?? message.messageId,
      };
    });
  }

  /** A segment as its pump reads it, with what it has to deliver. */
  async pumpSegment(segmentId: string): Promise<PumpSegment | null> {
    const { rows } = await sql<{
      id: string;
      organization_id: string;
      automation_id: string;
      trigger_id: string | null;
      segment_key: string;
      connection_id: string;
      conversation_id: string;
      thread_id: string | null;
      thread_status: string | null;
      trigger_params: string | null;
      first_pending_at: Date | null;
      last_pending_at: Date | null;
    }>`
      SELECT s.id, s.organization_id, s.automation_id, s.trigger_id,
        s.segment_key, s.connection_id, s.conversation_id, s.thread_id,
        t.status AS thread_status, g.params AS trigger_params,
        p.first_pending_at, p.last_pending_at
      FROM channel_segments s
      LEFT JOIN threads t ON t.id = s.thread_id
      LEFT JOIN automation_triggers g ON g.id = s.trigger_id
      CROSS JOIN LATERAL (
        SELECT min(m.created_at) AS first_pending_at,
          max(m.created_at) AS last_pending_at
        FROM channel_segment_messages m
        WHERE m.segment_id = s.id AND ${PENDING}
      ) p
      WHERE s.id = ${segmentId}
    `.execute(this.db);
    const row = rows[0];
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
      threadStatus: row.thread_status,
      triggerParams: row.trigger_params,
      firstPendingAt: row.first_pending_at
        ? new Date(row.first_pending_at)
        : null,
      lastPendingAt: row.last_pending_at ? new Date(row.last_pending_at) : null,
    };
  }

  /** The segment's messages after what it delivered, oldest first, as the
   *  conversation stores them now (no text for a deleted or withheld one).
   *  `from`: where they are stored, when not under the segment's own
   *  organization and connection. */
  async undelivered(
    segmentId: string,
    limit: number,
    from?: ReadSource,
  ): Promise<UndeliveredMessage[]> {
    const { rows } = await sql<{
      message_id: string;
      ts: Date;
      author_id: string | null;
      author_name: string | null;
      text: string | null;
      derived_text: string | null;
      reply_to: string | null;
      thread_id: string | null;
    }>`
      SELECT m.message_id, m.ts, c.author_id,
        coalesce(c.author_name, p.name) AS author_name,
        CASE WHEN c.deleted_at IS NULL
          AND NOT coalesce(c.raw @> '{"withheld": true}'::jsonb, false)
          THEN coalesce(c.text, c.derived_text) END AS text,
        CASE WHEN c.deleted_at IS NULL
          AND NOT coalesce(c.raw @> '{"withheld": true}'::jsonb, false)
          AND c.text IS NOT NULL THEN c.derived_text END AS derived_text,
        c.reply_to, c.thread_id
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
      WHERE m.segment_id = ${segmentId} AND ${PENDING}
      ORDER BY m.ts, m.message_id
      LIMIT ${limit}
    `.execute(this.db);
    return rows.map((r) => ({
      id: r.message_id,
      ts: new Date(r.ts),
      authorId: r.author_id,
      authorName: r.author_name,
      text: r.text,
      derivedText: r.derived_text,
      replyTo: r.reply_to,
      threadId: r.thread_id,
    }));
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
        delivered_through_ts: through.ts,
        delivered_through_id: through.id,
      })
      .where("id", "=", segmentId)
      .where(
        sql<boolean>`(delivered_through_ts IS NULL
          OR (delivered_through_ts, coalesce(delivered_through_id, '')) < (${through.ts}::timestamptz, ${through.id}))`,
      )
      .execute();
  }
}
