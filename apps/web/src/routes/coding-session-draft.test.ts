import { describe, expect, test } from "bun:test";
import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js";
import {
  type CodingSessionDraftInput,
  codingSession,
  codingSessionClearCall,
  codingSessionDraftCalls,
  codingSessionServing,
  draftAddressCleared,
  readListedDrafts,
  recordedSandboxOrigins,
  staleSessionDrafts,
  codingSessionStopped,
  codingSessionWiring,
  listedToolName,
  readCreateDraftResult,
  readUpdateDraftResult,
} from "./coding-session-draft.ts";

const input: CodingSessionDraftInput = {
  editorV8: true,
  appToolName: "open_site_editor",
  runtime: "sandbox",
  threadId: "thread-1",
  branch: "dev-abc123",
  lifecycleBranch: "dev-abc123",
  previewUrl: "https://handle-1.sandbox.example/some/path?x=1",
  devServerRunning: true,
  userStopped: false,
  org: "acme",
  site: "store",
};

const text = (value: string, isError = false): CallToolResult => ({
  content: [{ type: "text", text: value }],
  ...(isError && { isError: true }),
});

const wiring = (over: Partial<CodingSessionDraftInput> = {}) => {
  const next = { ...input, ...over };
  return codingSessionWiring(codingSession(next), next);
};

describe("codingSession", () => {
  test("is the thread's branch as a draft", () => {
    expect(codingSession(input)).toEqual({
      sessionKey: "thread-1::dev-abc123",
      threadId: "thread-1",
      org: "acme",
      site: "store",
      draft: "dev-abc123",
    });
  });

  test("is nothing outside the Editor v8 Site Editor", () => {
    expect(codingSession({ ...input, editorV8: false })).toBeNull();
    expect(
      codingSession({ ...input, appToolName: "render_report" }),
    ).toBeNull();
  });

  test("is nothing once the thread is known not to be a coding session", () => {
    expect(codingSession({ ...input, runtime: "cms" })).toBeNull();
  });

  test("stays while the runtime is not known yet", () => {
    expect(codingSession({ ...input, runtime: null })?.draft).toBe(
      "dev-abc123",
    );
  });

  test("needs a thread, a site and a branch that names a draft", () => {
    expect(codingSession({ ...input, threadId: null })).toBeNull();
    expect(codingSession({ ...input, site: undefined })).toBeNull();
    expect(codingSession({ ...input, site: "" })).toBeNull();
    expect(codingSession({ ...input, branch: null })).toBeNull();
    expect(codingSession({ ...input, branch: "" })).toBeNull();
  });

  test("a thread-bound sandbox (`thread:` key) is not wired", () => {
    for (const branch of ["thread:thread-1", "thread:thread-1/conn_1"]) {
      expect(
        codingSession({ ...input, branch, lifecycleBranch: branch }),
      ).toBeNull();
    }
  });
});

describe("codingSessionWiring", () => {
  test("wires the session's draft to the sandbox origin", () => {
    expect(wiring()).toMatchObject({
      key: "thread-1::dev-abc123::https://handle-1.sandbox.example",
      draft: "dev-abc123",
      previewServerUrl: "https://handle-1.sandbox.example",
    });
  });

  test("waits for a known coding session and a running, unstopped sandbox", () => {
    expect(wiring({ runtime: null })).toBeNull();
    expect(wiring({ devServerRunning: false })).toBeNull();
    expect(wiring({ userStopped: true })).toBeNull();
    expect(wiring({ previewUrl: null })).toBeNull();
  });

  test("never wires another branch's sandbox (a thread switch in flight)", () => {
    expect(wiring({ lifecycleBranch: "dev-previous" })).toBeNull();
    expect(wiring({ lifecycleBranch: null })).toBeNull();
  });

  test("refuses a preview URL that is not http(s)", () => {
    expect(wiring({ previewUrl: "not a url" })).toBeNull();
    expect(wiring({ previewUrl: "javascript:alert(1)" })).toBeNull();
  });

  test("a new sandbox handle is a new key; a new path is not", () => {
    const first = wiring();
    expect(
      wiring({ previewUrl: "https://handle-1.sandbox.example/other" })?.key,
    ).toBe(first?.key);
    expect(
      wiring({ previewUrl: "https://handle-2.sandbox.example/" })?.key,
    ).not.toBe(first?.key);
  });
});

describe("codingSessionStopped", () => {
  test("only for the session's own sandbox, stopped by the person", () => {
    const session = codingSession(input);
    expect(codingSessionStopped(session, { ...input, userStopped: true })).toBe(
      true,
    );
    expect(codingSessionStopped(session, input)).toBe(false);
    expect(
      codingSessionStopped(session, {
        ...input,
        userStopped: true,
        lifecycleBranch: "dev-previous",
      }),
    ).toBe(false);
    expect(codingSessionStopped(null, { ...input, userStopped: true })).toBe(
      false,
    );
  });
});

describe("codingSessionDraftCalls", () => {
  test("creates the draft, then points its preview at the sandbox", () => {
    const target = wiring();
    if (!target) throw new Error("expected a wiring");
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
          trustHost: false,
        },
      },
    ]);
  });

  test("clearing sets the draft's preview to null", () => {
    const session = codingSession(input);
    if (!session) throw new Error("expected a session");
    expect(codingSessionClearCall(session)).toEqual({
      name: "update_draft",
      arguments: {
        org: "acme",
        site: "store",
        draft: "dev-abc123",
        previewServerUrl: null,
      },
    });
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
  test("names the missing editor permission as forbidden", () => {
    expect(
      readUpdateDraftResult(
        text("Missing permission editor:settings.write", true),
      ).kind,
    ).toBe("forbidden");
  });

  test("accepts an answer whose trusted hosts were written or already held", () => {
    for (const state of ["written", "unchanged", "open"]) {
      expect(
        readUpdateDraftResult({
          content: [],
          structuredContent: { previewHosts: { ok: true, state } },
        }),
      ).toEqual({ kind: "wired" });
    }
    expect(
      readUpdateDraftResult(
        text(JSON.stringify({ previewHosts: { ok: true, state: "written" } })),
      ),
    ).toEqual({ kind: "wired" });
  });

  test("fails an answer whose trusted hosts could not be written", () => {
    const outcome = readUpdateDraftResult({
      content: [],
      structuredContent: {
        previewHosts: { ok: false, error: "production moved, try again" },
      },
    });
    expect(outcome.kind).toBe("failed");
    expect(outcome.kind === "failed" && outcome.message).toContain(
      "production moved, try again",
    );
  });

  test("accepts a success without previewHosts", () => {
    expect(readUpdateDraftResult(text("ok"))).toEqual({ kind: "wired" });
  });
});

describe("an editor that rejects trustHost", () => {
  const rejected: CallToolResult = {
    isError: true,
    content: [
      {
        type: "text",
        text: 'Wrong arguments for update_draft: Unrecognized key: "trustHost" (invalid_arguments, HTTP 400)',
      },
    ],
    structuredContent: { status: 400, code: "invalid_arguments" },
  };

  test("update_draft's refusal is unsupported, never a retriable failure", () => {
    expect(readUpdateDraftResult(rejected).kind).toBe("unsupported");
    expect(
      readUpdateDraftResult({
        ...rejected,
        structuredContent: undefined,
      }).kind,
    ).toBe("unsupported");
  });

  test("create_draft's wrong arguments fail for good", () => {
    expect(readCreateDraftResult(rejected)).toMatchObject({
      kind: "failed",
      permanent: true,
    });
  });
});

describe("codingSessionServing", () => {
  test("only the session's own running, unstopped sandbox", () => {
    const session = codingSession(input);
    expect(codingSessionServing(session, input)).toBe(true);
    for (const over of [
      { devServerRunning: false },
      { userStopped: true },
      { lifecycleBranch: "dev-previous" },
    ]) {
      expect(codingSessionServing(session, { ...input, ...over })).toBe(false);
    }
    expect(codingSessionServing(null, input)).toBe(false);
  });
});

describe("stale coding-session drafts", () => {
  const metadata = {
    sandboxMap: {
      "user-1": {
        "dev-live": {
          "agent-sandbox": {
            sandboxHandle: "h1",
            previewUrl: "https://live.example/x",
          },
        },
        "dev-nourl": {
          "agent-sandbox": { sandboxHandle: "h2", previewUrl: null },
        },
      },
      "user-2": {
        "dev-mate": {
          "agent-sandbox": {
            sandboxHandle: "h3",
            previewUrl: "https://mate.example",
          },
        },
      },
    },
  };

  test("recorded origins are every user's, plus the open session's", () => {
    expect(
      [
        ...recordedSandboxOrigins(metadata, ["https://open.example/a", null]),
      ].sort(),
    ).toEqual([
      "https://live.example",
      "https://mate.example",
      "https://open.example",
    ]);
    expect(recordedSandboxOrigins(null).size).toBe(0);
    expect(recordedSandboxOrigins({ sandboxMap: "nope" }).size).toBe(0);
  });

  const mine = (name: string, previewServerUrl: unknown, over = {}) => ({
    name,
    createdBy: "user-1",
    trustHost: false,
    previewServerUrl,
    ...over,
  });
  const stale = (drafts: Parameters<typeof staleSessionDrafts>[0]["drafts"]) =>
    staleSessionDrafts({
      drafts,
      userId: "user-1",
      liveOrigins: recordedSandboxOrigins(metadata),
      activeDraft: "dev-open",
      limit: 2,
    });

  test("my coding-session drafts on an origin no sandbox has", () => {
    expect(stale([mine("dev-gone", "https://gone.example")])).toEqual([
      "dev-gone",
    ]);
  });

  test("never a live, unknown, foreign, trusted, address-less or open draft", () => {
    expect(
      stale([
        mine("dev-live", "https://live.example"),
        mine("dev-mate-origin", "https://mate.example"),
        mine("dev-theirs", "https://gone.example", { createdBy: "user-2" }),
        mine("pr", "https://gone.example", { trustHost: true }),
        mine("old-editor", "https://gone.example", { trustHost: undefined }),
        mine("dev-none", null),
        mine("dev-bad", "javascript:alert(1)"),
        mine("dev-open", "https://gone.example"),
      ]),
    ).toEqual([]);
  });

  test("at most `limit`", () => {
    expect(
      stale([
        mine("a", "https://a.example"),
        mine("b", "https://b.example"),
        mine("c", "https://c.example"),
      ]),
    ).toEqual(["a", "b"]);
  });

  test("reads list_drafts, structured or as text, and nothing else", () => {
    const body = { drafts: [{ name: "a" }, { nope: true }, null] };
    expect(readListedDrafts({ content: [], structuredContent: body })).toEqual([
      { name: "a" },
    ]);
    expect(
      readListedDrafts({
        content: [{ type: "text", text: JSON.stringify(body) }],
      }),
    ).toEqual([{ name: "a" }]);
    expect(readListedDrafts({ content: [], isError: true })).toEqual([]);
    expect(readListedDrafts({ content: [], structuredContent: {} })).toEqual(
      [],
    );
  });

  test("a listed draft without an address was cleared", () => {
    const drafts = [
      { name: "a", previewServerUrl: null },
      { name: "b", previewServerUrl: "https://b.example" },
    ];
    expect(draftAddressCleared(drafts, "a")).toBe(true);
    expect(draftAddressCleared(drafts, "b")).toBe(false);
    expect(draftAddressCleared(drafts, "missing")).toBe(false);
  });
});
