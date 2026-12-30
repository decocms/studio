import { describe, expect, it } from "bun:test";
import type { MessageWithFiles } from "@/storage/channels";
import { MEDIA_MAX_BYTES } from "@/tools/channels/hub-media";
import { filesExpected } from "./channel-files";

const PATH = "channels/media/whatsapp/chat-1/m-1/photo.jpg";

/** A message its source told of as it happened, with one photo that isn't
 *  here yet. */
const message = (over: Partial<MessageWithFiles> = {}): MessageWithFiles => ({
  id: "m-1",
  text: null,
  derivedText: null,
  live: true,
  attachments: [{ name: "photo.jpg", type: "image/jpeg", size: 1000 }],
  stored: {},
  ...over,
});
const voice = (over: Partial<MessageWithFiles> = {}) =>
  message({
    attachments: [
      { name: "voice.ogg", type: "audio/ogg; codecs=opus", path: PATH },
    ],
    stored: { [PATH]: 1000 },
    ...over,
  });

/** What a source says of a file it keeps for the message. */
const media = (status: "copied" | "pending" | "at_source") => ({
  status,
  conversation_id: "chat-1",
  message_id: "m-1",
});

describe("filesExpected", () => {
  it("nothing for a message with no files", () => {
    expect(filesExpected(message({ attachments: [] }))).toBe(false);
  });

  it("a file a live message names, until an event names where one is", () => {
    expect(filesExpected(message())).toBe(true);
    const [photo] = message().attachments;
    expect(
      filesExpected(
        message({
          attachments: [{ ...photo, path: PATH }, { name: "second.jpg" }],
          stored: { [PATH]: 1000 },
        }),
      ),
    ).toBe(false);
  });

  it("nothing for a later copy of a message, nor for a file only its source has", () => {
    expect(filesExpected(message({ live: false }))).toBe(false);
    expect(
      filesExpected(
        message({ attachments: [{ url: "https://files.example.com/a.jpg" }] }),
      ),
    ).toBe(false);
  });

  it("a file its source says is on its way, live or not, until it is stored", () => {
    const pending = (over: Partial<MessageWithFiles> = {}) =>
      message({
        live: false,
        attachments: [{ path: PATH, media: media("pending") }],
        ...over,
      });
    expect(filesExpected(pending())).toBe(true);
    expect(filesExpected(pending({ stored: { [PATH]: 1000 } }))).toBe(false);
    for (const status of ["copied", "at_source"] as const) {
      expect(
        filesExpected(message({ attachments: [{ media: media(status) }] })),
      ).toBe(false);
    }
  });

  it("a voice note's words, though its sound is here", () => {
    expect(filesExpected(voice())).toBe(true);
    // Its source had none to send.
    expect(filesExpected(voice({ derivedText: "" }))).toBe(false);
    // Someone typed beside it, or a later copy: nothing says they come.
    expect(filesExpected(voice({ text: "listen" }))).toBe(false);
    expect(filesExpected(voice({ live: false }))).toBe(false);
  });

  it("not a voice note's sound once its words are here", () => {
    expect(
      filesExpected(
        voice({
          derivedText: "See you at three.",
          attachments: [{ type: "audio/ogg", media: media("pending") }],
          stored: {},
        }),
      ),
    ).toBe(false);
  });

  it("not a file over the size limit", () => {
    expect(
      filesExpected(message({ attachments: [{ size: MEDIA_MAX_BYTES + 1 }] })),
    ).toBe(false);
  });

  it("not a message whose text already says where its own file is", () => {
    const derivedText = (name: string) =>
      `[Photo saved at /app/org/home/inbox/${name}. Open it.]`;
    expect(
      filesExpected(message({ derivedText: derivedText("m-1.jpg") })),
    ).toBe(false);
    expect(
      filesExpected(
        message({ id: "a=b/c", derivedText: derivedText("a_b_c.jpg") }),
      ),
    ).toBe(false);
    expect(
      filesExpected(message({ derivedText: derivedText("m-2.jpg") })),
    ).toBe(true);
  });
});
