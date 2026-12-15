import { describe, expect, it } from "bun:test";
import { conversationMemoryDir } from "@/channel-dispatch/conversation-card";
import { channelMediaDir } from "@/tools/channels/hub-media";
import { runFsCanRead, runFsCanWrite, runFsScope } from "./run-fs-scope";

const THREAD = "0b6c3f5e-6f1d-4c2a-9d3e-1a2b3c4d5e6f";
const OTHER_THREAD = "9f8e7d6c-5b4a-4c3d-8e2f-1a0b9c8d7e6f";
const sources = new Map([
  ["conn_a", "whatsapp"],
  ["conn_b", "whatsapp"],
  ["conn_s", "slack"],
]);
const scope = runFsScope(
  [{ connectionId: "conn_a", conversationId: "conv_1@g.us" }],
  sources,
  THREAD,
);
const media = channelMediaDir("whatsapp", "conv_1@g.us", "msg_1")!;
const otherMedia = channelMediaDir("whatsapp", "conv_2@g.us", "msg_1")!;
const memory = conversationMemoryDir("conn_a", "conv_1@g.us");
const otherMemory = conversationMemoryDir("conn_a", "conv_2@g.us");

describe("runFsScope", () => {
  it("opens the folders the media and memory writers use for each conversation", () => {
    expect(scope.home.sort()).toEqual(
      [media.split("/").slice(0, 4).join("/"), memory].sort(),
    );
    expect(
      media.startsWith(`${scope.home.find((d) => d.startsWith("channels/"))}/`),
    ).toBe(true);
  });

  it("opens no media for a connection it can't name the channel of, but still its memory", () => {
    const unknown = runFsScope(
      [{ connectionId: "conn_gone", conversationId: "conv_1@g.us" }],
      sources,
      null,
    );
    expect(unknown.home).toEqual([
      conversationMemoryDir("conn_gone", "conv_1@g.us"),
    ]);
  });

  it("shares one media folder between two connections of a channel holding the same conversation", () => {
    const viaB = runFsScope(
      [{ connectionId: "conn_b", conversationId: "conv_1@g.us" }],
      sources,
      THREAD,
    );
    expect(runFsCanRead(viaB, "home", `${media}/a.png`)).toBe(true);
    // Memory is per connection, as `conversationMemoryDir` names it.
    expect(runFsCanRead(viaB, "home", `${memory}/MEMORY.md`)).toBe(false);
  });
});

describe("runFsCanRead", () => {
  it("is open for a caller with no scope", () => {
    for (const [volume, path] of [
      ["home", `${otherMedia}/b.png`],
      ["home", `${otherMemory}/MEMORY.md`],
      ["home", "users/user_1/MEMORY.md"],
      ["outputs", `${OTHER_THREAD}/x.md`],
      ["uploads", ""],
    ]) {
      expect(runFsCanRead(null, volume!, path!)).toBe(true);
      expect(runFsCanWrite(null, volume!, path!)).toBe(true);
    }
  });

  it("sees its conversation's folders and the folders on the way to them", () => {
    for (const path of [
      "",
      "channels",
      "channels/media",
      "channels/media/whatsapp",
      media,
      `${media}/a.png`,
      "dex",
      "dex/conversations",
      memory,
      `${memory}/MEMORY.md`,
      "dex/override.md",
      "notes/anything.md",
    ]) {
      expect(runFsCanRead(scope, "home", path)).toBe(true);
    }
  });

  it("does not see another conversation's media or memory, the avatars or a member's folder", () => {
    for (const path of [
      otherMedia,
      `${otherMedia}/b.png`,
      "channels/media/slack",
      "channels/avatars",
      "channels/avatars/whatsapp/person_1",
      otherMemory,
      `${otherMemory}/MEMORY.md`,
      "users",
      "users/user_1/MEMORY.md",
    ]) {
      expect(runFsCanRead(scope, "home", path)).toBe(false);
    }
  });

  it("reads the path the filesystem would, however it is spelled", () => {
    for (const path of [
      `/${otherMedia}/b.png`,
      `notes/../${otherMemory}/MEMORY.md`,
      `${otherMedia}/b.png`.replaceAll("/", "%2F"),
      `${otherMedia}/b.png`.replaceAll("/", "%252F"),
      `dex\\conversations\\${otherMemory.split("/").pop()}`,
    ]) {
      expect(runFsCanRead(scope, "home", path)).toBe(false);
    }
  });

  it("sees only its own thread in outputs and uploads", () => {
    for (const volume of ["outputs", "uploads"]) {
      expect(runFsCanRead(scope, volume, "")).toBe(true);
      expect(runFsCanRead(scope, volume, `${THREAD}/x.md`)).toBe(true);
      expect(runFsCanRead(scope, volume, OTHER_THREAD)).toBe(false);
      expect(runFsCanRead(scope, volume, `${OTHER_THREAD}/x.md`)).toBe(false);
      expect(runFsCanRead(scope, volume, "loose.md")).toBe(false);
    }
    const threadless = runFsScope([], sources, null);
    expect(runFsCanRead(threadless, "outputs", "")).toBe(false);
    expect(runFsCanRead(threadless, "outputs", `${THREAD}/x.md`)).toBe(false);
  });

  it("leaves other volumes as they are", () => {
    expect(runFsCanRead(scope, "public-core", "channels/media/x")).toBe(true);
    expect(runFsCanRead(scope, "my-sync", "users/x")).toBe(true);
  });
});

describe("runFsCanWrite", () => {
  it("writes inside its own folders and where no conversation's folder is", () => {
    for (const path of [
      `${media}/new.png`,
      `${memory}/MEMORY.md`,
      memory,
      "dex/override.md",
      "charts/c.png",
    ]) {
      expect(runFsCanWrite(scope, "home", path)).toBe(true);
    }
    expect(runFsCanWrite(scope, "outputs", `${THREAD}/x.md`)).toBe(true);
    expect(runFsCanWrite(scope, "outputs", THREAD)).toBe(true);
  });

  it("refuses a folder that holds other conversations' folders, and their files", () => {
    for (const path of [
      "",
      "dex",
      "dex/conversations",
      "channels",
      "channels/media",
      "channels/media/whatsapp",
      `${otherMedia}/b.png`,
      `${otherMemory}/MEMORY.md`,
      "users/user_1/MEMORY.md",
    ]) {
      expect(runFsCanWrite(scope, "home", path)).toBe(false);
    }
    expect(runFsCanWrite(scope, "outputs", "")).toBe(false);
    expect(runFsCanWrite(scope, "uploads", `${OTHER_THREAD}/x`)).toBe(false);
  });
});
