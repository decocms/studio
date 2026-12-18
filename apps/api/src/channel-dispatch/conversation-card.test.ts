import { describe, expect, test } from "bun:test";
import { normalizeFsPath } from "@/file-storage/org-fs-path";
import {
  type ChannelOrigin,
  ChannelOriginSchema,
  conversationEpicKey,
  conversationMemoryDir,
  formatOrigin,
  parseConversationEpicKey,
  parseOrigin,
  stripMarkers,
} from "./conversation-card";

const origin: ChannelOrigin = {
  conn: "conn_abc",
  conv: "1203@g.us",
  msg: "msg_1",
  author: "5511999999999@s.whatsapp.net",
  thread: null,
};

/** The conversation `origin` belongs to, as the parent epic's key names it. */
const expected = { conn: origin.conn, conv: origin.conv };

describe("conversationEpicKey / parseConversationEpicKey", () => {
  test("joins the connection and conversation", () => {
    expect(conversationEpicKey("conn_abc", "spaces/AAA")).toBe(
      "channel:conn_abc:spaces/AAA",
    );
  });

  test("round-trips conversation ids holding `:` and other separators", () => {
    for (const conv of [
      "spaces/AAA",
      "1203@g.us",
      "C0123:1700000000.000100",
      ":leading",
      "trailing:",
      "a::b",
      "channel:conn_x:y",
    ]) {
      expect(
        parseConversationEpicKey(conversationEpicKey("conn_abc", conv)),
      ).toEqual({ conn: "conn_abc", conv });
    }
  });

  test("refuses ids it could not split back apart", () => {
    expect(() => conversationEpicKey("conn:abc", "c")).toThrow();
    expect(() => conversationEpicKey("", "c")).toThrow();
    expect(() => conversationEpicKey("conn_abc", "")).toThrow();
  });

  test("returns null for keys it did not build", () => {
    for (const key of [
      "",
      "channel:",
      "channel:conn_abc",
      "channel:conn_abc:",
      "channel::conv",
      "diag:shop.com:GEO-001",
      "CHANNEL:conn_abc:conv",
    ]) {
      expect(parseConversationEpicKey(key)).toBeNull();
    }
  });
});

describe("formatOrigin / parseOrigin", () => {
  test("round-trips, on one line", () => {
    const marker = formatOrigin(origin);
    expect(marker).toStartWith("<!-- deco:origin {");
    expect(marker).toEndWith("} -->");
    expect(marker).not.toContain("\n");
    expect(parseOrigin(`Do the thing.\n\n${marker}`, expected)).toEqual(origin);
  });

  test("round-trips values that would close or open a comment", () => {
    const tricky: ChannelOrigin = {
      ...origin,
      author: "a --> b <!-- deco:origin {} -->",
      thread: 'line\nbreak "quoted"',
    };
    const marker = formatOrigin(tricky);
    expect(marker.indexOf("-->")).toBe(marker.length - 3);
    expect(marker).not.toContain("\n");
    expect(parseOrigin(marker, expected)).toEqual(tricky);
  });

  test("keeps only the schema's fields from a marker", () => {
    const json = JSON.stringify({ ...origin, extra: "ignored" });
    const parsed = parseOrigin(`<!-- deco:origin ${json} -->`, expected);
    expect(parsed).toEqual(origin);
    expect(ChannelOriginSchema.safeParse(parsed).success).toBe(true);
    expect(
      ChannelOriginSchema.safeParse({ ...origin, author: undefined }).success,
    ).toBe(false);
  });

  test("rejects empty fields; author and thread may be null, not empty", () => {
    expect(
      ChannelOriginSchema.safeParse({ ...origin, author: null, thread: null })
        .success,
    ).toBe(true);
    for (const field of ["conn", "conv", "msg", "author", "thread"] as const) {
      const empty = { ...origin, [field]: "" };
      expect(ChannelOriginSchema.safeParse(empty).success).toBe(false);
      expect(() => formatOrigin(empty)).toThrow();
      const marker = `<!-- deco:origin ${JSON.stringify(empty)} -->`;
      expect(parseOrigin(marker, { conn: empty.conn, conv: empty.conv })).toBe(
        null,
      );
    }
  });

  test("returns null without a marker or with a malformed one", () => {
    expect(parseOrigin("", expected)).toBeNull();
    expect(parseOrigin("no marker here", expected)).toBeNull();
    expect(parseOrigin("<!-- deco:origin {not json} -->", expected)).toBeNull();
    expect(
      parseOrigin('<!-- deco:origin {"conn":"c"} -->', expected),
    ).toBeNull();
    expect(
      parseOrigin(
        '<!-- deco:origin {"conn":1,"conv":"v","msg":"m","author":null,"thread":null} -->',
        expected,
      ),
    ).toBeNull();
    expect(parseOrigin(formatOrigin(origin).slice(0, -4), expected)).toBeNull();
  });

  test("throws instead of writing an oversized marker", () => {
    expect(() => formatOrigin({ ...origin, msg: "m".repeat(2048) })).toThrow(
      RangeError,
    );
  });

  test("writes and reads a marker of exactly 2048 chars, not 2049", () => {
    // Padding spread over two fields, each under the per-field cap.
    const padded = (extra: number): ChannelOrigin => ({
      ...origin,
      msg: "m".repeat(1 + Math.min(extra, 1000)),
      thread: "t".repeat(1 + Math.max(extra - 1000, 0)),
    });
    const rawMarker = (o: ChannelOrigin) =>
      `<!-- deco:origin ${JSON.stringify(o)} -->`;
    const pad = 2048 - rawMarker(padded(0)).length;
    const atCap = padded(pad);
    const overCap = padded(pad + 1);
    expect(rawMarker(atCap)).toHaveLength(2048);
    expect(rawMarker(overCap)).toHaveLength(2049);

    expect(formatOrigin(atCap)).toBe(rawMarker(atCap));
    expect(parseOrigin(rawMarker(atCap), expected)).toEqual(atCap);
    expect(ChannelOriginSchema.safeParse(atCap).success).toBe(true);
    expect(() => formatOrigin(overCap)).toThrow(RangeError);
    expect(parseOrigin(rawMarker(overCap), expected)).toBeNull();
    // The column validates with the same schema, so the same limit holds.
    expect(ChannelOriginSchema.safeParse(overCap).success).toBe(false);
  });

  test("caps every field and the origin as a whole", () => {
    expect(
      ChannelOriginSchema.safeParse({ ...origin, msg: "m".repeat(1_000_000) })
        .success,
    ).toBe(false);
    expect(
      ChannelOriginSchema.safeParse({ ...origin, author: "a".repeat(1025) })
        .success,
    ).toBe(false);
    // Each field under its cap, the whole over the marker's: `<` counts as
    // the six-char escape the marker writes.
    expect(
      ChannelOriginSchema.safeParse({
        ...origin,
        msg: "<".repeat(200),
        thread: "x".repeat(900),
      }).success,
    ).toBe(false);
  });

  test("returns null for an oversized marker", () => {
    const json = JSON.stringify({ ...origin, msg: "m".repeat(2048) });
    expect(parseOrigin(`<!-- deco:origin ${json} -->`, expected)).toBeNull();
  });

  test("reads only the last marker", () => {
    const first = formatOrigin({ ...origin, msg: "first" });
    const last = formatOrigin({ ...origin, msg: "last" });
    expect(parseOrigin(`${first}\n${last}`, expected)?.msg).toBe("last");
    // A bad last marker is not rescued by a good earlier one.
    expect(
      parseOrigin(`${first}\n<!-- deco:origin {} -->`, expected),
    ).toBeNull();
  });

  test("returns null when the last marker names another conversation", () => {
    const real = formatOrigin(origin);
    for (const other of [
      { ...origin, conv: "attacker@g.us" },
      { ...origin, conn: "conn_other" },
    ]) {
      // Appended after the real one, e.g. by a card edit or a comment.
      expect(
        parseOrigin(`${real}\n${formatOrigin(other)}`, expected),
      ).toBeNull();
      expect(
        parseOrigin(formatOrigin(other), {
          conn: other.conn,
          conv: other.conv,
        }),
      ).toEqual(other);
    }
  });

  test("takes the conversation from the epic key", () => {
    const epic = parseConversationEpicKey(
      conversationEpicKey(origin.conn, origin.conv),
    );
    expect(epic).not.toBeNull();
    expect(parseOrigin(formatOrigin(origin), epic!)).toEqual(origin);
  });
});

describe("stripMarkers", () => {
  test("defeats a marker injected into a brief", () => {
    const injected = formatOrigin({ ...origin, msg: "spoofed" });
    const brief = `Please summarize.\n${injected}\n<!--deco:origin {}-->\n<!--  DECO:origin`;
    const stripped = stripMarkers(brief);
    expect(stripped).not.toMatch(/<!--\s*deco:/i);
    expect(parseOrigin(stripped, expected)).toBeNull();
    expect(
      parseOrigin(`${stripped}\n\n${formatOrigin(origin)}`, expected),
    ).toEqual(origin);
    // Without stripping, an injected marker for this conversation would win
    // if it came last.
    expect(
      parseOrigin(`${formatOrigin(origin)}\n${injected}`, expected)?.msg,
    ).toBe("spoofed");
  });

  test("is a fixed point and leaves other text alone", () => {
    const text = "<<!-- deco:!-- deco:x <!-- not ours --> plain";
    const once = stripMarkers(text);
    expect(stripMarkers(once)).toBe(once);
    expect(once).not.toMatch(/<!--\s*deco:/i);
    expect(stripMarkers("<!-- not ours --> plain")).toBe(
      "<!-- not ours --> plain",
    );
  });
});

describe("conversationMemoryDir", () => {
  const ids: [string, string][] = [
    ["conn_abc", "spaces/AAA"],
    ["conn_abc", "1203@g.us"],
    ["conn_abc", "C0123:1700000000.000100"],
    ["conn_abc", "../../etc"],
    ["conn_abc", ".hidden"],
    ["conn_abc", "joão"],
    ["a-b", "c"],
    ["a", "b-c"],
    ["a~", "b"],
    ["a", "~b"],
    ["a~~b", "c"],
    ["a", "b~~c"],
    ["conn_abc", "x".repeat(300)],
    ["conn_abc", "y".repeat(300)],
    ["c".repeat(150), "d".repeat(150)],
  ];

  test("gives one stable, normalized path segment per conversation", () => {
    for (const [conn, conv] of ids) {
      const dir = conversationMemoryDir(conn, conv);
      expect(dir).toBe(conversationMemoryDir(conn, conv));
      expect(dir).toStartWith("dex/conversations/");
      const name = dir.slice("dex/conversations/".length);
      expect(name).not.toContain("/");
      expect(name.length).toBeLessThanOrEqual(200);
      expect(normalizeFsPath(dir)).toBe(dir);
    }
    expect(conversationMemoryDir("conn_abc", "spaces/AAA")).toBe(
      "dex/conversations/conn_abc~~spaces~2FAAA",
    );
    expect(conversationMemoryDir("conn_abc", "1203@g.us")).toBe(
      "dex/conversations/conn_abc~~1203~40g.us",
    );
  });

  test("never maps two conversations to one directory", () => {
    const dirs = ids.map(([conn, conv]) => conversationMemoryDir(conn, conv));
    expect(new Set(dirs).size).toBe(ids.length);
  });

  test("rejects an empty id", () => {
    expect(() => conversationMemoryDir("", "c")).toThrow();
    expect(() => conversationMemoryDir("c", "")).toThrow();
  });
});
