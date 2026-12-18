/**
 * Segments of channel conversations for `channel_message` automations
 * (migrations 305 and 313): which segment a matched message joins, the
 * Studio thread each segment's turns go to, and what the segment's pump has
 * delivered.
 *
 * The pump delivers a segment's messages in the order they arrived here, not
 * by the timestamp their source gave them: a late copy with an older
 * timestamp than what was delivered still goes out, and a timestamp in the
 * future can't hold the segment's delivery back.
 *
 * Hourly caps bound what one automation and one organization can start (new
 * segments, turns), so a flood in one organization can't open pumps without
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
import { threadOf, threadRootId } from "@decocms/shared/channels/threads";
import { generatePrefixedId } from "@decocms/shared/utils/generate-id";
import { type Kysely, sql } from "kysely";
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
  /** The segment's first message its pump has not delivered yet. */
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
          // is commit order and the pump never skips past an uncommitted row.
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

  /** The segment's messages after what it delivered, in arrival order, as
   *  the conversation stores them now (no text for a deleted or withheld
   *  one). `from`: where they are stored, when not under the segment's own
   *  organization and connection. */
  async undelivered(
    segmentId: string,
    limit: number,
    from?: ReadSource,
  ): Promise<UndeliveredMessage[]> {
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
    }>`
      SELECT m.message_id, m.ts, m.created_at::text AS arrived_at, c.author_id,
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
