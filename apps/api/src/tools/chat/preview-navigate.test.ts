import { describe, expect, it } from "bun:test";
import { TASK_RUN_INSTRUCTIONS_KEY } from "@/harnesses/claude-code-env";
import { NO_PREVIEW_REASON, PREVIEW_NAVIGATE } from "./preview-navigate";
import { chatToolContext } from "./test-helpers";

type Agent = { metadata: Record<string, unknown> | null } | null;

/** A run on `thrd_1`, whose agent is `agent`. */
const runContext = (agent: Agent, extra: Record<string, unknown> = {}) => {
  const base = chatToolContext();
  return chatToolContext({
    metadata: { threadId: "thrd_1" },
    storage: {
      ...base.storage,
      virtualMcps: { findById: async () => agent },
    },
    ...extra,
  });
};

const withRepository: Agent = {
  metadata: { repository: { url: "https://example.com/acme/web.git" } },
};

describe("preview_navigate", () => {
  it("shows the page when the chat's agent has a repository", async () => {
    const result = await PREVIEW_NAVIGATE.handler(
      { path: "/products" },
      runContext(withRepository),
    );
    expect(result).toEqual({ shown: true });
    expect(PREVIEW_NAVIGATE.modelSummary?.(result)).toBe(
      "The user's preview is now on that page.",
    );
  });

  // Told the preview was on the page, such a run reported its change as
  // visible to a person looking at another chat's preview.
  it("says the chat has no preview when its agent has no repository", async () => {
    for (const agent of [
      { metadata: null },
      { metadata: {} },
      { metadata: { repository: null } },
      { metadata: { repository: { url: "" } } },
    ]) {
      const result = await PREVIEW_NAVIGATE.handler(
        { path: "/products" },
        runContext(agent),
      );
      expect(result).toEqual({ shown: false, reason: NO_PREVIEW_REASON });
      expect(PREVIEW_NAVIGATE.modelSummary?.(result)).toBe(NO_PREVIEW_REASON);
    }
  });

  it("says a built-in automation's run on a card has no preview", async () => {
    const shown = async (isBuiltinRun: () => Promise<boolean>) => {
      const ctx = runContext(withRepository);
      const result = await PREVIEW_NAVIGATE.handler(
        { path: "/products" },
        chatToolContext({
          ...ctx,
          storage: {
            ...ctx.storage,
            threads: {
              get: async (id: string) => ({
                id,
                virtual_mcp_id: "vmcp_1",
                metadata: { [TASK_RUN_INSTRUCTIONS_KEY]: "Work the card." },
              }),
            },
            taskBoard: { isBuiltinRun },
          },
        }),
      );
      return result.shown;
    };
    expect(await shown(async () => true)).toBe(false);
    expect(await shown(async () => false)).toBe(true);
    expect(
      await shown(async () => {
        throw new Error("storage down");
      }),
    ).toBe(true);
  });

  it("reads the thread a run key is bound to before the request's own", async () => {
    const seen: string[] = [];
    const base = chatToolContext();
    const ctx = chatToolContext({
      auth: { user: { id: "user_1" }, boundThreadId: "thrd_1" },
      metadata: { threadId: "thrd_other" },
      storage: {
        ...base.storage,
        threads: {
          get: async (id: string) => {
            seen.push(id);
            return { id, virtual_mcp_id: "vmcp_1" };
          },
        },
        virtualMcps: { findById: async () => ({ metadata: {} }) },
      },
    });
    const result = await PREVIEW_NAVIGATE.handler({ path: "/" }, ctx);
    expect(seen).toEqual(["thrd_1"]);
    expect(result.shown).toBe(false);
  });

  // Nothing here proves there is no preview, so the answer stays what it was.
  it("keeps answering shown when the chat cannot be identified", async () => {
    const unknown = [
      chatToolContext(),
      chatToolContext({ metadata: { threadId: "thrd_missing" } }),
      runContext(null),
      runContext(withRepository, {
        storage: {
          ...chatToolContext().storage,
          virtualMcps: {
            findById: async () => {
              throw new Error("storage down");
            },
          },
        },
      }),
    ];
    for (const ctx of unknown) {
      expect(await PREVIEW_NAVIGATE.handler({ path: "/" }, ctx)).toEqual({
        shown: true,
      });
    }
  });

  it("rejects a path that leaves the dev server", () => {
    for (const path of ["//evil.example", "https://evil.example", "products"]) {
      expect(PREVIEW_NAVIGATE.inputSchema.safeParse({ path }).success).toBe(
        false,
      );
    }
  });
});
