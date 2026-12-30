import { setupComponentTest } from "../../test/setup";
setupComponentTest();
import { afterEach, beforeEach, describe, expect, spyOn, test } from "bun:test";
import { renderHook, waitFor } from "@testing-library/react";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import {
  CallToolRequestSchema,
  type CallToolResult,
  ListToolsRequestSchema,
} from "@modelcontextprotocol/sdk/types.js";
import { toast } from "sonner";
import type { CodingSessionDraftInput } from "./coding-session-draft.ts";
import { createCodingSessionDraftStore } from "./coding-session-draft-store.ts";
import { useCodingSessionDraftWith } from "./use-coding-session-draft.ts";

/**
 * A local stand-in for the deco Editor's MCP server: the two draft tools,
 * recording every call. `answer` decides each `update_draft` reply.
 */
function editorFixture() {
  const calls: { name: string; arguments: Record<string, unknown> }[] = [];
  const fixture = {
    calls,
    answer: (): CallToolResult => ({
      content: [{ type: "text", text: "{}" }],
      structuredContent: { previewHosts: { ok: true, state: "trusted" } },
    }),
  };
  const server = new Server(
    { name: "editor-fixture", version: "0.0.0" },
    { capabilities: { tools: {} } },
  );
  server.setRequestHandler(ListToolsRequestSchema, async () => ({
    tools: ["create_draft", "update_draft"].map((name) => ({
      name,
      inputSchema: { type: "object" as const },
    })),
  }));
  server.setRequestHandler(CallToolRequestSchema, async (request) => {
    calls.push({
      name: request.params.name,
      arguments: request.params.arguments ?? {},
    });
    if (request.params.name === "create_draft") {
      return { content: [{ type: "text", text: "{}" }] };
    }
    return fixture.answer();
  });
  return { fixture, server };
}

const MESSAGES = {
  forbidden: "forbidden",
  unsupported: "unsupported",
  failed: "failed",
};

const base: CodingSessionDraftInput = {
  editorV8: true,
  appToolName: "open_site_editor",
  runtime: "sandbox",
  threadId: "thread-a",
  branch: "dev-a",
  lifecycleBranch: "dev-a",
  previewUrl: "https://sandbox-a.example/",
  devServerRunning: true,
  userStopped: false,
  org: "acme",
  site: "store",
};

const TOOLS = [{ name: "create_draft" }, { name: "update_draft" }];

let client: Client;
let editor: ReturnType<typeof editorFixture>;
let toasts: ReturnType<typeof spyOn>;

beforeEach(async () => {
  editor = editorFixture();
  client = new Client({ name: "studio-test", version: "0.0.0" });
  const [clientTransport, serverTransport] =
    InMemoryTransport.createLinkedPair();
  await Promise.all([
    editor.server.connect(serverTransport),
    client.connect(clientTransport),
  ]);
  toasts = spyOn(toast, "warning");
});

afterEach(async () => {
  toasts.mockRestore();
  await client.close();
  await editor.server.close();
});

function renderDraft(input: CodingSessionDraftInput) {
  const store = createCodingSessionDraftStore({
    maxEntries: 10,
    retry: { minTimeout: 0, maxTimeout: 1, jitter: 0 },
  });
  return renderHook(
    (props: { input: CodingSessionDraftInput }) =>
      useCodingSessionDraftWith({
        store,
        client,
        tools: TOOLS,
        input: props.input,
        messages: MESSAGES,
      }),
    { initialProps: { input } },
  );
}

const updates = () =>
  editor.fixture.calls.filter((call) => call.name === "update_draft");

describe("useCodingSessionDraftWith", () => {
  test("wires the session's draft to its sandbox, then names it", async () => {
    const { result } = renderDraft(base);
    expect(result.current).toBeUndefined();
    await waitFor(() => expect(result.current).toBe("dev-a"));
    expect(editor.fixture.calls).toEqual([
      {
        name: "create_draft",
        arguments: { org: "acme", site: "store", draft: "dev-a" },
      },
      {
        name: "update_draft",
        arguments: {
          org: "acme",
          site: "store",
          draft: "dev-a",
          previewServerUrl: "https://sandbox-a.example",
          trustHost: false,
        },
      },
    ]);
  });

  // Right after a thread switch the sandbox lifecycle still answers for the
  // previous thread (a keyed context publishes in a layout effect).
  test("a thread switch never wires the new draft to the old sandbox", async () => {
    const { result, rerender } = renderDraft(base);
    await waitFor(() => expect(result.current).toBe("dev-a"));

    rerender({
      input: { ...base, threadId: "thread-b", branch: "dev-b" },
    });
    expect(result.current).toBeUndefined();
    rerender({
      input: {
        ...base,
        threadId: "thread-b",
        branch: "dev-b",
        lifecycleBranch: "dev-b",
        previewUrl: "https://sandbox-b.example/",
      },
    });
    await waitFor(() => expect(result.current).toBe("dev-b"));
    expect(updates().map((call) => call.arguments)).toEqual([
      expect.objectContaining({
        draft: "dev-a",
        previewServerUrl: "https://sandbox-a.example",
      }),
      expect.objectContaining({
        draft: "dev-b",
        previewServerUrl: "https://sandbox-b.example",
      }),
    ]);
  });

  test("keeps the draft while the dev server restarts or the runtime reloads", async () => {
    const { result, rerender } = renderDraft(base);
    await waitFor(() => expect(result.current).toBe("dev-a"));
    for (const input of [
      { ...base, devServerRunning: false },
      { ...base, devServerRunning: false, previewUrl: null },
      { ...base, runtime: null },
    ]) {
      rerender({ input });
      expect(result.current).toBe("dev-a");
    }
    rerender({ input: base });
    expect(result.current).toBe("dev-a");
  });

  // A sandbox reaped and booted again may come back on the same origin, with
  // the draft's address cleared meanwhile: serving again wires again.
  test("wires again when the sandbox serves again on the same origin", async () => {
    const { result, rerender } = renderDraft(base);
    await waitFor(() => expect(updates()).toHaveLength(1));
    rerender({ input: { ...base, devServerRunning: false } });
    rerender({ input: base });
    await waitFor(() => expect(updates()).toHaveLength(2));
    expect(updates()[1]?.arguments).toMatchObject({
      draft: "dev-a",
      previewServerUrl: "https://sandbox-a.example",
    });
    expect(result.current).toBe("dev-a");
    // Staying up wires nothing more.
    rerender({ input: { ...base } });
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(updates()).toHaveLength(2);
  });

  test("drops the draft once the thread is known not to be a coding session", async () => {
    const { result, rerender } = renderDraft(base);
    await waitFor(() => expect(result.current).toBe("dev-a"));
    rerender({ input: { ...base, runtime: "cms" } });
    expect(result.current).toBeUndefined();
  });

  test("clears the draft's preview when the person stops the sandbox", async () => {
    const { result, rerender } = renderDraft(base);
    await waitFor(() => expect(result.current).toBe("dev-a"));
    rerender({
      input: { ...base, devServerRunning: false, userStopped: true },
    });
    await waitFor(() => expect(updates()).toHaveLength(2));
    expect(updates()[1]?.arguments).toEqual({
      org: "acme",
      site: "store",
      draft: "dev-a",
      previewServerUrl: null,
    });
    rerender({ input: base });
    await waitFor(() => expect(updates()).toHaveLength(3));
    expect(updates()[2]?.arguments.previewServerUrl).toBe(
      "https://sandbox-a.example",
    );
  });

  test("retries a host write that failed, then wires", async () => {
    let replies = 0;
    editor.fixture.answer = () =>
      replies++ === 0
        ? {
            content: [],
            structuredContent: { previewHosts: { ok: false, error: "busy" } },
          }
        : { content: [], structuredContent: { previewHosts: { ok: true } } };
    const { result } = renderDraft(base);
    await waitFor(() => expect(result.current).toBe("dev-a"));
    expect(updates()).toHaveLength(2);
    expect(toasts).not.toHaveBeenCalled();
  });

  test("a refusal is told once per thread, even when the sandbox is replaced", async () => {
    editor.fixture.answer = () => ({
      isError: true,
      content: [
        {
          type: "text",
          text: "You do not have editor:settings.write on this site.",
        },
      ],
    });
    const { result, rerender } = renderDraft(base);
    await waitFor(() => expect(toasts).toHaveBeenCalledTimes(1));
    expect(toasts).toHaveBeenCalledWith("forbidden");
    rerender({
      input: { ...base, previewUrl: "https://sandbox-a2.example/" },
    });
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(updates()).toHaveLength(1);
    expect(toasts).toHaveBeenCalledTimes(1);
    expect(result.current).toBeUndefined();
  });

  test("announces nothing after the Site Editor closed", async () => {
    editor.fixture.answer = () => ({
      isError: true,
      content: [{ type: "text", text: "403 forbidden" }],
    });
    // The wiring starts on a microtask, so the editor answers after this.
    renderDraft(base).unmount();
    await waitFor(() => expect(updates()).toHaveLength(1));
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(toasts).not.toHaveBeenCalled();
  });

  // An editor deployed before `trustHost` rejects the unknown key (its
  // arguments are a strict object). Studio must not retry without it: that
  // call would publish the sandbox's host.
  test("an editor without trustHost: no call without it, one toast", async () => {
    editor.fixture.answer = () => ({
      isError: true,
      content: [
        {
          type: "text",
          text: 'Wrong arguments for update_draft: Unrecognized key: "trustHost" (invalid_arguments, HTTP 400)',
        },
      ],
      structuredContent: { status: 400, code: "invalid_arguments" },
    });
    const { result } = renderDraft(base);
    await waitFor(() => expect(toasts).toHaveBeenCalledTimes(1));
    expect(toasts).toHaveBeenCalledWith("unsupported");
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(updates()).toHaveLength(1);
    expect(updates().every((call) => call.arguments.trustHost === false)).toBe(
      true,
    );
    expect(result.current).toBeUndefined();
  });
});
