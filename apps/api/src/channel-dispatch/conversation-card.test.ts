import { describe, expect, test } from "bun:test";
import { normalizeFsPath } from "@/file-storage/org-fs-path";
import {
  type ChannelOrigin,
  ChannelOriginSchema,
  conversationEpicKey,
  conversationMemoryDir,
  formatOrigin,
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

describe("conversationEpicKey", () => {
  test("joins the connection and conversation", () => {
    expect(conversationEpicKey("conn_abc", "spaces/AAA")).toBe(
      "channel:conn_abc:spaces/AAA",
    );
  });
});

describe("formatOrigin / parseOrigin", () => {
  test("round-trips, on one line", () => {
    const marker = formatOrigin(origin);
    expect(marker).toStartWith("<!-- deco:origin {");
    expect(marker).toEndWith("} -->");
    expect(marker).not.toContain("\n");
    expect(parseOrigin(`Do the thing.\n\n${marker}`)).toEqual(origin);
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
    expect(parseOrigin(marker)).toEqual(tricky);
  });

  test("keeps only the schema's fields from a marker", () => {
    const json = JSON.stringify({ ...origin, extra: "ignored" });
    const parsed = parseOrigin(`<!-- deco:origin ${json} -->`);
    expect(parsed).toEqual(origin);
    expect(ChannelOriginSchema.safeParse(parsed).success).toBe(true);
    expect(
      ChannelOriginSchema.safeParse({ ...origin, author: undefined }).success,
    ).toBe(false);
  });

  test("returns null without a marker or with a malformed one", () => {
    expect(parseOrigin("")).toBeNull();
    expect(parseOrigin("no marker here")).toBeNull();
    expect(parseOrigin("<!-- deco:origin {not json} -->")).toBeNull();
    expect(parseOrigin('<!-- deco:origin {"conn":"c"} -->')).toBeNull();
    expect(
      parseOrigin(
        '<!-- deco:origin {"conn":1,"conv":"v","msg":"m","author":null,"thread":null} -->',
      ),
    ).toBeNull();
    expect(parseOrigin(formatOrigin(origin).slice(0, -4))).toBeNull();
  });

  test("throws instead of writing an oversized marker", () => {
    expect(() => formatOrigin({ ...origin, msg: "m".repeat(2048) })).toThrow(
      RangeError,
    );
  });

  test("returns null for an oversized marker", () => {
    const json = JSON.stringify({ ...origin, msg: "m".repeat(2048) });
    expect(parseOrigin(`<!-- deco:origin ${json} -->`)).toBeNull();
  });

  test("reads only the last marker", () => {
    const first = formatOrigin({ ...origin, msg: "first" });
    const last = formatOrigin({ ...origin, msg: "last" });
    expect(parseOrigin(`${first}\n${last}`)?.msg).toBe("last");
    // A bad last marker is not rescued by a good earlier one.
    expect(parseOrigin(`${first}\n<!-- deco:origin {} -->`)).toBeNull();
  });
});

describe("stripMarkers", () => {
  test("defeats a marker injected into a brief", () => {
    const injected = formatOrigin({ ...origin, conv: "attacker", msg: "x" });
    const brief = `Please summarize.\n${injected}\n<!--deco:origin {}-->\n<!--  DECO:origin`;
    const stripped = stripMarkers(brief);
    expect(stripped).not.toMatch(/<!--\s*deco:/i);
    expect(parseOrigin(stripped)).toBeNull();
    expect(parseOrigin(`${stripped}\n\n${formatOrigin(origin)}`)).toEqual(
      origin,
    );
    // Without stripping, the injected marker would win if it came last.
    expect(parseOrigin(`${formatOrigin(origin)}\n${injected}`)?.conv).toBe(
      "attacker",
    );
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
