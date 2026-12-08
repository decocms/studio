import { describe, expect, test } from "bun:test";
import { threadOf, threadRootId } from "./threads.ts";

describe("threadRootId", () => {
  test("Google Chat names the first message after the thread twice", () => {
    expect(threadRootId("spaces/S/threads/AbC-1_x")).toBe(
      "spaces/S/messages/AbC-1_x.AbC-1_x",
    );
  });

  test("Slack and Discord give the thread its first message's id", () => {
    expect(threadRootId("C01/1795460765.489349")).toBe("C01/1795460765.489349");
    expect(threadRootId("1570163067646382112")).toBe("1570163067646382112");
  });
});

describe("threadOf", () => {
  test("a message with a thread id belongs to that thread", () => {
    expect(
      threadOf({
        thread_id: "spaces/S/threads/t",
        conversation_id: "spaces/S",
      }),
    ).toBe("spaces/S/threads/t");
  });

  test("a message without one belongs to none", () => {
    expect(threadOf({ thread_id: null, conversation_id: "C01" })).toBeNull();
    expect(threadOf({ thread_id: "", conversation_id: "C01" })).toBeNull();
  });

  test("a thread that is the conversation itself is no thread within it", () => {
    expect(threadOf({ thread_id: "123", conversation_id: "123" })).toBeNull();
  });
});
