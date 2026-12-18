import { describe, expect, test } from "bun:test";
import type { StudioContext } from "@/core/studio-context";
import { sandboxChatHarness } from "./sandbox-only-chats";

function ctx(opts: {
  codexFlag?: boolean;
  keys?: string[];
  linkedChatGpt?: string[];
  linkedClaude?: string[];
  linkedCopilot?: string[];
  /** Members who shared their Copilot plan with the org. */
  sharedCopilot?: string[];
}): StudioContext {
  const plan = (linked: string[] | undefined) => ({
    findLiveToken: async (userId: string) =>
      linked?.includes(userId) ? "token_example" : null,
  });
  return {
    storage: {
      organizationSettings: {
        get: async () => ({
          flags:
            opts.codexFlag === undefined
              ? {}
              : { chat_harness_codex: opts.codexFlag },
        }),
      },
      aiProviderKeys: {
        list: async () =>
          (opts.keys ?? []).map((providerId) => ({ providerId })),
      },
      codexSubscriptions: plan(opts.linkedChatGpt),
      claudeSubscriptions: plan(opts.linkedClaude),
      githubCopilotSubscriptions: plan(
        // A shared plan is its holder's own linked plan.
        [...(opts.linkedCopilot ?? []), ...(opts.sharedCopilot ?? [])],
      ),
      orgSharedPlans: {
        list: async () =>
          (opts.sharedCopilot ?? []).map((userId) => ({
            userId,
            userName: null,
            providerId: "github-copilot",
          })),
      },
    },
  } as unknown as StudioContext;
}

describe("sandboxChatHarness", () => {
  test("keeps an org Responses API key on Claude Code while the org has not turned Codex on", async () => {
    expect(
      await sandboxChatHarness(
        ctx({ keys: ["deco", "openai-compatible"] }),
        "org",
        "me",
      ),
    ).toBe("claude-code");
  });

  test("runs Codex without the org flag for a member who linked only ChatGPT", async () => {
    for (const codexFlag of [undefined, false]) {
      expect(
        await sandboxChatHarness(
          ctx({ codexFlag, keys: ["deco"], linkedChatGpt: ["me"] }),
          "org",
          "me",
        ),
      ).toBe("codex");
    }
  });

  test("keeps Claude Code without the org flag when a Claude Code plan sits next to ChatGPT", async () => {
    const plans = [
      { linkedClaude: ["me"] },
      { linkedCopilot: ["me"] },
      { sharedCopilot: ["teammate"] },
    ];
    for (const plan of plans) {
      expect(
        await sandboxChatHarness(
          ctx({ ...plan, keys: ["deco"], linkedChatGpt: ["me"] }),
          "org",
          "me",
        ),
      ).toBe("claude-code");
    }
  });

  test("stays on Claude Code without the org flag for a member who linked nothing", async () => {
    expect(await sandboxChatHarness(ctx({ keys: ["deco"] }), "org", "me")).toBe(
      "claude-code",
    );
  });

  test("still runs Codex with the org flag when a Claude plan sits next to ChatGPT", async () => {
    expect(
      await sandboxChatHarness(
        ctx({
          codexFlag: true,
          keys: ["deco"],
          linkedChatGpt: ["me"],
          linkedClaude: ["me"],
        }),
        "org",
        "me",
      ),
    ).toBe("codex");
  });

  test("runs Codex for a member who linked ChatGPT", async () => {
    expect(
      await sandboxChatHarness(
        ctx({ codexFlag: true, keys: ["deco"], linkedChatGpt: ["me"] }),
        "org",
        "me",
      ),
    ).toBe("codex");
  });

  test("keeps members on the deco gateway on Claude Code", async () => {
    expect(
      await sandboxChatHarness(
        ctx({ codexFlag: true, keys: ["deco"], linkedChatGpt: ["owner"] }),
        "org",
        "me",
      ),
    ).toBe("claude-code");
  });

  test("runs Codex for everyone on an org Responses API key", async () => {
    for (const key of ["openai-compatible", "openrouter"]) {
      expect(
        await sandboxChatHarness(
          ctx({ codexFlag: true, keys: ["deco", key] }),
          "org",
          "me",
        ),
      ).toBe("codex");
    }
  });

  test("stays on Claude Code without a user to check", async () => {
    expect(
      await sandboxChatHarness(
        ctx({ codexFlag: true, keys: ["openai-compatible"] }),
        "org",
        undefined,
      ),
    ).toBe("claude-code");
  });
});
