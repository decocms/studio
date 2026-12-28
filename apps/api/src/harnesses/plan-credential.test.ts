import { describe, expect, test } from "bun:test";
import type { StudioContext } from "@/core/studio-context";
import {
  expireRejectedPlan,
  isPlanAuthRejection,
  PLAN_AUTH_PREFIX,
  planAuthFailureText,
  resolvePlanCredential,
  withPlanAuthRejection,
} from "./plan-credential";

function ctx(opts: {
  shared?: Array<{
    providerId: string;
    userId: string;
    userName?: string | null;
  }>;
  claude?: Record<string, string>;
  copilot?: Record<string, string | Error>;
}): StudioContext {
  const tokens = (map: Record<string, string | Error> = {}) => ({
    findLiveToken: async (userId: string) => {
      const value = map[userId];
      if (value instanceof Error) throw value;
      return value ?? null;
    },
  });
  return {
    storage: {
      orgSharedPlans: { list: async () => opts.shared ?? [] },
      claudeSubscriptions: tokens(opts.claude),
      githubCopilotSubscriptions: tokens(opts.copilot),
    },
  } as unknown as StudioContext;
}

describe("resolvePlanCredential", () => {
  test("the user's own plan outranks a plan shared with the org", async () => {
    const resolved = await resolvePlanCredential(
      ctx({
        shared: [
          { providerId: "github-copilot", userId: "admin", userName: "Admin" },
        ],
        copilot: { admin: "github_pat_admin", me: "github_pat_me" },
      }),
      "org",
      "me",
    );
    expect(resolved).toEqual({
      providerId: "github-copilot",
      apiKey: "github_pat_me",
    });
  });

  test("any own plan, Claude included, outranks a shared Copilot plan", async () => {
    expect(
      await resolvePlanCredential(
        ctx({
          shared: [{ providerId: "github-copilot", userId: "admin" }],
          claude: { me: "sk-ant-oat-me" },
          copilot: { admin: "github_pat_admin" },
        }),
        "org",
        "me",
      ),
    ).toEqual({ providerId: "claude-subscription", apiKey: "sk-ant-oat-me" });
  });

  test("a member without a plan uses the org's shared plan, tagged with its owner", async () => {
    // Whose plan it is travels with it, so a failure can name the owner.
    expect(
      await resolvePlanCredential(
        ctx({
          shared: [
            {
              providerId: "github-copilot",
              userId: "admin",
              userName: "Admin",
            },
          ],
          copilot: { admin: "github_pat_admin" },
        }),
        "org",
        "me",
      ),
    ).toEqual({
      providerId: "github-copilot",
      apiKey: "github_pat_admin",
      sharedBy: { userId: "admin", userName: "Admin" },
    });
  });

  test("the sharer's own runs never carry sharedBy", async () => {
    expect(
      await resolvePlanCredential(
        ctx({
          shared: [{ providerId: "github-copilot", userId: "me" }],
          copilot: { me: "github_pat_me" },
        }),
        "org",
        "me",
      ),
    ).toEqual({ providerId: "github-copilot", apiKey: "github_pat_me" });
  });

  test("a share whose token is gone or broken falls through to the next share", async () => {
    expect(
      await resolvePlanCredential(
        ctx({
          shared: [
            { providerId: "github-copilot", userId: "gone" },
            { providerId: "github-copilot", userId: "rotated" },
            { providerId: "github-copilot", userId: "ok", userName: "Ok" },
          ],
          copilot: {
            rotated: new Error("decrypt failed"),
            ok: "github_pat_ok",
          },
        }),
        "org",
        "me",
      ),
    ).toEqual({
      providerId: "github-copilot",
      apiKey: "github_pat_ok",
      sharedBy: { userId: "ok", userName: "Ok" },
    });
  });

  test("an own plan the provider rejected is skipped for the org's share", async () => {
    // A rejected token is expired in storage, so its live lookup is null
    // (see ClaudeSubscriptionStorage.markRejected / findLiveToken).
    expect(
      await resolvePlanCredential(
        ctx({
          shared: [
            { providerId: "github-copilot", userId: "admin", userName: "A" },
          ],
          copilot: { admin: "github_pat_admin" },
        }),
        "org",
        "me",
      ),
    ).toEqual({
      providerId: "github-copilot",
      apiKey: "github_pat_admin",
      sharedBy: { userId: "admin", userName: "A" },
    });
  });

  test("no plan anywhere leaves the run on the org's model key", async () => {
    expect(await resolvePlanCredential(ctx({}), "org", "me")).toBeNull();
  });
});

const COPILOT_401 =
  "Failed to authenticate. API Error: 401 unauthorized: token authentication failed.";
const CLAUDE_401 =
  'API Error: 401 {"type":"error","error":{"type":"authentication_error","message":"OAuth access token has been revoked."}}';

describe("isPlanAuthRejection", () => {
  test("matches the provider 401s seen when a linked token dies", () => {
    expect(isPlanAuthRejection(COPILOT_401)).toBe(true);
    expect(isPlanAuthRejection(CLAUDE_401)).toBe(true);
    expect(isPlanAuthRejection("401 OAuth access token has been revoked")).toBe(
      true,
    );
  });

  test("matches the error the harness runner ends a run with at the CLI's first 401 retry", () => {
    // packages/harness-runner/claude-code.ts `linkedPlanAuthRetryError`.
    expect(
      isPlanAuthRejection(
        "harness_crashed: Failed to authenticate. API Error: 401 authentication_error: the linked plan's token was refused (GitHub Copilot); stopped at the CLI's first retry",
      ),
    ).toBe(true);
  });

  test("needs both the 401 and the token wording", () => {
    expect(isPlanAuthRejection("API Error: 401 Unauthorized")).toBe(false);
    expect(isPlanAuthRejection("token authentication failed")).toBe(false);
    expect(isPlanAuthRejection("API Error: 500 upstream")).toBe(false);
  });
});

describe("planAuthFailureText", () => {
  test("names the member's own plan and keeps the provider error", () => {
    const text = planAuthFailureText(
      { providerId: "github-copilot" },
      COPILOT_401,
    );
    expect(
      text.startsWith(`${PLAN_AUTH_PREFIX} Your linked GitHub Copilot plan`),
    ).toBe(true);
    expect(text).toContain(COPILOT_401);
  });

  test("names the owner of a shared plan", () => {
    const text = planAuthFailureText(
      {
        providerId: "github-copilot",
        sharedBy: { userId: "admin", userName: "Admin" },
      },
      COPILOT_401,
    );
    expect(text).toContain("plan Admin shares with this organization");
    expect(text).toContain("its owner re-links it");
  });
});

async function drain<T>(chunks: AsyncIterable<T>) {
  const out: T[] = [];
  let thrown: unknown = null;
  try {
    for await (const chunk of chunks) out.push(chunk);
  } catch (err) {
    thrown = err;
  }
  return { out, thrown };
}

type Chunk = { type: string; errorText?: string; delta?: string };

describe("withPlanAuthRejection", () => {
  const plan = { providerId: "github-copilot" };

  test("rewrites the error chunk and the terminal error, expiring the plan once", async () => {
    let expired = 0;
    async function* source(): AsyncIterable<Chunk> {
      yield { type: "text-delta", delta: "hi" };
      yield { type: "error", errorText: COPILOT_401 };
      throw new Error(`harness_crashed: ${COPILOT_401}`);
    }
    const { out, thrown } = await drain(
      withPlanAuthRejection(source(), plan, async () => {
        expired++;
      }),
    );
    expect(expired).toBe(1);
    expect(out[0]).toEqual({ type: "text-delta", delta: "hi" });
    expect(out[1]?.errorText?.startsWith(PLAN_AUTH_PREFIX)).toBe(true);
    expect(thrown).toBeInstanceOf(Error);
    expect((thrown as Error).message.startsWith(PLAN_AUTH_PREFIX)).toBe(true);
  });

  test("leaves any other failure untouched", async () => {
    let expired = 0;
    const original = new Error("API Error: 500 upstream");
    async function* source(): AsyncIterable<Chunk> {
      yield { type: "error", errorText: "API Error: 500 upstream" };
      throw original;
    }
    const { out, thrown } = await drain(
      withPlanAuthRejection(source(), plan, async () => {
        expired++;
      }),
    );
    expect(expired).toBe(0);
    expect(out).toEqual([
      { type: "error", errorText: "API Error: 500 upstream" },
    ]);
    expect(thrown).toBe(original);
    expect((thrown as Error).message).toBe("API Error: 500 upstream");
  });

  test("a failure to expire the plan still reports the rejection", async () => {
    async function* source(): AsyncIterable<Chunk> {
      yield { type: "error", errorText: CLAUDE_401 };
    }
    const { out } = await drain(
      withPlanAuthRejection(source(), plan, async () => {
        throw new Error("db down");
      }),
    );
    expect(out[0]?.errorText?.startsWith(PLAN_AUTH_PREFIX)).toBe(true);
  });
});

describe("expireRejectedPlan", () => {
  function storageCtx() {
    const calls: Array<{ table: string; userId: string; before: Date }> = [];
    const table = (name: string) => ({
      markRejected: async (userId: string, before: Date) => {
        calls.push({ table: name, userId, before });
        return true;
      },
    });
    const value = {
      storage: {
        claudeSubscriptions: table("claude"),
        githubCopilotSubscriptions: table("copilot"),
      },
    } as unknown as StudioContext;
    return { ctx: value, calls };
  }
  const at = new Date("2026-01-01T00:00:00.000Z");

  test("expires the dispatcher's own plan", async () => {
    const { ctx: c, calls } = storageCtx();
    await expireRejectedPlan(
      c,
      { providerId: "claude-subscription" },
      "me",
      at,
    );
    expect(calls).toEqual([{ table: "claude", userId: "me", before: at }]);
  });

  test("expires a shared plan on its owner's row", async () => {
    const { ctx: c, calls } = storageCtx();
    await expireRejectedPlan(
      c,
      {
        providerId: "github-copilot",
        sharedBy: { userId: "admin", userName: null },
      },
      "me",
      at,
    );
    expect(calls).toEqual([{ table: "copilot", userId: "admin", before: at }]);
  });

  test("leaves Codex plans alone", async () => {
    const { ctx: c, calls } = storageCtx();
    await expireRejectedPlan(c, { providerId: "codex-subscription" }, "me", at);
    expect(calls).toEqual([]);
  });
});
