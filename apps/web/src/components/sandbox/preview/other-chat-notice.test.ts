import { describe, expect, test } from "bun:test";
import { isSeparateThreadSandbox } from "./other-chat-notice";

const codingChat = { id: "chat-thread", harness_id: "claude-code" };

const check = (
  chatThread: { id: string; harness_id?: string | null } | null,
  panelThreadId: string | null = "draft-thread",
  followProject = false,
) => isSeparateThreadSandbox({ chatThread, panelThreadId, followProject });

describe("isSeparateThreadSandbox", () => {
  test("a coding chat on another thread", () => {
    expect(check(codingChat)).toBe(true);
    expect(check({ ...codingChat, harness_id: "codex" })).toBe(true);
  });

  test("the chat already moves onto the panel's thread", () => {
    expect(check(codingChat, "draft-thread", true)).toBe(false);
  });

  test("a chat without a sandbox of its own", () => {
    expect(check({ ...codingChat, harness_id: "decopilot" })).toBe(false);
    expect(check({ ...codingChat, harness_id: null })).toBe(false);
    expect(check({ id: "chat-thread" })).toBe(false);
  });

  test("the panel shows the chat's own thread", () => {
    expect(check(codingChat, "chat-thread")).toBe(false);
  });

  test("no chat thread or no panel thread yet", () => {
    expect(check(null)).toBe(false);
    expect(check(codingChat, null)).toBe(false);
  });
});
