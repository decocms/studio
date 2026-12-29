import { describe, expect, test } from "bun:test";
import { siteEditorSessionInstructions } from "./site-editor-session";

describe("siteEditorSessionInstructions", () => {
  const text = siteEditorSessionInstructions("dev-abc123");

  test("names the session's draft in the schema push", () => {
    expect(text).toContain("its draft `dev-abc123`");
    expect(text).toContain("npx deco schema push --draft dev-abc123");
  });

  test("keeps the sandbox's dev server the one the preview shows", () => {
    expect(text).toContain("The sandbox runs the site's dev server itself");
    expect(text).toContain("Do not start another dev server from your shell.");
  });

  test("says what the autosave does to the branch, and only to it", () => {
    expect(text).toContain(
      '"chore(daemon): checkpoint work in progress" commits, pushed to `dev-abc123` only',
    );
    expect(text).toContain("never to main, no pull request, nothing published");
    expect(text).toContain("do not revert those commits");
  });

  test("never renders an empty or missing branch", () => {
    for (const branch of [undefined, null, "", "  "]) {
      const missing = siteEditorSessionInstructions(branch);
      expect(missing).toContain("npx deco schema push --draft <branch>");
      expect(missing).not.toContain("undefined");
      expect(missing).not.toContain("null");
    }
  });
});
