import { describe, expect, test } from "bun:test";
import { isOwnDraftThread } from "./own-draft-thread";

describe("isOwnDraftThread", () => {
  test("is the viewer's own chat", () => {
    expect(isOwnDraftThread({ created_by: "me" }, "me")).toBe(true);
    expect(isOwnDraftThread({ created_by: "other" }, "me")).toBe(false);
    expect(isOwnDraftThread({ created_by: "me" }, null)).toBe(false);
    expect(isOwnDraftThread(null, "me")).toBe(false);
  });

  test("is never a card's run, also one the viewer owns", () => {
    const metadata = {
      taskRunInstructions: "Work the card.",
      pinnedRef: "fix",
    };
    expect(isOwnDraftThread({ created_by: "me", metadata }, "me")).toBe(false);
  });
});
