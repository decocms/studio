import { describe, expect, it } from "bun:test";
import { isEditorV8Project } from "./editor-v8";

describe("isEditorV8Project", () => {
  it("follows the Blocks v8 site switch", () => {
    expect(isEditorV8Project({ blocksV8: true })).toBe(true);
    expect(isEditorV8Project({ blocksV8: true, editorV8: true })).toBe(true);
  });

  it("ignores the legacy editorV8 key", () => {
    expect(isEditorV8Project({ editorV8: true })).toBe(false);
    expect(isEditorV8Project({ blocksV8: false, editorV8: true })).toBe(false);
  });

  it("is off with no project or a non-true value", () => {
    expect(isEditorV8Project(null)).toBe(false);
    expect(isEditorV8Project(undefined)).toBe(false);
    expect(isEditorV8Project({ blocksV8: "true" })).toBe(false);
  });
});
