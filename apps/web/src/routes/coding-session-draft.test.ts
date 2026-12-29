import { describe, expect, test } from "bun:test";
import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js";
import {
  type CodingSessionDraftInput,
  codingSessionDraft,
  codingSessionDraftCalls,
  listedToolName,
  readCreateDraftResult,
  readUpdateDraftResult,
} from "./coding-session-draft.ts";

const session: CodingSessionDraftInput = {
  editorV8: true,
  appToolName: "open_site_editor",
  runtime: "sandbox",
  threadId: "thread-1",
  branch: "dev-abc123",
  previewUrl: "https://handle-1.sandbox.example/some/path?x=1",
  devServerRunning: true,
  org: "acme",
  site: "store",
};

const text = (value: string, isError = false): CallToolResult => ({
  content: [{ type: "text", text: value }],
  ...(isError && { isError: true }),
});

describe("codingSessionDraft", () => {
  test("wires the thread's branch to the sandbox origin", () => {
    expect(codingSessionDraft(session)).toEqual({
      key: "thread-1::https://handle-1.sandbox.example",
      org: "acme",
      site: "store",
      draft: "dev-abc123",
      previewServerUrl: "https://handle-1.sandbox.example",
    });
  });

  test("is nothing outside the Editor v8 Site Editor", () => {
    expect(codingSessionDraft({ ...session, editorV8: false })).toBeNull();
    expect(
      codingSessionDraft({ ...session, appToolName: "render_report" }),
    ).toBeNull();
  });

  test("is nothing outside a coding session", () => {
    expect(codingSessionDraft({ ...session, runtime: "cms" })).toBeNull();
    expect(codingSessionDraft({ ...session, runtime: null })).toBeNull();
  });

  test("waits for a thread, a branch, a site and a running sandbox", () => {
    expect(codingSessionDraft({ ...session, threadId: null })).toBeNull();
    expect(codingSessionDraft({ ...session, branch: null })).toBeNull();
    expect(codingSessionDraft({ ...session, branch: "" })).toBeNull();
    expect(codingSessionDraft({ ...session, site: undefined })).toBeNull();
    expect(codingSessionDraft({ ...session, site: "" })).toBeNull();
    expect(
      codingSessionDraft({ ...session, devServerRunning: false }),
    ).toBeNull();
    expect(codingSessionDraft({ ...session, previewUrl: null })).toBeNull();
  });

  test("refuses a preview URL that is not http(s)", () => {
    expect(
      codingSessionDraft({ ...session, previewUrl: "not a url" }),
    ).toBeNull();
    expect(
      codingSessionDraft({ ...session, previewUrl: "javascript:alert(1)" }),
    ).toBeNull();
  });

  test("a new sandbox handle is a new key; a new path is not", () => {
    const first = codingSessionDraft(session);
    const samePod = codingSessionDraft({
      ...session,
      previewUrl: "https://handle-1.sandbox.example/other",
    });
    const newPod = codingSessionDraft({
      ...session,
      previewUrl: "https://handle-2.sandbox.example/",
    });
    expect(samePod?.key).toBe(first?.key);
    expect(newPod?.key).not.toBe(first?.key);
  });
});

describe("codingSessionDraftCalls", () => {
  test("creates the draft, then points its preview at the sandbox", () => {
    const target = codingSessionDraft(session);
    if (!target) throw new Error("expected a target");
    expect(codingSessionDraftCalls(target)).toEqual([
      {
        name: "create_draft",
        arguments: { org: "acme", site: "store", draft: "dev-abc123" },
      },
      {
        name: "update_draft",
        arguments: {
          org: "acme",
          site: "store",
          draft: "dev-abc123",
          previewServerUrl: "https://handle-1.sandbox.example",
        },
      },
    ]);
  });
});

describe("listedToolName", () => {
  test("finds a tool by its plain or namespaced name", () => {
    expect(listedToolName([{ name: "create_draft" }], "create_draft")).toBe(
      "create_draft",
    );
    expect(listedToolName([{ name: "update_draft" }], "create_draft")).toBe(
      null,
    );
    expect(listedToolName([], "create_draft")).toBeNull();
  });
});

describe("readCreateDraftResult", () => {
  test("a created or already existing draft is fine", () => {
    expect(readCreateDraftResult(text("{}"))).toEqual({ kind: "wired" });
    expect(readCreateDraftResult(text("Draft already exists", true))).toEqual({
      kind: "wired",
    });
  });

  test("a refusal is forbidden, anything else failed", () => {
    expect(readCreateDraftResult(text("403 Forbidden", true)).kind).toBe(
      "forbidden",
    );
    expect(readCreateDraftResult(text("boom", true))).toEqual({
      kind: "failed",
      message: "boom",
    });
    expect(readCreateDraftResult({ content: [], isError: true })).toEqual({
      kind: "failed",
      message: "create_draft failed",
    });
  });
});

describe("readUpdateDraftResult", () => {
  const origin = "https://handle-1.sandbox.example";

  test("names the missing editor permission as forbidden", () => {
    expect(
      readUpdateDraftResult(
        text("Missing permission editor:settings.write", true),
        origin,
      ).kind,
    ).toBe("forbidden");
  });

  test("accepts an answer that lists the sandbox among previewHosts", () => {
    expect(
      readUpdateDraftResult(
        {
          content: [],
          structuredContent: { previewHosts: ["handle-1.sandbox.example"] },
        },
        origin,
      ),
    ).toEqual({ kind: "wired" });
    expect(
      readUpdateDraftResult(
        text(JSON.stringify({ previewHosts: [`${origin}/`] })),
        origin,
      ),
    ).toEqual({ kind: "wired" });
  });

  test("fails an answer whose previewHosts leave the sandbox out", () => {
    expect(
      readUpdateDraftResult(
        { content: [], structuredContent: { previewHosts: ["other.example"] } },
        origin,
      ).kind,
    ).toBe("failed");
    expect(
      readUpdateDraftResult(
        { content: [], structuredContent: { previewHosts: [] } },
        origin,
      ).kind,
    ).toBe("failed");
  });

  test("accepts a success without previewHosts", () => {
    expect(readUpdateDraftResult(text("ok"), origin)).toEqual({
      kind: "wired",
    });
  });
});
