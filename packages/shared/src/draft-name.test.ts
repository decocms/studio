import { expect, test } from "bun:test";
import { nextDraftName } from "./draft-name.ts";

test("nextDraftName is one above the highest number of that base", () => {
  expect(nextDraftName([], "Draft")).toBe("Draft 1");
  expect(nextDraftName(["Draft 2", "Draft 9", "Draft 10"], "Draft")).toBe(
    "Draft 11",
  );
});

test("nextDraftName skips renamed drafts and other bases", () => {
  expect(
    nextDraftName(["Black Friday", "Draft two", "Blog Draft 7"], "Draft"),
  ).toBe("Draft 1");
});
