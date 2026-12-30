import { describe, expect, test } from "bun:test";
import { detectContentType } from "@/object-storage/key-utils";
import { ChannelEventSchema } from "@/storage/channels";
import {
  activeContent,
  channelMediaDir,
  mediaFileNames,
  messageMediaDirs,
  sharedMediaDir,
} from "./hub-media";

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

describe("messageMediaDirs", () => {
  test("is the connection's own folder, then the channel's", () => {
    const connection = { id: "chan_Aa1", source: "whatsapp" };
    expect(messageMediaDirs(connection, "g1@g.us", "3EB0/A=")).toEqual([
      "channels/media/chan_Aa1/g1~40g.us/3EB0~2FA~3D",
      "channels/media/whatsapp/g1~40g.us/3EB0~2FA~3D",
    ]);
    expect(messageMediaDirs(connection, "..", "../../x")[0]).toBe(
      "channels/media/chan_Aa1/~2E./~2E.~2F..~2Fx",
    );
    expect(messageMediaDirs(connection, "g1", "")).toEqual([]);
  });
});

describe("sharedMediaDir", () => {
  test("stays under the connection, whatever the source's ids are", () => {
    expect(sharedMediaDir("chan_a", "g1@g.us", "3EB0/A=")).toBe(
      "channels/shared/chan_a/g1~40g.us/3EB0~2FA~3D",
    );
    expect(sharedMediaDir("chan_a", "..", "../../x")).toBe(
      "channels/shared/chan_a/~2E./~2E.~2F..~2Fx",
    );
    expect(sharedMediaDir("chan_a", "g1", "")).toBeNull();
  });
});

describe("activeContent", () => {
  test("is a page or a script, by its named type or its name", () => {
    for (const file of [
      { name: "page.html" },
      { name: "diagram.svg" },
      { name: "feed.xml" },
      { name: "app.js" },
      { name: "upload.bin", type: "text/html; charset=utf-8" },
      { name: "a.png", type: "image/svg+xml" },
      { type: "application/xhtml+xml" },
      { type: "text/javascript" },
    ]) {
      expect(activeContent(file), JSON.stringify(file)).toBe(true);
    }
  });

  test("isn't anything else, served inert or kept as `.bin`", () => {
    for (const file of [
      { name: "screen.png", type: "image/png" },
      { name: "report.pdf" },
      { name: "notes.docx", type: "application/octet-stream" },
      { name: "dump.zip", type: "application/zip" },
      { name: "log.txt" },
      {},
    ]) {
      expect(activeContent(file), JSON.stringify(file)).toBe(false);
    }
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

  test("takes the paths Studio makes, and no path outside its folder", () => {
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
