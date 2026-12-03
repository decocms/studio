import { describe, expect, test } from "bun:test";
import { OrgFsQuotaError } from "@/file-storage/org-fs";
import { detectContentType } from "@/object-storage/key-utils";
import { type ChannelAttachment, ChannelEventSchema } from "@/storage/channels";
import type { HubMessage } from "./hub-forwarder";
import {
  attachMedia,
  channelMediaDir,
  MEDIA_MAX_AGE_MS,
  makeMediaFetcher,
  mediaDecision,
  mediaFileNames,
  retryMedia,
} from "./hub-media";

const NOW = Date.parse("2026-12-01T12:00:00Z");
const DAY = 24 * 60 * 60 * 1000;

const message = (id: string, extra: Partial<HubMessage> = {}): HubMessage => ({
  id: `whatsapp:g1/${id}`,
  external_id: id,
  conversation_external_id: "g1@g.us",
  mirrored_at: "2026-12-01T11:00:00.000001Z",
  author_id: "whatsapp:p1",
  author_name: "Member One",
  ts: new Date(NOW - DAY),
  text: null,
  derived_text: null,
  kind: "image",
  reply_to: null,
  thread_id: null,
  attachments: [{ mimetype: "image/jpeg", bytes: 10, r2_key: "k" }],
  offset_ms: null,
  duration_ms: null,
  edited_at: null,
  deleted_at: null,
  withheld: false,
  ...extra,
});

/** An org's `home` volume and a source's worker, in memory. */
function world(
  opts: {
    files?: number;
    fetch?: (messageId: string) => Uint8Array | "gone" | "too_large";
  } = {},
) {
  const stored = new Map<string, Uint8Array>();
  const fetched: string[] = [];
  const removed: string[] = [];
  const errors: unknown[] = [];
  let failWrite: Error | null = null;
  return {
    stored,
    fetched,
    removed,
    errors,
    failWrites: (err: Error | null) => {
      failWrite = err;
    },
    deps: {
      source: "whatsapp",
      now: () => NOW,
      budget: { files: opts.files ?? 20, deadline: NOW + 1000 },
      onError: (err: unknown) => errors.push(err),
      fetchMedia: async (_conversation: string, messageId: string) => {
        fetched.push(messageId);
        return opts.fetch?.(messageId) ?? new Uint8Array([1, 2, 3]);
      },
      files: {
        exist: async (paths: string[]) =>
          new Set(paths.filter((p) => stored.has(p))),
        write: async (path: string, bytes: Uint8Array) => {
          if (failWrite) throw failWrite;
          stored.set(path, bytes);
        },
        remove: async (path: string) => {
          removed.push(path);
          for (const key of stored.keys()) {
            if (key.startsWith(`${path}/`)) stored.delete(key);
          }
        },
      },
    },
  };
}

const DIR = "channels/media/whatsapp/g1~40g.us";
const noteOf = (m: HubMessage, index = 0) => m.media?.get(index);

describe("channelMediaDir", () => {
  test("is the channel, the conversation and the message, each one segment", () => {
    expect(channelMediaDir("whatsapp", "g1@g.us", "3EB0/A=")).toBe(
      "channels/media/whatsapp/g1~40g.us/3EB0~2FA~3D",
    );
    expect(channelMediaDir("WhatsApp", "g1", "m1")).toBeNull();
    expect(channelMediaDir("whatsapp", "", "m1")).toBeNull();
    expect(channelMediaDir("whatsapp", "g1", "")).toBeNull();
  });
});

describe("the ingestion contract", () => {
  const withPath = (path: string) =>
    ChannelEventSchema.safeParse({
      type: "message.upsert",
      message: {
        id: "m1",
        conversation_id: "g1",
        ts: "2026-12-01T12:00:00Z",
        attachments: [{ path }],
      },
    }).success;

  test("takes the paths the forwarder makes, and no path outside its folder", () => {
    const dir = channelMediaDir("whatsapp", ".hidden/../g1@g.us", "3EB0/A=");
    for (const name of mediaFileNames([
      { type: "image/jpeg" },
      { name: "Q3 numbers.xlsx" },
      { name: ".env" },
    ])) {
      expect(withPath(`${dir}/${name}`)).toBe(true);
    }
    for (const path of [
      "notes/secret.md",
      "channels/media/whatsapp/g1/m1/../../../../notes/secret.md",
      "channels/media/whatsapp/g1/m1/a%2F..%2Fb",
      "channels/media/whatsapp/g1/m1/.env",
      "channels/media/whatsapp/g1/0.jpg",
      "/channels/media/whatsapp/g1/m1/0.jpg",
    ]) {
      expect(withPath(path)).toBe(false);
    }
  });
});

describe("mediaFileNames", () => {
  test("an unnamed file is its position and the extension of its type", () => {
    expect(
      mediaFileNames([
        { type: "image/jpeg" },
        { type: "audio/ogg; codecs=opus" },
        { type: "video/mp4" },
        { type: "application/x-unknown" },
        {},
      ]),
    ).toEqual(["0.jpg", "1.ogg", "2.mp4", "3.bin", "4.bin"]);
  });

  test("a safe original name is kept, with an extension the read route knows", () => {
    expect(
      mediaFileNames([
        { name: "report.pdf", type: "application/pdf" },
        { name: "Q3 numbers.xlsx", type: "application/vnd.ms-excel" },
        { name: "photo", type: "image/png" },
        { name: "dir/..\\notes.txt", type: "text/plain" },
      ]),
    ).toEqual(["report.pdf", "Q3~20numbers.xlsx", "photo.png", "notes.txt"]);
  });

  test("a name the read route would serve as a page or a script is defused", () => {
    const names = mediaFileNames([
      { name: "invoice.html", type: "application/pdf" },
      { name: "logo.SVG", type: "image/svg+xml" },
      { name: "a.js", type: "text/javascript" },
      { name: "feed.xml" },
      { name: ".html", type: "text/html" },
      { name: "x.htm", type: "image/png" },
    ]);
    expect(names).toEqual([
      "invoice.html.bin",
      "logo.SVG.bin",
      "a.js.bin",
      "feed.xml.bin",
      "~2Ehtml",
      "x.htm.bin",
    ]);
    for (const name of names) {
      expect(detectContentType(name)).toBe("application/octet-stream");
    }
  });

  test("names stay apart within a message, and an over-long one is dropped", () => {
    expect(
      mediaFileNames([
        { name: "a.pdf", type: "application/pdf" },
        { name: "a.pdf", type: "application/pdf" },
        { name: `${"n".repeat(80)}.pdf`, type: "application/pdf" },
      ]),
    ).toEqual(["a.pdf", "1-a.pdf", "2.pdf"]);
  });
});

describe("mediaDecision", () => {
  test("copies files of the last 30 days only, by the message's time", () => {
    const at = (ms: number) => mediaDecision({ ts: new Date(ms) }, NOW);
    expect(MEDIA_MAX_AGE_MS).toBe(30 * DAY);
    expect(at(NOW)).toBe("copy");
    expect(at(NOW - 29 * DAY)).toBe("copy");
    expect(at(NOW - 30 * DAY)).toBe("copy");
    expect(at(NOW - 30 * DAY - 1)).toBe("at_source");
    expect(at(NOW - 400 * DAY)).toBe("at_source");
  });

  test("a file over the size limit stays at the source", () => {
    const ts = new Date(NOW);
    expect(mediaDecision({ ts, size: 25 * 1024 * 1024 }, NOW)).toBe("copy");
    expect(mediaDecision({ ts, size: 25 * 1024 * 1024 + 1 }, NOW)).toBe(
      "at_source",
    );
  });
});

describe("attachMedia", () => {
  test("copies a recent message's file into the org's files and notes its path", async () => {
    const w = world();
    const m = message("m1");
    expect(await attachMedia(w.deps, [m])).toEqual({ pending: 0 });
    expect([...w.stored.keys()]).toEqual([`${DIR}/m1/0.jpg`]);
    expect(noteOf(m)).toEqual({
      path: `${DIR}/m1/0.jpg`,
      media: {
        status: "copied",
        conversation_id: "g1@g.us",
        message_id: "m1",
      },
    });
  });

  test("an old message's file stays at the source, with what fetches it later", async () => {
    const w = world();
    const m = message("m1", { ts: new Date(NOW - 31 * DAY) });
    await attachMedia(w.deps, [m]);
    expect(w.fetched).toEqual([]);
    expect(w.stored.size).toBe(0);
    expect(noteOf(m)).toEqual({
      media: {
        status: "at_source",
        conversation_id: "g1@g.us",
        message_id: "m1",
      },
    });
  });

  test("a message forwarded again finds its file and fetches nothing", async () => {
    const w = world();
    await attachMedia(w.deps, [message("m1")]);
    const again = message("m1");
    await attachMedia(w.deps, [again]);
    expect(w.fetched).toEqual(["m1"]);
    expect(w.stored.size).toBe(1);
    expect(noteOf(again)?.media?.status).toBe("copied");
  });

  test("past the tick's budget the rest is pending, and the messages still go", async () => {
    const w = world({ files: 2 });
    const messages = ["m1", "m2", "m3"].map((id) => message(id));
    expect(await attachMedia(w.deps, messages)).toEqual({ pending: 1 });
    expect(w.fetched).toEqual(["m1", "m2"]);
    expect(messages.map((m) => noteOf(m)?.media?.status)).toEqual([
      "copied",
      "copied",
      "pending",
    ]);
    expect(noteOf(messages[2] as HubMessage)?.path).toBeUndefined();
  });

  test("nothing is fetched past the deadline", async () => {
    const w = world();
    w.deps.budget.deadline = NOW - 1;
    const m = message("m1");
    expect(await attachMedia(w.deps, [m])).toEqual({ pending: 1 });
    expect(w.fetched).toEqual([]);
  });

  test("a full volume leaves the files pending and stops fetching more", async () => {
    const w = world();
    w.failWrites(new OrgFsQuotaError("Write would exceed the volume quota"));
    const messages = Array.from({ length: 9 }, (_, i) => message(`m${i}`));
    expect(await attachMedia(w.deps, messages)).toEqual({ pending: 9 });
    // One round of fetches, not all nine.
    expect(w.fetched.length).toBe(4);
    expect(w.errors[0]).toBeInstanceOf(OrgFsQuotaError);
    expect(messages.every((m) => noteOf(m)?.media?.status === "pending")).toBe(
      true,
    );
  });

  test("a failed fetch leaves that file pending without failing the rest", async () => {
    const w = world({
      fetch: (id) => {
        if (id === "m1") throw new Error("media 500");
        return new Uint8Array([1]);
      },
    });
    const messages = [message("m1"), message("m2")];
    expect(await attachMedia(w.deps, messages)).toEqual({ pending: 1 });
    expect(messages.map((m) => noteOf(m)?.media?.status)).toEqual([
      "pending",
      "copied",
    ]);
  });

  test("a file the source no longer has gets no note; an oversized one stays there", async () => {
    const w = world({ fetch: (id) => (id === "m1" ? "gone" : "too_large") });
    const messages = [message("m1"), message("m2")];
    await attachMedia(w.deps, messages);
    expect(noteOf(messages[0] as HubMessage)).toBeUndefined();
    expect(noteOf(messages[1] as HubMessage)?.media?.status).toBe("at_source");
    expect(w.stored.size).toBe(0);
  });

  test("only attachments the source kept a file for, and that have no URL", async () => {
    const w = world();
    const file = { mimetype: "image/jpeg", r2_key: "k" };
    const m = message("m1", {
      attachments: [
        { mimetype: "image/jpeg" },
        { ...file, deleted_at: "2026-11-30T00:00:00Z" },
        { ...file, url: "https://files.example/a.jpg" },
        { ...file, file_name: "cat.jpg" },
      ],
    });
    await attachMedia(w.deps, [m]);
    expect([...(m.media?.keys() ?? [])]).toEqual([3]);
    expect([...w.stored.keys()]).toEqual([`${DIR}/m1/cat.jpg`]);
  });

  test("a withheld or deleted message gets no file, and loses the one it had", async () => {
    const w = world();
    await attachMedia(w.deps, [message("m1"), message("m2")]);
    const withheld = message("m1", { withheld: true, attachments: null });
    const deleted = message("m2", { deleted_at: new Date(NOW) });
    await attachMedia(w.deps, [withheld, deleted]);
    expect(w.removed).toEqual([`${DIR}/m1`, `${DIR}/m2`]);
    expect(w.stored.size).toBe(0);
    expect(withheld.media).toBeUndefined();
    expect(deleted.media).toBeUndefined();
    expect(w.fetched).toEqual(["m1", "m2"]);
  });
});

describe("retryMedia", () => {
  const ref = { conversation_id: "g1@g.us", message_id: "m1" };
  const pending = (
    extra: Partial<ChannelAttachment["media"]> = {},
  ): ChannelAttachment => ({
    type: "image/jpeg",
    size: 10,
    media: { status: "pending", ...ref, ...extra },
  });

  function storage(attachments: ChannelAttachment[]) {
    const recorded: ChannelAttachment[][] = [];
    const asked: { since: Date; limit: number }[] = [];
    return {
      recorded,
      asked,
      listPendingMedia: async (_id: string, since: Date, limit: number) => {
        asked.push({ since, limit });
        return [{ conversationId: "g1@g.us", messageId: "m1", attachments }];
      },
      recordMedia: async (
        _id: string,
        _conversation: string,
        _message: string,
        _was: ChannelAttachment[],
        next: ChannelAttachment[],
      ) => {
        recorded.push(next);
      },
    };
  }

  test("copies a pending file to the same path the first try would have used", async () => {
    const w = world();
    const s = storage([{ name: "a.txt" }, pending({ tries: 2 })]);
    expect(await retryMedia({ ...w.deps, storage: s }, "chan_1")).toBe(false);
    expect(s.asked).toEqual([
      { since: new Date(NOW - MEDIA_MAX_AGE_MS), limit: 20 },
    ]);
    expect([...w.stored.keys()]).toEqual([`${DIR}/m1/1.jpg`]);
    expect(s.recorded).toEqual([
      [
        { name: "a.txt" },
        {
          type: "image/jpeg",
          size: 10,
          path: `${DIR}/m1/1.jpg`,
          media: { status: "copied", ...ref },
        },
      ],
    ]);
  });

  test("a file that keeps failing is left at the source after five tries", async () => {
    const failing = world({
      fetch: () => {
        throw new Error("media 500");
      },
    });
    const early = storage([pending({ tries: 1 })]);
    expect(
      await retryMedia({ ...failing.deps, storage: early }, "chan_1"),
    ).toBe(true);
    expect(early.recorded).toEqual([[pending({ tries: 2 })]]);

    const last = storage([pending({ tries: 4 })]);
    failing.deps.budget.files = 20;
    expect(await retryMedia({ ...failing.deps, storage: last }, "chan_1")).toBe(
      false,
    );
    expect(last.recorded[0]?.[0]?.media?.status).toBe("at_source");
  });

  test("a file the source no longer has drops its note", async () => {
    const w = world({ fetch: () => "gone" });
    const s = storage([pending()]);
    expect(await retryMedia({ ...w.deps, storage: s }, "chan_1")).toBe(false);
    expect(s.recorded).toEqual([[{ type: "image/jpeg", size: 10 }]]);
  });

  test("without budget nothing is read, and a full volume counts no try", async () => {
    const none = world({ files: 0 });
    const s = storage([pending()]);
    expect(await retryMedia({ ...none.deps, storage: s }, "chan_1")).toBe(true);
    expect(s.asked).toEqual([]);

    const full = world();
    full.failWrites(new OrgFsQuotaError("Write would exceed the volume quota"));
    expect(await retryMedia({ ...full.deps, storage: s }, "chan_1")).toBe(true);
    expect(s.recorded).toEqual([]);
  });
});

describe("makeMediaFetcher", () => {
  const fetcher = (status: number, body = "img", length?: string) => {
    const seen: string[] = [];
    const fetchFn: typeof fetch = Object.assign(
      async (url: string | URL | Request, init?: RequestInit) => {
        const auth = new Headers(init?.headers).get("authorization");
        seen.push(`${new URL(String(url)).pathname} ${auth}`);
        return new Response(body, {
          status,
          headers: length ? { "content-length": length } : {},
        });
      },
      { preconnect: fetch.preconnect },
    );
    return {
      seen,
      get: makeMediaFetcher({
        origin: "https://worker.example",
        token: "t",
        fetchFn,
      }),
    };
  };

  test("asks the worker's media route with the hub bearer", async () => {
    const f = fetcher(200);
    expect(await f.get("1@g.us", "A/B")).toEqual(
      new TextEncoder().encode("img"),
    );
    expect(f.seen).toEqual(["/api/media/1%40g.us/A%2FB Bearer t"]);
  });

  test("404 is no file, another failure throws, an oversized body is refused", async () => {
    expect(await fetcher(404).get("g", "m")).toBe("gone");
    await expect(fetcher(500).get("g", "m")).rejects.toThrow("media 500");
    expect(
      await fetcher(200, "img", String(26 * 1024 * 1024)).get("g", "m"),
    ).toBe("too_large");
  });
});
