import { sleep } from "@decocms/shared/std";
import { type Kysely, sql } from "kysely";
import {
  foldParts,
  type FoldedMessage,
  type ThreadMessagePart,
} from "./fold-parts";
import type { Database, ThreadMessage } from "./types";

/** A message that carried instruction files: their version, and whether a
 *  run that answered it ended well. */
export interface InstructionCarrier {
  messageId: string;
  hash: string;
  read: boolean;
}

// Last-resort circuit breaker only — legitimate tool output (a large file
// read, a big stdout capture) is stored in full. A single part this size
// is almost certainly a runaway/erroneous payload, not real content worth
// keeping.
const MAX_PART_PAYLOAD_BYTES = 50_000_000;

// Bounds the size-estimate traversal itself: a deeply-nested-but-small
// object shouldn't be able to turn the probe into its own stall.
const MAX_ESTIMATE_NODES = 100_000;

// A synchronous loop over many/large parts' JSON.stringify calls can block
// the event loop long enough to starve health probes and stall the whole
// worker — this has happened in production. Yield back to the event loop
// every few parts instead of doing the whole batch in one synchronous pass.
const SERIALIZE_YIELD_EVERY = 25;

/**
 * Upper-bound the payload's serialized size WITHOUT calling JSON.stringify.
 * A string's `.length` is O(1) (no copy) — it's the escaping/copying that
 * JSON.stringify does which is expensive, not knowing the size. Bails out
 * (returns Infinity) the moment the running total clears `budget`, so an
 * oversized payload never pays for its own full serialization just to be
 * measured and discarded.
 */
function estimatePayloadBytes(value: unknown, budget: number): number {
  let total = 0;
  let nodes = 0;
  const stack: unknown[] = [value];
  while (stack.length > 0) {
    if (total > budget || ++nodes > MAX_ESTIMATE_NODES) return Infinity;
    const v = stack.pop();
    if (typeof v === "string") {
      total += v.length; // UTF-16 units — a fine over-estimate of UTF-8 bytes
    } else if (Array.isArray(v)) {
      for (const item of v) stack.push(item);
    } else if (v !== null && typeof v === "object") {
      for (const item of Object.values(v)) stack.push(item);
    }
  }
  return total;
}

// Postgres `jsonb`/`text` cannot store U+0000, and rejects unpaired UTF-16
// surrogates, with SQLSTATE 22P05 ("unsupported Unicode escape sequence").
// A part whose payload carries either — e.g. a tool result that inlined raw
// binary such as a PNG (full of NUL bytes) — fails the INSERT and, because the
// projection step is the sole writer of terminal thread status, strands the
// whole run `in_progress` forever. Content arriving from a harness is
// untrusted, so sanitize it here at the storage boundary rather than trusting
// every producer. Clean strings are returned unchanged, so ids derived from the
// serialized payload stay stable.
//
// The same pass redacts credentials (below) — this table is the one place every
// harness's output funnels through on its way to durable storage, so it is the
// only guard that cannot be bypassed by a new producer.
// Matching the NUL control character is the entire purpose here: Postgres
// rejects it in a text column, so it is stripped before the insert.
// oxlint-disable-next-line eslint/no-control-regex
const NUL = /\u0000/g;
const LONE_SURROGATE =
  /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/g;

// A URL's userinfo. The sandbox's `origin` remote is
// `https://x-access-token:ghs_…@github.com/owner/repo`, and the Super Agent
// prompt points the agent AT that token as its REST fallback — so a run that
// does no more than `git remote -v` lands a live GitHub App token in this
// table, in plaintext, readable by anyone who can read the thread. A push is
// irreversible and a leak is not undone by deleting the row, so this strips at
// the write: one guard covers every producer, present and future.
//
// `[^\s/@]` cannot cross a path separator, so a credential-less URL that
// merely contains an `@` (`https://github.com/a@b`) is left alone.
//
// BOTH quantifiers are bounded, and that is load-bearing, not tidiness: an
// unbounded `[a-z0-9+.-]*` or `[^\s/@]+` scans to the end of the string and
// backtracks at EVERY start offset, which is quadratic. Payloads here reach
// tens of MB (see the large-payload tests), so the unbounded form hangs the
// projector — the sole writer of terminal thread status — and strands the run.
// No real scheme exceeds 30 chars and no real credential 512.
const URL_USERINFO = /([a-z][a-z0-9+.-]{0,30}:\/\/)[^\s/@]{1,512}@/gi;
// The same secrets reach a log with no URL around them — an env dump, an
// `Authorization:` header, a `.netrc`. GitHub's prefixes are unambiguous, and
// the 20-char floor keeps an ordinary identifier like `ghs_count` readable.
// Deliberately only GitHub's formats: a general secret scanner at this boundary
// would redact chat content the user needs to read.
const GITHUB_TOKEN = /\b(gh[pousr]_|github_pat_)[A-Za-z0-9_]{20,}/g;

// A base64 data URL inline in tool output or agent text. Same reasoning as the
// image blocks below, minus the structure: it is bulk binary that nobody reads
// out of this table. Bounded prefix, and the payload class excludes whitespace
// so it cannot run past the URL into surrounding prose.
const BASE64_DATA_URL =
  /data:[a-z0-9.+-]{0,60}\/[a-z0-9.+-]{0,60};base64,[A-Za-z0-9+/=]{100,}/gi;

function sanitizeForPg(value: string): string {
  return value
    .replace(NUL, "")
    .replace(LONE_SURROGATE, "\uFFFD")
    .replace(URL_USERINFO, "$1***@")
    .replace(GITHUB_TOKEN, "$1***")
    .replace(BASE64_DATA_URL, "[base64 data omitted]");
}

// A screenshot the agent read is megabytes of base64 that dominates this table
// (54 MB across ~700 rows in production) and rides into every later prompt
// folded from these parts. It becomes a text block, not an image block with
// gutted `data`, so the folded message stays a valid content block.
//
// Only blocks carrying the bytes: an image block pointing at object storage
// (`studio-storage:`, a signed URL) is a cheap reference the UI still needs.
function isInlineBase64Image(value: unknown): boolean {
  if (typeof value !== "object" || value === null) return false;
  const block = value as { type?: unknown; data?: unknown; source?: unknown };
  if (block.type !== "image") return false;
  if (typeof block.data === "string") return true;
  const source = block.source;
  return (
    typeof source === "object" &&
    source !== null &&
    typeof (source as { data?: unknown }).data === "string"
  );
}

export function serializePayload(payload: unknown): string {
  if (
    estimatePayloadBytes(payload, MAX_PART_PAYLOAD_BYTES) >
    MAX_PART_PAYLOAD_BYTES
  ) {
    return JSON.stringify({
      truncated: true,
      reason: "payload exceeds max stored size",
    });
  }
  // A JSON replacer visits every string in the payload tree; clean strings pass
  // through untouched (byte-identical output, so ids derived from the payload
  // stay stable).
  return JSON.stringify(payload, (_key, value) => {
    if (typeof value === "string") return sanitizeForPg(value);
    if (isInlineBase64Image(value))
      return { type: "text", text: "[image omitted]" };
    return value;
  });
}

export class SqlThreadMessagePartStorage {
  constructor(private db: Kysely<Database>) {}

  private async serializeParts(parts: ThreadMessagePart[]): Promise<{
    rows: Array<{
      id: string;
      seq: number;
      org_id: string;
      thread_id: string;
      run_id: string;
      message_id: string;
      role: ThreadMessagePart["role"];
      kind: ThreadMessagePart["kind"];
      payload: string;
      payload_ref: string | null;
      metadata: string | null;
      created_at: string;
    }>;
    partsById: Map<string, ThreadMessagePart>;
  }> {
    const seen = new Set<string>();
    const rows: Array<{
      id: string;
      seq: number;
      org_id: string;
      thread_id: string;
      run_id: string;
      message_id: string;
      role: ThreadMessagePart["role"];
      kind: ThreadMessagePart["kind"];
      payload: string;
      payload_ref: string | null;
      metadata: string | null;
      created_at: string;
    }> = [];
    const partsById = new Map<string, ThreadMessagePart>();
    for (let i = 0; i < parts.length; i++) {
      const p = parts[i]!;
      if (seen.has(p.id)) continue; // can't affect same row twice in one INSERT
      seen.add(p.id);
      partsById.set(p.id, p);
      rows.push({
        id: p.id,
        seq: p.seq,
        org_id: p.org_id,
        thread_id: p.thread_id,
        run_id: p.run_id,
        message_id: p.message_id,
        role: p.role,
        kind: p.kind,
        payload: serializePayload(p.payload),
        payload_ref: p.payload_ref ?? null,
        metadata: p.metadata != null ? serializePayload(p.metadata) : null,
        created_at: p.created_at,
      });
      if ((i + 1) % SERIALIZE_YIELD_EVERY === 0) await sleep(0);
    }
    return { rows, partsById };
  }

  /** Idempotent append; rows are immutable (ON CONFLICT (id) DO NOTHING). */
  async appendParts(parts: ThreadMessagePart[]): Promise<ThreadMessagePart[]> {
    if (parts.length === 0) return [];
    const { rows, partsById } = await this.serializeParts(parts);
    const inserted = await this.db
      .insertInto("thread_message_parts")
      .values(rows)
      .onConflict((oc) => oc.column("id").doNothing())
      .returning("id")
      .execute();
    return inserted
      .map((row) => partsById.get(row.id))
      .filter((part): part is ThreadMessagePart => part !== undefined);
  }

  /**
   * Replace one folded message snapshot. Used only by the `/messages` request
   * boundary, where an assistant approval/tool continuation re-posts the same
   * message id with newer request-state parts. Projection writes remain
   * append-only via `appendParts`.
   */
  async replaceMessageParts(
    threadId: string,
    messageId: string,
    parts: ThreadMessagePart[],
  ): Promise<ThreadMessagePart[]> {
    const { rows } = await this.serializeParts(parts);
    await this.db.transaction().execute(async (trx) => {
      const existing = await trx
        .selectFrom("thread_message_parts")
        .select((eb) => eb.fn.min("created_at").as("created_at"))
        .where("thread_id", "=", threadId)
        .where("message_id", "=", messageId)
        .executeTakeFirst();
      const existingBase =
        existing?.created_at != null
          ? new Date(existing.created_at as unknown as string).getTime()
          : null;
      const rowsToInsert =
        existingBase != null && Number.isFinite(existingBase)
          ? rows.map((row) => ({
              ...row,
              created_at: new Date(existingBase + row.seq).toISOString(),
            }))
          : rows;
      await trx
        .deleteFrom("thread_message_parts")
        .where("thread_id", "=", threadId)
        .where("message_id", "=", messageId)
        .execute();
      if (rowsToInsert.length > 0) {
        await trx
          .insertInto("thread_message_parts")
          .values(rowsToInsert)
          // Concurrency / DBOS-retry safety: this DELETE-then-INSERT is not
          // atomic against a concurrent writer (the projector's `appendParts`,
          // or a redelivered `consumeRunProjection` step) that commits a
          // colliding `id` between our DELETE and INSERT. A bare INSERT then
          // fails the whole batch on `thread_message_parts_pkey`, the
          // projection step throws, and the assistant message is left empty
          // ("No response was generated"). This method owns the authoritative
          // snapshot, so overwrite the row on conflict rather than aborting.
          .onConflict((oc) =>
            oc.column("id").doUpdateSet((eb) => ({
              seq: eb.ref("excluded.seq"),
              role: eb.ref("excluded.role"),
              kind: eb.ref("excluded.kind"),
              payload: eb.ref("excluded.payload"),
              payload_ref: eb.ref("excluded.payload_ref"),
              metadata: eb.ref("excluded.metadata"),
              created_at: eb.ref("excluded.created_at"),
            })),
          )
          .execute();
      }
    });
    return parts;
  }

  /**
   * Resolve a tool call the user answered: its part becomes
   * `output-available` with `output`. Returns the updated tool part payload,
   * or null when the thread has no assistant tool part with that id.
   */
  async answerToolCall(
    threadId: string,
    toolCallId: string,
    output: unknown,
  ): Promise<Record<string, unknown> | null> {
    const patch = serializePayload({ state: "output-available", output });
    const rows = await this.db
      .updateTable("thread_message_parts")
      .set({
        kind: "tool_result",
        payload: sql`payload || ${patch}::jsonb`,
      })
      .where("thread_id", "=", threadId)
      .where("role", "=", "assistant")
      .where(sql<string>`payload->>'toolCallId'`, "=", toolCallId)
      .returning("payload")
      .execute();
    const payload = rows[0]?.payload;
    return typeof payload === "object" && payload !== null
      ? (payload as Record<string, unknown>)
      : null;
  }

  /**
   * Hard-delete every part row (including the finish anchor) of one message.
   * Used when a QUEUED user turn is removed from the thread's gate queue —
   * the request message was persisted at POST time, so cancelling the gate
   * workflow alone would leave an orphaned bubble that reappears on reload.
   * Caller must have verified thread ownership (tenant scope).
   */
  async deleteMessageParts(threadId: string, messageId: string): Promise<void> {
    await this.db
      .deleteFrom("thread_message_parts")
      .where("thread_id", "=", threadId)
      .where("message_id", "=", messageId)
      .execute();
  }

  /**
   * The thread's messages that carried instruction files, newest first
   * (`turn-instructions.ts`). `window`: only those among the thread's newest
   * `window` messages, counted as `loadWindow` does for a prompt; without it,
   * the newest ten.
   */
  async instructionCarriers(
    threadId: string,
    window?: number,
  ): Promise<InstructionCarrier[]> {
    const messages = this.db
      .selectFrom("thread_message_parts")
      .select([
        "message_id",
        sql<string | null>`metadata->>'instructionsHash'`.as("hash"),
        sql<boolean>`coalesce(metadata->>'instructionsRead' = 'true', false)`.as(
          "read",
        ),
      ])
      .where("thread_id", "=", threadId)
      .where("kind", "=", "finish")
      .where(sql<boolean>`metadata->>'subtaskJobId' IS NULL`)
      .orderBy("created_at", "desc")
      .orderBy("id", "desc");
    const rows = await (window === undefined
      ? messages
          .where(sql<boolean>`metadata->>'instructionsHash' IS NOT NULL`)
          .limit(10)
      : messages.limit(window)
    ).execute();
    return rows.flatMap((row) =>
      row.hash
        ? [{ messageId: row.message_id, hash: row.hash, read: row.read }]
        : [],
    );
  }

  /** The run answering the message ended well: its model has the instruction
   *  files the message carried. Nothing for a message that carried none. */
  async markInstructionsRead(
    threadId: string,
    messageId: string,
  ): Promise<void> {
    await this.db
      .updateTable("thread_message_parts")
      .set({
        metadata: sql`metadata || '{"instructionsRead": true}'::jsonb`,
      })
      .where("thread_id", "=", threadId)
      .where("message_id", "=", messageId)
      .where("kind", "=", "finish")
      .where(sql<boolean>`metadata->>'instructionsHash' IS NOT NULL`)
      .execute();
  }

  /**
   * Highest `created_at` (epoch ms) already persisted for a run, or null when
   * the run has no parts yet. The projector uses this as its PartEmitter base
   * so a freshly-projected message sorts AFTER everything already in the thread
   * (its own user message + prior turns) even when the durable projection runs
   * far behind wall-clock — `created_at` is `base + seq`, and ordering across
   * messages keys on the first part's `created_at`.
   */
  async maxCreatedAtMsForRun(runId: string): Promise<number | null> {
    const row = await this.db
      .selectFrom("thread_message_parts")
      .select((eb) => eb.fn.max("created_at").as("max"))
      .where("run_id", "=", runId)
      .executeTakeFirst();
    if (!row?.max) return null;
    const ms = new Date(row.max as unknown as string).getTime();
    return Number.isFinite(ms) ? ms : null;
  }

  /**
   * Highest `created_at` (epoch ms) persisted for ONE message of a run, or null
   * when that message has no parts yet. The projector uses the request message's
   * own max as the assistant base so a reply sorts immediately after ITS user
   * message — excluding later-queued turns that share `run_id` (== threadId) but
   * were POSTed after this turn. See run-persistence.ts.
   */
  async maxCreatedAtMsForMessage(
    runId: string,
    messageId: string,
  ): Promise<number | null> {
    const row = await this.db
      .selectFrom("thread_message_parts")
      .select((eb) => eb.fn.max("created_at").as("max"))
      .where("run_id", "=", runId)
      .where("message_id", "=", messageId)
      .executeTakeFirst();
    if (!row?.max) return null;
    const ms = new Date(row.max as unknown as string).getTime();
    return Number.isFinite(ms) ? ms : null;
  }

  /**
   * Windowed read: page over the one-per-message `finish` anchors (newest
   * first), then fetch+fold the parts of exactly those messages. `total` is the
   * count of completed messages. The whole-thread fold is never executed.
   *
   * `includeInFlight` additionally returns the messages that have parts but no
   * anchor yet — a turn whose parts are being written step by step, which is
   * invisible to an anchor-only read until it ends. `foldParts` already marks
   * those `status: "in_progress"`. OPT-IN because most callers want the
   * opposite: the projector and dispatch seeds reconcile against the last
   * SETTLED message, and prompt history must not replay a half-written turn.
   * Only on the first page — later pages page over anchors, and prepending a
   * moving target to them would shift rows between pages.
   *
   * `excludeSubtasks` drops the messages a backgrounded subtask persisted onto
   * this thread (`metadata.subtaskJobId`). They belong to the thread for
   * display — the UI nests them under the subtask card — but they are a
   * SEPARATE agent's transcript, complete with its own raw tool outputs, and
   * must not be replayed into the parent's prompt: the parent already gets the
   * subtask's report through the `subtask` tool result. Opt-in, so the display
   * and projector reads keep seeing them.
   */
  async loadWindow(
    threadId: string,
    options: {
      limit: number;
      offset?: number;
      includeInFlight?: boolean;
      excludeSubtasks?: boolean;
    },
  ): Promise<{ messages: FoldedMessage[]; total: number }> {
    // `true` when excludeSubtasks is off, so the predicate is a no-op there.
    const notSubtask = options.excludeSubtasks
      ? sql<boolean>`metadata->>'subtaskJobId' IS NULL`
      : sql<boolean>`true`;
    const [anchors, totalRow, inFlight] = await Promise.all([
      this.db
        .selectFrom("thread_message_parts")
        .select(["message_id"])
        .where("thread_id", "=", threadId)
        .where("kind", "=", "finish")
        .where(notSubtask)
        .orderBy("created_at", "desc")
        .orderBy("id", "desc")
        .limit(options.limit)
        .offset(options.offset ?? 0)
        .execute(),
      this.db
        .selectFrom("thread_message_parts")
        .select((eb) => eb.fn.count<string>("id").as("count"))
        .where("thread_id", "=", threadId)
        .where("kind", "=", "finish")
        .where(notSubtask)
        .executeTakeFirst(),
      options.includeInFlight && (options.offset ?? 0) === 0
        ? this.db
            .selectFrom("thread_message_parts as p")
            .select("p.message_id")
            .distinct()
            .where("p.thread_id", "=", threadId)
            .where((eb) =>
              eb.not(
                eb.exists(
                  eb
                    .selectFrom("thread_message_parts as f")
                    .select("f.id")
                    .whereRef("f.message_id", "=", "p.message_id")
                    .where("f.thread_id", "=", threadId)
                    .where("f.kind", "=", "finish"),
                ),
              ),
            )
            .execute()
        : Promise.resolve([]),
    ]);
    const total = Number(totalRow?.count ?? 0);

    const messageIds = [
      ...anchors.map((a) => a.message_id),
      ...inFlight.map((a) => a.message_id),
    ];
    if (messageIds.length === 0) return { messages: [], total };

    const rows = await this.db
      .selectFrom("thread_message_parts")
      .selectAll()
      .where("thread_id", "=", threadId)
      .where("message_id", "in", messageIds)
      .orderBy("seq", "asc")
      .execute();

    return {
      messages: foldParts(rows as unknown as ThreadMessagePart[]),
      total,
    };
  }

  /**
   * Upgrade-on-touch: synthesize final-only parts from a v1 thread's messages.
   * Deterministic ids (`backfill:<message_id>:content|finish`) → re-running is a
   * no-op via ON CONFLICT DO NOTHING (R18 convergence). Preserves id/role/parts/
   * created_at/order (R16); accepted loss is sub-message granularity.
   */
  async backfillFromMessages(
    messages: ThreadMessage[],
    ctx: { runId: string; orgId: string; threadId: string },
  ): Promise<void> {
    const parts: ThreadMessagePart[] = [];
    let seq = 0;
    for (const m of messages) {
      parts.push({
        id: `${ctx.runId}:${m.id}:content`,
        seq: seq++,
        org_id: ctx.orgId,
        thread_id: ctx.threadId,
        run_id: ctx.runId,
        message_id: m.id,
        role: m.role,
        kind: "text",
        payload: m.parts,
        payload_ref: null,
        metadata: m.metadata ?? null,
        created_at: m.created_at,
      });
      parts.push({
        id: `${ctx.runId}:${m.id}:finish`,
        seq: seq++,
        org_id: ctx.orgId,
        thread_id: ctx.threadId,
        run_id: ctx.runId,
        message_id: m.id,
        role: m.role,
        kind: "finish",
        payload: {},
        payload_ref: null,
        metadata: null,
        created_at: m.created_at,
      });
    }
    await this.appendParts(parts);
  }
}
