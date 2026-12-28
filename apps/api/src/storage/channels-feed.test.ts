import { describe, expect, test } from "bun:test";
import {
  DummyDriver,
  Kysely,
  PostgresAdapter,
  PostgresIntrospector,
  PostgresQueryCompiler,
  type RawBuilder,
  sql,
} from "kysely";
import {
  countWithinBytes,
  cut,
  decodeFeedCursor,
  encodeFeedCursor,
  type FeedPosition,
  feedAfter,
  feedBefore,
  feedFilters,
  feedOrderBy,
  feedPositionOf,
} from "./channels-feed";

const db = new Kysely<unknown>({
  dialect: {
    createAdapter: () => new PostgresAdapter(),
    createDriver: () => new DummyDriver(),
    createIntrospector: (k) => new PostgresIntrospector(k),
    createQueryCompiler: () => new PostgresQueryCompiler(),
  },
});

const compile = (builder: RawBuilder<unknown>) => {
  const { sql: text, parameters } = builder.compile(db);
  return { sql: text.replace(/\s+/g, " ").trim(), parameters };
};

const where = (filters: RawBuilder<boolean>[]) =>
  compile(sql`${sql.join(filters, sql` and `)}`);

describe("feedFilters", () => {
  test("no filter reads every message that isn't deleted", () => {
    expect(where(feedFilters({}))).toEqual({
      sql: "m.deleted_at is null",
      parameters: [],
    });
  });

  test("a window is since inclusive and until exclusive", () => {
    expect(
      where(
        feedFilters({
          since: "2026-12-07T10:00:00.000Z",
          until: "2026-12-07T11:00:00.000Z",
        }),
      ),
    ).toEqual({
      sql: "m.deleted_at is null and m.ts >= $1::timestamptz and m.ts < $2::timestamptz",
      parameters: ["2026-12-07T10:00:00.000Z", "2026-12-07T11:00:00.000Z"],
    });
  });

  test("lists become bound parameters, never SQL", () => {
    const built = where(
      feedFilters({
        connectionIds: ["chan_a", "chan_b"],
        conversationIds: ["g1'; drop table x; --"],
        sources: ["whatsapp"],
        kinds: ["text", "image"],
      }),
    );
    expect(built.sql).toBe(
      "m.deleted_at is null and m.connection_id in ($1, $2) and m.conversation_id in ($3) and cn.source in ($4) and m.kind in ($5, $6)",
    );
    expect(built.parameters).toEqual([
      "chan_a",
      "chan_b",
      "g1'; drop table x; --",
      "whatsapp",
      "text",
      "image",
    ]);
  });

  test("an author matches a piece of the id, the message's name or the person's, with LIKE wildcards escaped", () => {
    const built = where(feedFilters({ author: "50%_a\\b" }));
    expect(built.sql).toBe(
      "m.deleted_at is null and (m.author_id ilike $1 or m.author_name ilike $2 or p.name ilike $3)",
    );
    expect(built.parameters).toEqual(Array(3).fill("%50\\%\\_a\\\\b%"));
  });

  test("a query is the full-text match the search index serves", () => {
    const built = where(feedFilters({ query: '"boleto" -pix' }));
    expect(built.sql).toBe(
      "m.deleted_at is null and to_tsvector('portuguese', coalesce(text, '') || ' ' || coalesce(derived_text, '')) @@ websearch_to_tsquery('portuguese', $1)",
    );
    expect(built.parameters).toEqual(['"boleto" -pix']);
  });

  test("replies only: a reply, a later message of a thread, or one naming another message as its thread", () => {
    const built = where(feedFilters({ repliesOnly: true }));
    expect(built.sql).toContain("m.reply_to is not null");
    expect(built.sql).toContain(
      "t.thread_id = m.thread_id and (t.ts, t.external_id) < (m.ts, m.external_id)",
    );
    expect(built.sql).toContain(
      "t.external_id = m.thread_id and t.external_id <> m.external_id",
    );
    expect(built.parameters).toEqual([]);
  });

  test("empty lists filter nothing", () => {
    expect(
      where(feedFilters({ connectionIds: [], kinds: [], sources: [] })).sql,
    ).toBe("m.deleted_at is null");
  });
});

describe("feed paging", () => {
  const at: FeedPosition = {
    ts: "2026-12-07T10:00:00.000Z",
    c: "chan_a",
    v: "g1",
    e: "m9",
  };

  test("asc continues after the position, bounded on ts for the index", () => {
    expect(compile(feedAfter(at, "asc"))).toEqual({
      sql: 'm.ts >= $1::timestamptz and (m.ts, m.connection_id collate "C", m.conversation_id collate "C", m.external_id collate "C") > ($2::timestamptz, $3::text collate "C", $4::text collate "C", $5::text collate "C")',
      parameters: [at.ts, at.ts, "chan_a", "g1", "m9"],
    });
  });

  test("desc continues before it; a virtual connection compares under its own id", () => {
    const built = compile(feedAfter(at, "desc", "chan_virtual"));
    expect(built.sql).toBe(
      'm.ts <= $1::timestamptz and (m.ts, $2::text collate "C", m.conversation_id collate "C", m.external_id collate "C") < ($3::timestamptz, $4::text collate "C", $5::text collate "C", $6::text collate "C")',
    );
    expect(built.parameters).toEqual([
      at.ts,
      "chan_virtual",
      at.ts,
      "chan_a",
      "g1",
      "m9",
    ]);
  });

  test("the order matches the cursor's comparison", () => {
    expect(compile(feedOrderBy("asc")).sql).toBe(
      'm.ts asc, m.connection_id collate "C" asc, m.conversation_id collate "C" asc, m.external_id collate "C" asc',
    );
    expect(compile(feedOrderBy("desc", "chan_v")).sql).toBe(
      'm.ts desc, $1::text collate "C" desc, m.conversation_id collate "C" desc, m.external_id collate "C" desc',
    );
  });

  test("a cursor round-trips with its order", () => {
    const cursor = encodeFeedCursor("desc", at);
    expect(decodeFeedCursor(cursor)).toEqual({ o: "desc", ...at });
  });

  test("anything else is not a cursor", () => {
    for (const bad of [
      "",
      "not base64 json",
      Buffer.from("{}").toString("base64url"),
      Buffer.from(
        JSON.stringify({ o: "asc", ts: "yesterday", c: "", v: "", e: "" }),
      ).toString("base64url"),
      Buffer.from(JSON.stringify({ ...at, o: "sideways" })).toString(
        "base64url",
      ),
    ]) {
      expect(decodeFeedCursor(bad)).toBeNull();
    }
  });

  test("merging compares time, then connection, conversation and id", () => {
    const m = (ts: string, c: string, v: string, e: string) =>
      feedPositionOf({ ts, connection_id: c, conversation_id: v, id: e });
    const early = m("2026-12-07T10:00:00.000Z", "chan_b", "g", "m1");
    const late = m("2026-12-07T10:00:01.000Z", "chan_a", "g", "m1");
    expect(feedBefore(early, late, "asc")).toBe(true);
    expect(feedBefore(late, early, "desc")).toBe(true);
    const tieA = m("2026-12-07T10:00:00.000Z", "chan_a", "g", "m2");
    expect(feedBefore(tieA, early, "asc")).toBe(true);
    const sameConv = m("2026-12-07T10:00:00.000Z", "chan_b", "g", "m0");
    expect(feedBefore(sameConv, early, "asc")).toBe(true);
    expect(feedBefore(early, early, "asc")).toBe(false);
    expect(feedBefore(early, early, "desc")).toBe(false);
  });
});

describe("cut", () => {
  test("keeps short text and marks what it cuts", () => {
    expect(cut(null, 3)).toEqual({ text: null, cut: false });
    expect(cut("abc", 3)).toEqual({ text: "abc", cut: false });
    expect(cut("abcd", 3)).toEqual({ text: "abc", cut: true });
  });
});

describe("countWithinBytes", () => {
  const bytes = (value: unknown) => Buffer.byteLength(JSON.stringify(value));

  test("an empty list fits nothing", () => {
    expect(countWithinBytes([], 100)).toBe(0);
  });

  test("stops before the item that would pass the budget", () => {
    const items = [{ t: "aaaa" }, { t: "bbbb" }, { t: "cccc" }];
    const two = bytes(items[0]) + bytes(items[1]);
    expect(countWithinBytes(items, two)).toBe(2);
    expect(countWithinBytes(items, two - 1)).toBe(1);
    expect(countWithinBytes(items, two + bytes(items[2]))).toBe(3);
  });

  test("keeps the first item even when it alone is larger", () => {
    expect(countWithinBytes([{ t: "x".repeat(500) }, { t: "y" }], 10)).toBe(1);
    expect(countWithinBytes([{ t: "x".repeat(500) }], 1)).toBe(1);
  });

  test("counts UTF-8 bytes, not characters", () => {
    const accented = { t: "é".repeat(10) };
    const chars = JSON.stringify(accented).length;
    expect(bytes(accented)).toBe(chars + 10);
    expect(countWithinBytes([accented, accented], chars * 2)).toBe(1);
  });
});
