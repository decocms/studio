import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import {
  CallToolRequestSchema,
  type CallToolResult,
  ListToolsRequestSchema,
} from "@modelcontextprotocol/sdk/types.js";
import {
  clearCodingSessionDraft,
  type CodingSessionDraftTarget,
  codingSessionDraftTarget,
  type OpenOwnerEditor,
} from "./coding-session-draft-cleanup";
import {
  clearStoppedSandboxDraft,
  threadSessionDraftTarget,
} from "./coding-session-draft-hooks";
import {
  createSweepMemory,
  nextProbes,
  type SweepProject,
  sweepCandidates,
  sweepCodingSessionDrafts,
} from "./coding-session-draft-sweep";

const SANDBOX = "https://sandbox-1.sandbox.example";
const FAST = { minTimeout: 0, maxTimeout: 1 };

const projectMetadata = (previewUrl: string | null = `${SANDBOX}/`) => ({
  editorV8: true,
  siteSlug: "store",
  sandboxMap: {
    user_1: {
      "dev-abc123": {
        "agent-sandbox": { sandboxHandle: "handle-1", previewUrl },
      },
    },
  },
});

const target: CodingSessionDraftTarget = {
  organizationId: "org_1",
  orgSlug: "acme",
  ownerId: "user_1",
  site: "store",
  draft: "dev-abc123",
  origin: SANDBOX,
};

/**
 * A local stand-in for the deco Editor's MCP server: the drafts' preview
 * addresses, every call it got, and a way to fail.
 */
function editorFixture() {
  const state = {
    drafts: new Map<string, string | null>([["dev-abc123", SANDBOX]]),
    calls: [] as { name: string; arguments: Record<string, unknown> }[],
    fail: null as null | ((name: string) => CallToolResult | "throw" | null),
  };
  const server = new Server(
    { name: "editor-fixture", version: "0.0.0" },
    { capabilities: { tools: {} } },
  );
  server.setRequestHandler(ListToolsRequestSchema, async () => ({
    tools: ["get_draft", "update_draft"].map((name) => ({
      name,
      inputSchema: { type: "object" as const },
    })),
  }));
  server.setRequestHandler(CallToolRequestSchema, async (request) => {
    const { name } = request.params;
    const args = request.params.arguments ?? {};
    state.calls.push({ name, arguments: args });
    const failed = state.fail?.(name);
    if (failed === "throw") throw new Error("editor unreachable");
    if (failed) return failed;
    const draft = String(args.draft);
    if (!state.drafts.has(draft)) {
      return {
        isError: true,
        content: [{ type: "text", text: "Draft not found" }],
        structuredContent: { status: 404, code: "draft_not_found" },
      };
    }
    if (name === "update_draft") {
      state.drafts.set(draft, (args.previewServerUrl as string | null) ?? null);
      return { content: [{ type: "text", text: "{}" }], structuredContent: {} };
    }
    const url = state.drafts.get(draft);
    const body = { name: draft, ...(url ? { previewServerUrl: url } : {}) };
    return {
      content: [{ type: "text", text: JSON.stringify(body) }],
      structuredContent: body,
    };
  });
  return { state, server };
}

let editor: ReturnType<typeof editorFixture>;
let client: Client;
let closes: number;
const opened: CodingSessionDraftTarget[] = [];
const openEditor: OpenOwnerEditor = async (t) => {
  opened.push(t);
  return {
    client,
    close: async () => {
      closes++;
    },
  };
};
const noEditor: OpenOwnerEditor = async () => null;

beforeEach(async () => {
  editor = editorFixture();
  client = new Client({ name: "studio-test", version: "0.0.0" });
  const [a, b] = InMemoryTransport.createLinkedPair();
  await Promise.all([editor.server.connect(b), client.connect(a)]);
  closes = 0;
  opened.length = 0;
});

afterEach(async () => {
  await client.close();
  await editor.server.close();
});

const updates = () =>
  editor.state.calls.filter((call) => call.name === "update_draft");

describe("codingSessionDraftTarget", () => {
  const input = {
    organizationId: "org_1",
    orgSlug: "acme",
    ownerId: "user_1",
    branch: "dev-abc123",
    projectMetadata: projectMetadata(),
    previewUrl: `${SANDBOX}/some/path`,
  };

  test("the sandbox's origin, on the branch's draft of the project's site", () => {
    expect(codingSessionDraftTarget(input)).toEqual(target);
  });

  test("nothing outside Editor v8, without a site, a draft name or a preview", () => {
    for (const over of [
      { projectMetadata: { ...projectMetadata(), editorV8: false } },
      { projectMetadata: { editorV8: true } },
      { branch: "thread:thrd_1/conn_1" },
      { branch: null },
      { previewUrl: null },
      { previewUrl: "javascript:alert(1)" },
      { orgSlug: "" },
    ]) {
      expect(codingSessionDraftTarget({ ...input, ...over })).toBeNull();
    }
  });
});

describe("clearCodingSessionDraft", () => {
  test("clears the draft that points at the sandbox, as its owner", async () => {
    expect(await clearCodingSessionDraft(target, openEditor, FAST)).toBe(
      "cleared",
    );
    expect(opened).toEqual([target]);
    expect(updates().map((call) => call.arguments)).toEqual([
      {
        org: "acme",
        site: "store",
        draft: "dev-abc123",
        previewServerUrl: null,
      },
    ]);
    expect(closes).toBe(1);
  });

  test("leaves a newer session's address alone", async () => {
    editor.state.drafts.set("dev-abc123", "https://sandbox-2.sandbox.example");
    expect(await clearCodingSessionDraft(target, openEditor, FAST)).toBe(
      "not-ours",
    );
    editor.state.drafts.set("dev-abc123", null);
    expect(await clearCodingSessionDraft(target, openEditor, FAST)).toBe(
      "not-ours",
    );
    expect(updates()).toHaveLength(0);
  });

  test("is idempotent: a second clear finds nothing to clear", async () => {
    await clearCodingSessionDraft(target, openEditor, FAST);
    expect(await clearCodingSessionDraft(target, openEditor, FAST)).toBe(
      "not-ours",
    );
    expect(updates()).toHaveLength(1);
  });

  test("a draft that is gone is nothing to clear", async () => {
    editor.state.drafts.clear();
    expect(await clearCodingSessionDraft(target, openEditor, FAST)).toBe(
      "no-draft",
    );
    expect(updates()).toHaveLength(0);
  });

  test("without the editor connection, nothing is called", async () => {
    expect(await clearCodingSessionDraft(target, noEditor, FAST)).toBe(
      "no-editor",
    );
    expect(editor.state.calls).toHaveLength(0);
  });

  test("retries a transient failure a bounded number of times, then gives up without throwing", async () => {
    editor.state.fail = (name) => (name === "get_draft" ? "throw" : null);
    expect(await clearCodingSessionDraft(target, openEditor, FAST)).toBe(
      "failed",
    );
    expect(editor.state.calls).toHaveLength(3);
    expect(closes).toBe(1);
  });

  test("a 503 is retried, then cleared", async () => {
    let first = true;
    editor.state.fail = (name) => {
      if (name !== "update_draft" || !first) return null;
      first = false;
      return {
        isError: true,
        content: [{ type: "text", text: "busy" }],
        structuredContent: { status: 503, code: "unavailable" },
      };
    };
    expect(await clearCodingSessionDraft(target, openEditor, FAST)).toBe(
      "cleared",
    );
    expect(editor.state.drafts.get("dev-abc123")).toBeNull();
  });

  test("a refusal is not retried", async () => {
    editor.state.fail = (name) =>
      name === "update_draft"
        ? {
            isError: true,
            content: [
              {
                type: "text",
                text: "You do not have editor:settings.write on this site.",
              },
            ],
            structuredContent: { status: 403, code: "forbidden" },
          }
        : null;
    expect(await clearCodingSessionDraft(target, openEditor, FAST)).toBe(
      "refused",
    );
    expect(updates()).toHaveLength(1);
  });

  test("an editor that cannot be opened fails without throwing", async () => {
    const broken: OpenOwnerEditor = async () => {
      throw new Error("key mint failed");
    };
    expect(await clearCodingSessionDraft(target, broken, FAST)).toBe("failed");
  });
});

describe("stop and delete", () => {
  const organization = { id: "org_1", slug: "acme", name: "Acme" };

  test("a stopped sandbox clears its draft", async () => {
    await clearStoppedSandboxDraft(
      { db: undefined as never, organization },
      {
        projectMetadata: projectMetadata(),
        ownerId: "user_1",
        branch: "dev-abc123",
        previewUrl: `${SANDBOX}/`,
      },
      openEditor,
    );
    expect(updates()).toHaveLength(1);
  });

  test("a failing editor never fails the stop", async () => {
    editor.state.fail = () => "throw";
    const broken: OpenOwnerEditor = async () => {
      throw new Error("down");
    };
    await expect(
      clearStoppedSandboxDraft(
        { db: undefined as never, organization },
        {
          projectMetadata: projectMetadata(),
          ownerId: "user_1",
          branch: "dev-abc123",
          previewUrl: `${SANDBOX}/`,
        },
        broken,
      ),
    ).resolves.toBeUndefined();
  });

  const thread = {
    id: "thrd_1",
    organization_id: "org_1",
    virtual_mcp_id: "vmcp_1",
    branch: "dev-abc123",
    created_by: "user_1",
    metadata: { runtime: "sandbox" },
  } as const;
  const project = { organization_id: "org_1", metadata: projectMetadata() };

  test("a deleted coding session's draft is cleared", async () => {
    const found = threadSessionDraftTarget({ organization, thread, project });
    expect(found).toEqual(target);
    if (!found) throw new Error("expected a target");
    expect(await clearCodingSessionDraft(found, openEditor, FAST)).toBe(
      "cleared",
    );
  });

  test("only a coding session's own, recorded sandbox", () => {
    for (const args of [
      { thread: { ...thread, metadata: { runtime: "cms" as const } } },
      { thread: { ...thread, branch: null } },
      { thread: { ...thread, created_by: "user_2" } },
      { project: { ...project, organization_id: "org_2" } },
      { project: null },
      { organization: { ...organization, slug: null } },
    ]) {
      expect(
        threadSessionDraftTarget({ organization, thread, project, ...args }),
      ).toBeNull();
    }
  });
});

describe("the reap sweep", () => {
  const projects: SweepProject[] = [
    { organizationId: "org_1", orgSlug: "acme", metadata: projectMetadata() },
    {
      organizationId: "org_1",
      orgSlug: "acme",
      metadata: { ...projectMetadata(), editorV8: false },
    },
  ];

  test("finds the sandboxes of Editor v8 projects only", () => {
    expect(sweepCandidates(projects)).toEqual([{ handle: "handle-1", target }]);
  });

  test("a reaped sandbox's draft is cleared once", async () => {
    const memory = createSweepMemory();
    const run = () =>
      sweepCodingSessionDrafts({
        projects: async () => projects,
        alive: async () => false,
        openEditor,
        memory,
        clearOptions: FAST,
      });
    expect(await run()).toEqual({ probed: 1, gone: 1, cleared: 1, failed: 0 });
    expect(await run()).toEqual({ probed: 0, gone: 0, cleared: 0, failed: 0 });
    expect(updates()).toHaveLength(1);
  });

  test("a live sandbox is left, and probed again only after a while", async () => {
    const memory = createSweepMemory();
    const run = (now: number) =>
      sweepCodingSessionDrafts({
        projects: async () => projects,
        alive: async () => true,
        openEditor,
        memory,
        now,
        recheckMs: 1000,
      });
    expect((await run(0)).probed).toBe(1);
    expect((await run(500)).probed).toBe(0);
    expect((await run(1500)).probed).toBe(1);
    expect(editor.state.calls).toHaveLength(0);
  });

  test("a provider that fails to answer counts as alive", async () => {
    const outcome = await sweepCodingSessionDrafts({
      projects: async () => projects,
      alive: async () => {
        throw new Error("provider down");
      },
      openEditor,
      memory: createSweepMemory(),
    });
    expect(outcome.gone).toBe(0);
    expect(editor.state.calls).toHaveLength(0);
  });

  test("a failed clear is tried again on the next run", async () => {
    const memory = createSweepMemory();
    editor.state.fail = () => "throw";
    const run = () =>
      sweepCodingSessionDrafts({
        projects: async () => projects,
        alive: async () => false,
        openEditor,
        memory,
        clearOptions: { ...FAST, maxAttempts: 1 },
      });
    expect((await run()).failed).toBe(1);
    editor.state.fail = null;
    expect((await run()).cleared).toBe(1);
  });

  test("without the editor, the sandbox is settled and nothing is called", async () => {
    const memory = createSweepMemory();
    await sweepCodingSessionDrafts({
      projects: async () => projects,
      alive: async () => false,
      openEditor: noEditor,
      memory,
    });
    expect(memory.settled.has("handle-1")).toBe(true);
    expect(editor.state.calls).toHaveLength(0);
  });

  test("probes the never-seen first, at most `limit` a run", () => {
    const candidate = (handle: string) => ({ handle, target });
    const memory = createSweepMemory();
    memory.checkedAt.set("old", 0);
    memory.settled.add("done");
    expect(
      nextProbes(
        [
          candidate("old"),
          candidate("done"),
          candidate("new"),
          candidate("new"),
        ],
        memory,
        10_000,
        5,
        1000,
      ).map((c) => c.handle),
    ).toEqual(["new", "old"]);
    expect(
      nextProbes([candidate("a"), candidate("b")], memory, 0, 1, 1000),
    ).toHaveLength(1);
  });
});
