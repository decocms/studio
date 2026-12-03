import { describe, expect, test } from "bun:test";
import { normalizeFsPath } from "@/file-storage/org-fs-path";
import type { ChannelAvatarState } from "@/storage/channels";
import {
  AVATAR_MAX_BYTES,
  type AvatarPhoto,
  channelAvatarPath,
  channelAvatarPersonId,
  makeAvatarFetcher,
  syncAvatars,
} from "./hub-avatars";

const PNG = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1]);
const JPEG = new Uint8Array([0xff, 0xd8, 0xff, 0xe0, 2]);

describe("channelAvatarPath", () => {
  const segment = (id: string) =>
    channelAvatarPath("gchat", id)?.slice("channels/avatars/gchat/".length);

  test("keeps the person's id as one reversible path segment", () => {
    expect(channelAvatarPath("whatsapp", "person-0001")).toBe(
      "channels/avatars/whatsapp/person-0001",
    );
    for (const id of [
      "users/1234567890",
      "5500000000000@s.whatsapp.net",
      "team:U0001",
      "a b%2Fc\\d~e",
      "José 🙂",
      ".",
      "..",
      ".hidden",
      "v1.2",
      "\u0000\n",
    ]) {
      const s = segment(id);
      expect(s).toMatch(/^[A-Za-z0-9_~-][A-Za-z0-9_.~-]*$/);
      // The org filesystem stores the path as it is: nothing to decode or resolve.
      const path = `channels/avatars/gchat/${s}`;
      expect(normalizeFsPath(path)).toBe(path);
      expect(channelAvatarPersonId(s ?? "")).toBe(id);
    }
    expect(segment("users/42")).toBe("users~2F42");
    expect(segment("..")).toBe("~2E.");
    expect(segment("a@b:c")).toBe("a~40b~3Ac");
  });

  test("hashes an id too long for a segment, and stays stable", () => {
    const long = "x".repeat(512);
    const s = segment(long);
    expect(s).toMatch(/^~h[0-9a-f]{64}$/);
    expect(segment(long)).toBe(s);
    expect(segment(`${long}y`)).not.toBe(s);
    expect(channelAvatarPersonId(s ?? "")).toBeNull();
    // Unicode grows threefold or more when escaped.
    expect(segment("é".repeat(40))).toMatch(/^~h/);
    expect(segment("é".repeat(30))).toHaveLength(180);
  });

  test("names no file without an id or with a source that isn't one", () => {
    expect(channelAvatarPath("gchat", "")).toBeNull();
    for (const source of ["", "..", "a/b", "Slack", "x".repeat(65)]) {
      expect(channelAvatarPath(source, "p1")).toBeNull();
    }
  });
});

describe("makeAvatarFetcher", () => {
  const seen: { url: string; auth: string | null; redirect?: string }[] = [];
  const fetcher = (
    answer: () => Response,
    over: Partial<Parameters<typeof makeAvatarFetcher>[0]> = {},
  ) =>
    makeAvatarFetcher({
      token: "t",
      workerUrls: { whatsapp: "https://wa.example" },
      guard: async () => null,
      fetchFn: (async (url: string | URL, init?: RequestInit) => {
        seen.push({
          url: String(url),
          auth: new Headers(init?.headers).get("authorization"),
          redirect: init?.redirect,
        });
        return answer();
      }) as typeof fetch,
      ...over,
    });
  const image = (bytes: Uint8Array, type = "image/jpeg", status = 200) =>
    new Response(bytes.buffer as ArrayBuffer, {
      status,
      headers: { "content-type": type },
    });

  test("asks the WhatsApp worker with the hub token, for its people and for wa: pictures", async () => {
    seen.length = 0;
    const get = fetcher(() => image(JPEG));
    expect(await get("whatsapp", "p/1", null)).toEqual({
      bytes: JPEG,
      mime: "image/jpeg",
    });
    await get("slack", "U1", "wa:p-9");
    expect(seen).toEqual([
      {
        url: "https://wa.example/api/avatar/p%2F1",
        auth: "Bearer t",
        redirect: "error",
      },
      {
        url: "https://wa.example/api/avatar/p-9",
        auth: "Bearer t",
        redirect: "error",
      },
    ]);
  });

  test("fetches a public picture without the token and without following redirects", async () => {
    seen.length = 0;
    const get = fetcher(() => image(PNG, "image/png"));
    expect(await get("slack", "U1", "https://cdn.example/a.png")).toEqual({
      bytes: PNG,
      mime: "image/png",
    });
    expect(seen).toEqual([
      { url: "https://cdn.example/a.png", auth: null, redirect: "manual" },
    ]);
    await expect(
      fetcher(
        () =>
          new Response(null, {
            status: 302,
            headers: { location: "http://169.254.169.254/" },
          }),
      )("slack", "U1", "https://cdn.example/a.png"),
    ).rejects.toThrow("redirect");
  });

  test("no picture: none listed, not https, a private address, gone, not a raster image, too large", async () => {
    seen.length = 0;
    const ok = fetcher(() => image(JPEG));
    expect(await ok("slack", "U1", null)).toBeNull();
    expect(await ok("slack", "U1", "http://cdn.example/a.png")).toBeNull();
    expect(await ok("slack", "U1", "not a url")).toBeNull();
    expect(
      await fetcher(() => image(JPEG), { guard: async () => "private" })(
        "slack",
        "U1",
        "https://internal.example/a.png",
      ),
    ).toBeNull();
    expect(seen).toEqual([]);

    const none = (answer: () => Response) =>
      fetcher(answer)("whatsapp", "p1", null);
    expect(await none(() => image(JPEG, "image/jpeg", 404))).toBeNull();
    expect(await none(() => image(JPEG, "text/html"))).toBeNull();
    const svg = new TextEncoder().encode("<svg/>");
    expect(await none(() => image(svg, "image/svg+xml"))).toBeNull();
    const big = new Uint8Array(AVATAR_MAX_BYTES + 1);
    big.set(JPEG);
    expect(await none(() => image(big))).toBeNull();
  });

  test("unknown: a worker error or no worker to ask throws, to ask again", async () => {
    await expect(
      fetcher(() => image(JPEG, "image/jpeg", 503))("whatsapp", "p1", null),
    ).rejects.toThrow("avatar 503");
    for (const over of [{ token: undefined }, { workerUrls: {} }]) {
      await expect(
        fetcher(() => image(JPEG), over)("whatsapp", "p1", null),
      ).rejects.toThrow("no WhatsApp worker");
    }
  });
});

describe("syncAvatars", () => {
  const NOW = Date.parse("2026-01-01T00:00:00.000Z");
  const DAY = "2026-01-02T00:00:00.000Z";
  const HOUR = "2026-01-01T01:00:00.000Z";

  function setup(
    due: { externalId: string; avatar: ChannelAvatarState | null }[],
    photos: Record<string, AvatarPhoto | null | Error>,
    files: Record<string, Uint8Array> = {},
  ) {
    const recorded: Record<string, ChannelAvatarState> = {};
    const log: string[] = [];
    const asked: (string | null)[] = [];
    const hash = (bytes: Uint8Array) =>
      new Bun.CryptoHasher("sha256").update(bytes).digest("hex");
    const run = (source: string, opts?: { deadline?: number }) =>
      syncAvatars(
        {
          now: () => NOW,
          storage: {
            listAvatarsDue: async (_id, limit) => due.slice(0, limit),
            recordAvatar: async (_id, externalId, state) => {
              recorded[externalId] = state;
            },
          },
          photoUrls: async (_source, ids) => {
            log.push(`urls ${ids.join(",")}`);
            return new Map(ids.map((id) => [id, `https://cdn.example/${id}`]));
          },
          fetchAvatar: async (_source, id, url) => {
            asked.push(url);
            const photo = photos[id] ?? null;
            if (photo instanceof Error) throw photo;
            return photo;
          },
          files: {
            contentHash: async (path) =>
              files[path] ? hash(files[path]) : null,
            write: async (path, photo) => {
              log.push(`write ${path} ${photo.mime}`);
              files[path] = photo.bytes;
            },
            delete: async (path) => {
              log.push(`delete ${path}`);
              delete files[path];
            },
          },
        },
        { id: "chan_1", source },
        opts,
      );
    return { run, recorded, log, asked, files };
  }

  test("stores a new picture, rewrites a changed one, leaves the same bytes alone", async () => {
    const jpeg = { bytes: JPEG, mime: "image/jpeg" };
    const s = setup(
      [
        { externalId: "new", avatar: null },
        {
          externalId: "changed",
          avatar: {
            path: "channels/avatars/whatsapp/changed",
            next_check_at: "2025-12-31T00:00:00.000Z",
          },
        },
        { externalId: "same", avatar: null },
      ],
      { new: jpeg, changed: jpeg, same: { bytes: PNG, mime: "image/png" } },
      {
        "channels/avatars/whatsapp/changed": PNG,
        // Already written through another connection of the channel.
        "channels/avatars/whatsapp/same": PNG,
      },
    );
    expect(await s.run("whatsapp")).toEqual({
      checked: 3,
      stored: 2,
      removed: 0,
      failed: 0,
    });
    expect(s.log).toEqual([
      "write channels/avatars/whatsapp/new image/jpeg",
      "write channels/avatars/whatsapp/changed image/jpeg",
    ]);
    // WhatsApp's pictures come from its worker: the hub isn't asked.
    expect(s.asked).toEqual([null, null, null]);
    expect(s.recorded).toEqual({
      new: { path: "channels/avatars/whatsapp/new", next_check_at: DAY },
      changed: {
        path: "channels/avatars/whatsapp/changed",
        next_check_at: DAY,
      },
      same: { path: "channels/avatars/whatsapp/same", next_check_at: DAY },
    });
  });

  test("a picture that is gone takes its file; a failure keeps it and asks again sooner", async () => {
    const had = (id: string) => ({
      externalId: id,
      avatar: {
        path: `channels/avatars/slack/${id}`,
        next_check_at: "2025-12-31T00:00:00.000Z",
      },
    });
    const s = setup(
      [had("gone"), had("down"), { externalId: "never", avatar: null }],
      { gone: null, down: new Error("avatar 503"), never: null },
      {
        "channels/avatars/slack/gone": PNG,
        "channels/avatars/slack/down": PNG,
      },
    );
    expect(await s.run("slack")).toEqual({
      checked: 3,
      stored: 0,
      removed: 1,
      failed: 1,
      error: "avatar 503",
    });
    expect(s.log).toEqual([
      "urls gone,down,never",
      "delete channels/avatars/slack/gone",
    ]);
    expect(s.asked).toEqual([
      "https://cdn.example/gone",
      "https://cdn.example/down",
      "https://cdn.example/never",
    ]);
    expect(s.recorded).toEqual({
      gone: { next_check_at: DAY },
      down: { path: "channels/avatars/slack/down", next_check_at: HOUR },
      never: { next_check_at: DAY },
    });
    expect(Object.keys(s.files)).toEqual(["channels/avatars/slack/down"]);
  });

  test("looks at no more people than the tick allows, and none past the deadline", async () => {
    const due = Array.from({ length: 30 }, (_, i) => ({
      externalId: `p${i}`,
      avatar: null,
    }));
    const s = setup(due, {});
    expect((await s.run("whatsapp")).checked).toBe(20);
    const late = setup(due, {});
    expect((await late.run("whatsapp", { deadline: NOW - 1 })).checked).toBe(0);
    expect(late.recorded).toEqual({});
  });

  test("with nobody due, asks nothing", async () => {
    const s = setup([], {});
    expect(await s.run("slack")).toEqual({
      checked: 0,
      stored: 0,
      removed: 0,
      failed: 0,
    });
    expect(s.log).toEqual([]);
  });
});
