import { describe, expect, test } from "bun:test";
import { siteEditorDraftName } from "./site-editor-draft";

describe("siteEditorDraftName", () => {
  test("a session branch is its draft's name", () => {
    expect(siteEditorDraftName("dev-abc123")).toBe("dev-abc123");
    expect(siteEditorDraftName(" feature/hero ")).toBe("feature/hero");
  });

  test("a thread-bound sandbox has none, as key or as derived ref", () => {
    for (const branch of [
      "thread:thrd_1",
      "thread:thrd_1/conn_1",
      "sandbox/thread-thrd_1-conn_1",
      "sandbox-thread-thrd_1-conn_1",
    ]) {
      expect(siteEditorDraftName(branch)).toBeNull();
    }
  });

  test("no branch, no draft", () => {
    for (const branch of [null, undefined, "", "   "]) {
      expect(siteEditorDraftName(branch)).toBeNull();
    }
  });
});
