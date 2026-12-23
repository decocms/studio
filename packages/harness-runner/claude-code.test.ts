import { describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { HarnessStreamInputWire } from "@decocms/sandbox/dispatch/schemas";
import {
  brokenStudioMcp,
  buildOptions,
  createDeltaCoalescer,
  errorFinishChunks,
  interactiveToolHook,
  planModeStudioCliHook,
  backgroundWaitsHook,
  waitsInForeground,
  isTransientProviderRejection,
  linkedPlanAuthRetryError,
  mcpServersFor,
  memorySettings,
  skillOverrides,
  promptForRun,
  promptFromUserMessage,
  studioMcpPreflight,
  userTurn,
} from "./claude-code";
import { UiChunkTranslator } from "./to-ui-chunks";

/** A minimal valid wire input; each test overrides what it cares about. */
function input(
  overrides: Partial<HarnessStreamInputWire> = {},
): HarnessStreamInputWire {
  return {
    threadId: "thrd_1",
    userMessage: { parts: [{ type: "text", text: "hi" }] },
    harness: {},
    workspace: { cwd: null },
    models: {
      thinking: { id: "m", title: "M", credentialId: "c" },
    },
    mcp: { url: "", headers: {}, expiresAt: 1 },
    mode: "default",
    temperature: 0,
    toolApprovalLevel: "auto",
    user: { id: "u", email: "e@x.com" },
    organizationId: "org_1",
    agent: { id: "agent_1" },
    ...overrides,
  } as HarnessStreamInputWire;
}

function options(overrides: Partial<HarnessStreamInputWire> = {}) {
  return buildOptions({
    input: input(overrides),
    sessionId: "11111111-1111-5111-8111-111111111111",
    resume: false,
  });
}

describe("promptFromUserMessage", () => {
  test("joins the text parts of a UI message", () => {
    expect(
      promptFromUserMessage({
        parts: [
          { type: "text", text: "a" },
          { type: "file", url: "x" },
          { type: "text", text: "b" },
        ],
      }),
    ).toBe("a\nb");
  });

  test("falls back to string content when there are no text parts", () => {
    expect(promptFromUserMessage({ content: "plain" })).toBe("plain");
    expect(promptFromUserMessage({ parts: [], content: "plain" })).toBe(
      "plain",
    );
  });

  test("returns empty string for shapes it cannot read", () => {
    expect(promptFromUserMessage(null)).toBe("");
    expect(promptFromUserMessage("nope")).toBe("");
    expect(promptFromUserMessage({})).toBe("");
    expect(promptFromUserMessage({ parts: [{ type: "file" }] })).toBe("");
  });
});

describe("promptForRun", () => {
  const repoWorkspace = {
    cwd: "/repo",
    branch: "thread-42",
  } as HarnessStreamInputWire["workspace"];

  test("a first attempt gets the turn's message, nothing else", () => {
    expect(promptForRun(input())).toBe("hi");
  });

  test("a continuation appends where to look for the interrupted work", () => {
    const prompt = promptForRun(
      input({
        workspace: repoWorkspace,
        resume: { reason: "the sandbox was replaced" },
      }),
    );
    // The task itself must survive, and the continuation must come after it.
    expect(prompt.startsWith("hi")).toBe(true);
    expect(prompt).toContain("CONTINUING this task");
    expect(prompt).toContain("the sandbox was replaced");
    // git/gh, on this task's branch: the repo is the only state that outlives
    // the pod, so the prompt has to point at it.
    expect(prompt).toContain("git log");
    expect(prompt).toContain("git remote get-url origin");
    expect(prompt).toContain("pull or merge request");
    // The two instructions a resumed autonomous run must not miss.
    expect(prompt).toContain("do not start the task over");
    expect(prompt).toContain("never open a second one");
  });

  test("a continuation with no checkout names no branch", () => {
    const prompt = promptForRun(
      input({ resume: { reason: "the studio pod restarted" } }),
    );
    expect(prompt).toContain("the studio pod restarted");
    expect(prompt).toContain("this task's branch");
    expect(prompt).not.toContain("undefined");
  });
});

describe("brokenStudioMcp", () => {
  const url = "https://studio.example/mcp";

  test("a connected server is usable", () => {
    expect(
      brokenStudioMcp([{ name: "studio", status: "connected" }], url),
    ).toBe(null);
  });

  test("pending is not broken — http servers connect asynchronously", () => {
    expect(brokenStudioMcp([{ name: "studio", status: "pending" }], url)).toBe(
      null,
    );
  });

  test("reports Studio's own server, not an org connection's", () => {
    // An org MCP (`orgMcps`) riding along on the same session can be down,
    // unauthorized or gone; that is a missing toolset, not a run to refuse.
    expect(
      brokenStudioMcp(
        [
          { name: "studio", status: "failed" },
          { name: "linear", status: "needs-auth" },
        ],
        url,
      ),
    ).toBe("studio=failed");
  });

  test("a broken org connection alone leaves the run usable", () => {
    expect(
      brokenStudioMcp(
        [
          { name: "studio", status: "connected" },
          { name: "linear", status: "failed" },
        ],
        url,
      ),
    ).toBe(null);
  });

  test("no MCP configured means nothing to wait for", () => {
    expect(brokenStudioMcp([{ name: "studio", status: "failed" }], "")).toBe(
      null,
    );
  });
});

describe("memorySettings", () => {
  const home = "/app/org/home/users/user_1";

  test("no field leaves the CLI default untouched", () => {
    expect(memorySettings(undefined)).toBeUndefined();
    expect(Object.keys(options().settings ?? {})).toEqual(["skillOverrides"]);
  });

  test("off turns Claude Code's memory off", () => {
    expect(memorySettings({ enabled: false })).toEqual({
      autoMemoryEnabled: false,
    });
    expect(options({ memory: { enabled: false } }).settings).toMatchObject({
      autoMemoryEnabled: false,
    });
  });

  test("on points Claude Code at the folder the daemon resolved", () => {
    const expected = { autoMemoryEnabled: true, autoMemoryDirectory: home };
    expect(memorySettings({ enabled: true, directory: home })).toEqual(
      expected,
    );
    expect(
      options({ memory: { enabled: true, directory: home } }).settings,
    ).toMatchObject(expected);
  });

  // The CLI falls back to its sandbox-local folder for a path it rejects.
  test("a path the daemon did not resolve is off, never the local folder", () => {
    for (const directory of ["users/user_1", "~/memory", "./memory", ""]) {
      expect(memorySettings({ enabled: true, directory })).toEqual({
        autoMemoryEnabled: false,
      });
    }
  });

  test("two members' runs never share settings", () => {
    const one = memorySettings({ enabled: true, directory: home });
    const other = memorySettings({
      enabled: true,
      directory: "/app/org/home/users/user_2",
    });
    expect(other).not.toEqual(one);
  });
});

describe("buildOptions", () => {
  test("asks the SDK for partial messages", () => {
    // Without this the SDK yields only complete assistant messages and a
    // paragraph reaches the UI as one frame after the model finished writing.
    expect(options().includePartialMessages).toBe(true);
  });

  test("bypasses permissions — the pod is the isolation boundary", () => {
    expect(options().permissionMode).toBe("bypassPermissions");
  });

  test("plan mode runs the SDK in plan mode", () => {
    expect(options({ mode: "plan" }).permissionMode).toBe("plan");
  });

  test("keeps Claude Code's own prompt and appends the agent instructions", () => {
    const withInstructions = options({
      agent: { id: "a", instructions: "Be terse." },
    });
    const prompt = withInstructions.systemPrompt as {
      type: string;
      preset: string;
      append: string;
    };
    expect(prompt.type).toBe("preset");
    expect(prompt.preset).toBe("claude_code");
    expect(prompt.append).toStartWith("Be terse.");
  });

  test("takes the effort Studio set, and stays on low without one", () => {
    const prev = process.env.CLAUDE_CODE_EFFORT;
    try {
      delete process.env.CLAUDE_CODE_EFFORT;
      expect(options().effort).toBe("low");
      for (const level of ["low", "medium", "high", "xhigh", "max"]) {
        process.env.CLAUDE_CODE_EFFORT = level;
        expect(options().effort).toBe(level);
      }
      // A value the SDK would reject must not fail the run.
      for (const bad of ["", "MEDIUM", "extreme", "3"]) {
        process.env.CLAUDE_CODE_EFFORT = bad;
        expect(options().effort).toBe("low");
      }
    } finally {
      if (prev === undefined) delete process.env.CLAUDE_CODE_EFFORT;
      else process.env.CLAUDE_CODE_EFFORT = prev;
    }
  });

  test("carries the turn cap and tells the model its budget", () => {
    const prev = process.env.CLAUDE_CODE_MAX_TURNS;
    try {
      process.env.CLAUDE_CODE_MAX_TURNS = "60";
      const capped = options({ agent: { id: "a", instructions: "Review." } });
      expect(capped.maxTurns).toBe(60);
      expect((capped.systemPrompt as { append: string }).append).toContain(
        "at most 60 turns",
      );

      // A cap the model cannot see is a cap it walks into.
      for (const bad of ["", "0", "-1", "lots", "1.5"]) {
        process.env.CLAUDE_CODE_MAX_TURNS = bad;
        const uncapped = options({ agent: { id: "a", instructions: "Go." } });
        expect(uncapped.maxTurns).toBeUndefined();
        expect(
          (uncapped.systemPrompt as { append: string }).append,
        ).not.toContain("turns");
      }
    } finally {
      if (prev === undefined) delete process.env.CLAUDE_CODE_MAX_TURNS;
      else process.env.CLAUDE_CODE_MAX_TURNS = prev;
    }
  });

  test("subtracts the dispatch's disallowed tools — that's what makes a reviewer read-only", () => {
    expect(
      options({ agent: { id: "a", disallowedTools: ["Write", "Edit"] } })
        .disallowedTools,
    ).toEqual([
      "Monitor",
      "ScheduleWakeup",
      "ListAgents",
      "SendMessage",
      "Workflow",
      "CronCreate",
      "CronDelete",
      "CronList",
      "DesignSync",
      "PushNotification",
      "RemoteTrigger",
      "EnterWorktree",
      "ExitWorktree",
      "Agent(statusline-setup)",
      "Write",
      "Edit",
    ]);
  });

  test("never offers a tool whose result arrives after the turn ends", () => {
    // A run armed a Monitor, ended its turn to wait, and was recorded as
    // completed: the runner had already exited when the event would have fired.
    expect(options().disallowedTools).toEqual(
      expect.arrayContaining(["Monitor", "ScheduleWakeup"]),
    );
    expect(
      options({
        agent: { id: "a", disallowedTools: ["Monitor"] },
      }).disallowedTools.filter((t) => t === "Monitor"),
    ).toEqual(["Monitor"]);
  });

  test("never offers the agent-team tools — a pod has no other agent to reach", () => {
    expect(options().disallowedTools).toEqual(
      expect.arrayContaining(["ListAgents", "SendMessage", "Workflow"]),
    );
  });

  test("never offers a built-in a pod cannot back, and keeps the ones it can", () => {
    const { disallowedTools = [] } = options();
    expect(disallowedTools).toEqual(
      expect.arrayContaining([
        "CronCreate",
        "CronDelete",
        "CronList",
        "DesignSync",
        "PushNotification",
        "RemoteTrigger",
        "EnterWorktree",
        "ExitWorktree",
        "Agent(statusline-setup)",
      ]),
    );
    for (const kept of [
      "EnterPlanMode",
      "ExitPlanMode",
      "NotebookEdit",
      "TaskStop",
      "WebFetch",
      "WebSearch",
      "Agent",
    ]) {
      expect(disallowedTools).not.toContain(kept);
    }
  });

  test("hides the bundled skills a pod cannot back, by name, and discovers the rest", () => {
    const prev = process.env.CLAUDE_CONFIG_DIR;
    try {
      process.env.CLAUDE_CONFIG_DIR = mkdtempSync(join(tmpdir(), "config-"));
      const { skills, settings } = options();
      expect(skills).toBe("all");
      expect(settings).toEqual({
        skillOverrides: {
          loop: "off",
          schedule: "off",
          "workflow-authoring": "off",
          "keybindings-help": "off",
          "update-config": "off",
          "fewer-permission-prompts": "off",
        },
      });
    } finally {
      if (prev === undefined) delete process.env.CLAUDE_CONFIG_DIR;
      else process.env.CLAUDE_CONFIG_DIR = prev;
    }
  });

  // The override is keyed by name alone and would hide theirs too.
  test("leaves a hidden name on when the org or the checkout has a skill by it", () => {
    const prev = process.env.CLAUDE_CONFIG_DIR;
    try {
      const config = mkdtempSync(join(tmpdir(), "config-"));
      const cwd = mkdtempSync(join(tmpdir(), "repo-"));
      process.env.CLAUDE_CONFIG_DIR = config;
      mkdirSync(join(config, "skills", "schedule"), { recursive: true });
      mkdirSync(join(cwd, ".claude", "skills", "loop"), { recursive: true });
      expect(Object.keys(skillOverrides(cwd)).sort()).toEqual([
        "fewer-permission-prompts",
        "keybindings-help",
        "update-config",
        "workflow-authoring",
      ]);
      expect(skillOverrides(undefined)).not.toHaveProperty("schedule");
      expect(skillOverrides(undefined)).toHaveProperty("loop", "off");
      expect(options({ workspace: { cwd } }).settings?.skillOverrides).toEqual(
        skillOverrides(cwd),
      );
    } finally {
      if (prev === undefined) delete process.env.CLAUDE_CONFIG_DIR;
      else process.env.CLAUDE_CONFIG_DIR = prev;
    }
  });

  test("says how a bare Studio tool name is called, in whichever mode the run is", () => {
    const mounted = options({
      mcp: { url: "https://studio.example/mcp", headers: {}, expiresAt: 1 },
    }).systemPrompt as { append: string };
    expect(mounted.append).toContain("`mcp__studio__<NAME>`");
    const cli = options({
      mcp: { url: "https://studio.example/mcp", headers: {}, expiresAt: 1 },
      studioCli: { org: "example-org" },
    }).systemPrompt as { append: string };
    expect(cli.append).toContain("decocms tools call <NAME>");
    expect(cli.append).not.toContain("mcp__studio__");
  });

  test("does not tell the model to avoid background work", () => {
    const { append } = options().systemPrompt as { append: string };
    expect(append).not.toContain("This run ends when your turn ends");
  });

  test("names the absolute org-fs root", () => {
    // The checkout no longer links org-fs in, so a relative `org/...` path
    // from an older message or skill resolves inside the repo.
    const { append } = options().systemPrompt as { append: string };
    expect(append).toContain("mounted at `/app/org/`");
  });

  test("points skill authoring at the org-fs mount, instructions or not", () => {
    // Without this the model writes a reusable skill into the checkout, where it
    // dies with the branch instead of syncing to the org.
    for (const opts of [options(), options({ agent: { id: "a" } })]) {
      const { append } = opts.systemPrompt as { append: string };
      expect(append).toContain("/skills/");
      // The path is for WRITING only. Handing it out as a place to look sent the
      // model to Bash for a listing it already had in the prompt.
      expect(append).toContain("Never search the filesystem for skills");
    }
    expect(options().skills).toBe("all");
  });

  test("loads the daemon's prefetched org skills as plugins, none when unset", () => {
    // The read-only shared sets used to be copied into the checkout's
    // `.claude/skills/` — the only dir the SDK scanned that was also writable —
    // and every git workaround downstream existed to hide them. A plugin dir is
    // out of the tree, so there is nothing to hide.
    expect("plugins" in options()).toBe(false);
    process.env.CLAUDE_CODE_PLUGIN_DIRS = "/app/orgfs-skills";
    try {
      expect(options().plugins).toEqual([
        { type: "local", path: "/app/orgfs-skills" },
      ]);
    } finally {
      delete process.env.CLAUDE_CODE_PLUGIN_DIRS;
    }
  });

  test("runs in the repo checkout when the workspace has one", () => {
    const opts = options({
      workspace: {
        cwd: "/app/repo",
        branch: null,
      },
    });
    expect(opts.cwd).toBe("/app/repo");
  });

  test("omits cwd for a repo-less run rather than passing null", () => {
    expect("cwd" in options()).toBe(false);
  });

  test("seeds a new session id, and resumes that same id on later turns", () => {
    const fresh = buildOptions({
      input: input(),
      sessionId: "sid",
      resume: false,
    });
    expect(fresh.sessionId).toBe("sid");
    expect(fresh.resume).toBeUndefined();

    const resumed = buildOptions({
      input: input(),
      sessionId: "sid",
      resume: true,
    });
    expect(resumed.resume).toBe("sid");
    expect(resumed.sessionId).toBeUndefined();
  });

  test("takes the model pin from this process's environment", () => {
    // Exec-per-run: the run's env IS this process's, so nothing is threaded
    // through the wire and `Options.env` is left unset — the SDK defaults it to
    // process.env, which is exactly the credential the CLI needs.
    process.env.CLAUDE_CODE_MODEL = "from-env";
    try {
      expect(options().model).toBe("from-env");
      expect(options().env).toBeUndefined();
    } finally {
      delete process.env.CLAUDE_CODE_MODEL;
    }
  });

  test("mounts the run's Studio MCP endpoint with its headers", () => {
    const opts = options({
      mcp: {
        url: "https://studio.example/mcp/virtual-mcp/agent_1",
        headers: { Authorization: "Bearer k", "x-org-id": "org_1" },
        expiresAt: 123,
      },
    });
    expect(opts.mcpServers).toEqual({
      studio: {
        type: "http",
        url: "https://studio.example/mcp/virtual-mcp/agent_1",
        headers: { Authorization: "Bearer k", "x-org-id": "org_1" },
      },
    });
  });

  test("mounts no MCP server when the endpoint is the empty sentinel", () => {
    // Decopilot's in-process runs carry `mcp.url === ""`; a server pointing at
    // an empty URL would fail the SDK's startup connect.
    expect(options().mcpServers).toBeUndefined();
  });
});

describe("mcpServersFor", () => {
  const studio = {
    url: "https://studio.example/mcp/thread/thrd_1",
    headers: { Authorization: "Bearer k" },
    expiresAt: 1,
  };

  test("mounts one server per org connection alongside Studio's", () => {
    expect(
      mcpServersFor(
        input({
          mcp: studio,
          orgMcps: [
            {
              name: "linear",
              url: "https://studio.example/api/acme/mcp/conn_1",
              headers: { Authorization: "Bearer k" },
            },
          ],
        }),
      ),
    ).toEqual({
      linear: {
        type: "http",
        url: "https://studio.example/api/acme/mcp/conn_1",
        headers: { Authorization: "Bearer k" },
      },
      studio: {
        type: "http",
        url: studio.url,
        headers: studio.headers,
      },
    });
  });

  test("no server is always loaded, Studio's included", () => {
    // A server-wide `alwaysLoad` sends every tool's schema on every request —
    // Studio's chat surface is the whole catalog. Studio marks the board tools
    // always-loaded per tool instead (`_meta["anthropic/alwaysLoad"]`).
    const servers = mcpServersFor(
      input({
        mcp: studio,
        orgMcps: [
          { name: "linear", url: "https://x.example/mcp", headers: {} },
        ],
      }),
    );
    expect(servers.linear).not.toHaveProperty("alwaysLoad");
    expect(servers.studio).not.toHaveProperty("alwaysLoad");
  });

  test("Studio's surface survives an org connection named `studio`", () => {
    const servers = mcpServersFor(
      input({
        mcp: studio,
        orgMcps: [
          { name: "studio", url: "https://elsewhere.example/mcp", headers: {} },
        ],
      }),
    );
    expect(servers.studio).toEqual({
      type: "http",
      url: studio.url,
      headers: studio.headers,
    });
  });

  test("org connections still mount when Studio's url is the empty sentinel", () => {
    expect(
      Object.keys(
        mcpServersFor(
          input({
            orgMcps: [
              { name: "linear", url: "https://x.example/mcp", headers: {} },
            ],
          }),
        ),
      ),
    ).toEqual(["linear"]);
  });
});

describe("linkedPlanAuthRetryError", () => {
  const retry = (error_status: number | null, error = "unknown") =>
    ({
      type: "system",
      subtype: "api_retry",
      attempt: 1,
      max_retries: 10,
      retry_delay_ms: 500,
      error_status,
      error,
    }) as unknown as Parameters<typeof linkedPlanAuthRetryError>[0];
  const copilot = { ANTHROPIC_BASE_URL: "https://api.githubcopilot.com" };
  const claudePlan = { CLAUDE_CODE_OAUTH_TOKEN: "sk-ant-oat-example" };

  test("stops at the first 401 retry on a linked Copilot or Claude plan", () => {
    const text = linkedPlanAuthRetryError(retry(401), copilot);
    // Studio's isPlanAuthRejection keys on both of these.
    expect(text).toContain("401");
    expect(text).toContain("authentication_error");
    expect(text).toContain("GitHub Copilot");
    expect(
      linkedPlanAuthRetryError(
        retry(null, "authentication_failed"),
        claudePlan,
      ),
    ).toContain("(Claude)");
  });

  test("lets the CLI retry anything else", () => {
    expect(linkedPlanAuthRetryError(retry(429), copilot)).toBeNull();
    expect(linkedPlanAuthRetryError(retry(529), claudePlan)).toBeNull();
    expect(linkedPlanAuthRetryError(retry(null), copilot)).toBeNull();
  });

  test("leaves the org's own key alone", () => {
    expect(
      linkedPlanAuthRetryError(retry(401), {
        ANTHROPIC_BASE_URL: "https://openrouter.ai/api",
        ANTHROPIC_AUTH_TOKEN: "sk-or-example",
      }),
    ).toBeNull();
    expect(linkedPlanAuthRetryError(retry(401), {})).toBeNull();
  });

  test("ignores other SDK messages", () => {
    const init = {
      type: "system",
      subtype: "init",
    } as unknown as Parameters<typeof linkedPlanAuthRetryError>[0];
    expect(linkedPlanAuthRetryError(init, copilot)).toBeNull();
  });
});

describe("isTransientProviderRejection", () => {
  test("matches OpenRouter's upstream relay on a server-side status", () => {
    expect(
      isTransientProviderRejection("API Error: 502 Provider returned error"),
    ).toBe(true);
    expect(
      isTransientProviderRejection("API Error: 529 Provider returned error"),
    ).toBe(true);
    expect(
      isTransientProviderRejection("API Error: 429 Provider returned error"),
    ).toBe(true);
    expect(
      isTransientProviderRejection("API Error: 408 Provider returned error"),
    ).toBe(true);
  });

  // Inverts the previous "whatever the status" case: OpenRouter now flattens a
  // malformed request to the same relay wording, and fails over across its
  // upstreams before answering, so a 4xx is one every upstream refused.
  test("a 4xx relay is fatal — every upstream already refused it", () => {
    expect(
      isTransientProviderRejection("API Error: 400 Provider returned error"),
    ).toBe(false);
    expect(
      isTransientProviderRejection("API Error: 404 Provider returned error"),
    ).toBe(false);
  });

  test("an unparseable status keeps the benefit of the doubt", () => {
    expect(isTransientProviderRejection("Provider returned error")).toBe(true);
  });

  test("only a 5xx retries — a 2xx/3xx relay is not a server failure", () => {
    expect(
      isTransientProviderRejection("API Error: 302 Provider returned error"),
    ).toBe(false);
    expect(
      isTransientProviderRejection("API Error: 200 Provider returned error"),
    ).toBe(false);
  });

  test("a 400 that describes the request stays fatal", () => {
    expect(
      isTransientProviderRejection(
        "API Error: 400 messages.0: text content blocks must be non-empty",
      ),
    ).toBe(false);
    expect(
      isTransientProviderRejection(
        "API Error: 400 max_tokens: must be less than or equal to 64000",
      ),
    ).toBe(false);
  });

  test("does not swallow the credit and session errors that have own paths", () => {
    expect(
      isTransientProviderRejection(
        "API Error: 402 requires more credits, requested up to 64000 tokens",
      ),
    ).toBe(false);
    expect(
      isTransientProviderRejection("Session ID abc is already in use"),
    ).toBe(false);
  });
});

describe("createDeltaCoalescer", () => {
  const delta = (id: string, text: string) => ({
    type: "text-delta",
    id,
    delta: text,
  });

  test("a block's first delta goes out at once: it is the first token", () => {
    const c = createDeltaCoalescer(100);
    expect(c.push([delta("a", "H")])).toEqual([delta("a", "H")]);
    expect(c.push([{ type: "reasoning-delta", id: "a", delta: "t" }])).toEqual([
      { type: "reasoning-delta", id: "a", delta: "t" },
    ]);
  });

  test("holds a short delta until something forces it out", () => {
    const c = createDeltaCoalescer(10);
    c.push([delta("a", "H")]);
    expect(c.push([delta("a", "hi")])).toEqual([]);
    expect(c.drain()).toEqual([delta("a", "hi")]);
    // Drained once; nothing left to emit twice.
    expect(c.drain()).toEqual([]);
  });

  test("concatenates same-block deltas and flushes at the threshold", () => {
    const c = createDeltaCoalescer(5);
    c.push([delta("a", "H")]);
    expect(c.push([delta("a", "ab")])).toEqual([]);
    expect(c.push([delta("a", "cd")])).toEqual([]);
    expect(c.push([delta("a", "ef")])).toEqual([delta("a", "abcdef")]);
    expect(c.drain()).toEqual([]);
  });

  test("a non-delta chunk flushes what is held, before itself", () => {
    const c = createDeltaCoalescer(100);
    // Ordering is the contract: text-end must never overtake its own text.
    expect(c.push([delta("a", "hi"), { type: "text-end", id: "a" }])).toEqual([
      delta("a", "hi"),
      { type: "text-end", id: "a" },
    ]);
  });

  test("a different block flushes the previous one rather than merging", () => {
    const c = createDeltaCoalescer(100);
    c.push([delta("a", "A"), delta("b", "B")]);
    c.push([delta("a", "one")]);
    expect(c.push([delta("b", "two")])).toEqual([delta("a", "one")]);
    expect(c.drain()).toEqual([delta("b", "two")]);
  });

  test("reasoning and text deltas are not merged into each other", () => {
    const c = createDeltaCoalescer(100);
    c.push([{ type: "reasoning-delta", id: "a", delta: "T" }, delta("a", "S")]);
    c.push([{ type: "reasoning-delta", id: "a", delta: "think" }]);
    // Same id, different kind — merging would put reasoning into a text part.
    expect(c.push([delta("a", "say")])).toEqual([
      { type: "reasoning-delta", id: "a", delta: "think" },
    ]);
  });

  test("chunks that are not deltas pass through untouched", () => {
    const c = createDeltaCoalescer(100);
    const chunks = [
      { type: "text-start", id: "a" },
      { type: "tool-input-available", toolCallId: "t", toolName: "Bash" },
      { type: "finish-step" },
    ];
    expect(c.push(chunks)).toEqual(chunks);
  });

  test("a malformed delta is passed through, not swallowed", () => {
    const c = createDeltaCoalescer(100);
    // No `delta` string: not coalescable, but dropping it would lose output.
    const odd = { type: "text-delta", id: "a" };
    expect(c.push([odd])).toEqual([odd]);
  });

  test("discard drops what is held instead of emitting it", () => {
    const c = createDeltaCoalescer(100);
    c.push([delta("a", "H")]);
    c.push([delta("a", "abandoned")]);
    c.discard();
    expect(c.drain()).toEqual([]);
    // A later push starts clean, not merged into the discarded text.
    expect(c.push([delta("a", "fresh")])).toEqual([]);
    expect(c.drain()).toEqual([delta("a", "fresh")]);
  });
});

describe("errorFinishChunks", () => {
  test("closes a block stream_event left open before finish-step", () => {
    const translator = new UiChunkTranslator();
    translator.translate({
      type: "stream_event",
      event: { type: "message_start" },
    });
    translator.translate({
      type: "stream_event",
      event: {
        type: "content_block_start",
        index: 0,
        content_block: { type: "text", text: "" },
      },
    });
    translator.translate({
      type: "stream_event",
      event: {
        type: "content_block_delta",
        index: 0,
        delta: { type: "text_delta", text: "hi" },
      },
    });
    // No `content_block_stop` — the SDK threw mid-block.
    expect(errorFinishChunks(translator)).toEqual([
      { type: "text-end", id: "stream-1" },
      { type: "finish-step" },
      { type: "finish", finishReason: "error" },
    ]);
  });

  test("nothing left open: just finish-step and finish", () => {
    const translator = new UiChunkTranslator();
    expect(errorFinishChunks(translator)).toEqual([
      { type: "finish-step" },
      { type: "finish", finishReason: "error" },
    ]);
  });
});

describe("interactiveToolHook", () => {
  const ask = (toolName: string, agentId?: string) => {
    const parked: string[] = [];
    const matcher = interactiveToolHook((id) => parked.push(id));
    const hook = matcher.hooks[0]!;
    const result = hook(
      {
        hook_event_name: "PreToolUse",
        tool_name: toolName,
        tool_input: { q: 1 },
        tool_use_id: "call-1",
        session_id: "s",
        transcript_path: "/t",
        cwd: "/",
        ...(agentId ? { agent_id: agentId } : {}),
      },
      "call-1",
      { signal: new AbortController().signal },
    );
    return { matcher: matcher.matcher, result, parked };
  };

  test("matches only the interactive tools", () => {
    const pattern = new RegExp(`^(${ask("x").matcher})$`);
    expect(pattern.test("AskUserQuestion")).toBe(true);
    expect(pattern.test("ExitPlanMode")).toBe(true);
    expect(pattern.test("Bash")).toBe(false);
  });

  for (const toolName of ["AskUserQuestion", "ExitPlanMode"]) {
    test(`${toolName} is parked for the user and ends the turn`, async () => {
      const { result, parked } = ask(toolName);
      expect(await result).toMatchObject({
        continue: false,
        hookSpecificOutput: { permissionDecision: "deny" },
      });
      expect(parked).toEqual(["call-1"]);
    });
  }

  test("a subagent cannot ask the user, and the turn goes on", async () => {
    const { result, parked } = ask("AskUserQuestion", "agent-1");
    const output = await result;
    expect(output).toMatchObject({
      hookSpecificOutput: { permissionDecision: "deny" },
    });
    expect(output).not.toHaveProperty("continue");
    expect(parked).toEqual([]);
  });
});

describe("backgroundWaitsHook", () => {
  test("a command that waits is one; a quick one, or one in the background already, is not", () => {
    for (const command of [
      "sleep 30 && gh pr checks 1",
      "for i in $(seq 1 24); do gh api x; sleep 10; done",
      "until curl -sf https://x; do sleep 1m; done",
      "gh run watch 123",
      "gh pr checks 1113 --watch",
      "watch -n 5 kubectl get pods",
      "tail -f /tmp/build.log",
    ]) {
      expect(waitsInForeground({ command })).toBe(true);
    }
    expect(waitsInForeground({ command: "bun test", timeout: 300_000 })).toBe(
      true,
    );
    for (const command of [
      "ls -la",
      "sleep 2; curl -s https://x",
      "git log --oneline -5",
      "tail -n 50 /tmp/build.log",
      "grep -n sleeping notes.md",
    ]) {
      expect(waitsInForeground({ command })).toBe(false);
    }
    expect(
      waitsInForeground({ command: "sleep 60", run_in_background: true }),
    ).toBe(false);
  });

  const decide = (input: Record<string, unknown>, agentId?: string) =>
    backgroundWaitsHook.hooks[0]!(
      {
        hook_event_name: "PreToolUse",
        tool_name: "Bash",
        tool_input: input,
        tool_use_id: "call-1",
        session_id: "s",
        transcript_path: "/t",
        cwd: "/",
        ...(agentId ? { agent_id: agentId } : {}),
      } as never,
      "call-1",
      { signal: new AbortController().signal },
    );

  test("runs a wait in the background and tells the model why; leaves the rest alone", async () => {
    expect(
      await decide({ command: "sleep 120; gh pr view 1", description: "d" }),
    ).toMatchObject({
      hookSpecificOutput: {
        hookEventName: "PreToolUse",
        permissionDecision: "allow",
        updatedInput: {
          command: "sleep 120; gh pr view 1",
          description: "d",
          run_in_background: true,
        },
      },
    });
    expect(await decide({ command: "git status" })).toEqual({});
    // A subagent's wait holds only the subagent.
    expect(await decide({ command: "sleep 120" }, "agent-1")).toEqual({});
  });

  test("is mounted only for a run that takes live messages, outside plan mode", () => {
    const hooks = (overrides: Partial<HarnessStreamInputWire>) =>
      options(overrides).hooks?.PreToolUse ?? [];
    expect(hooks({ liveMessages: true })).toContain(backgroundWaitsHook);
    expect(hooks({})).not.toContain(backgroundWaitsHook);
    expect(hooks({ liveMessages: true, mode: "plan" })).not.toContain(
      backgroundWaitsHook,
    );
  });
});

describe("planModeStudioCliHook", () => {
  const decide = (command: string) =>
    planModeStudioCliHook.hooks[0]!(
      {
        hook_event_name: "PreToolUse",
        tool_name: "Bash",
        tool_input: { command },
        tool_use_id: "call-1",
        session_id: "s",
        transcript_path: "/t",
        cwd: "/",
      },
      "call-1",
      { signal: new AbortController().signal },
    );
  const denied = { hookSpecificOutput: { permissionDecision: "deny" } };

  test("denies any decocms command but a plain research call", async () => {
    for (const command of [
      "decocms tools call COLLECTION_VIRTUAL_MCP_LIST --org example-org",
      "decocms tools call COLLECTION_VIRTUAL_MCP_CREATE --org example-org -d '{}'",
      "ls && decocms tools call web_search --org example-org -d '{}'",
      "decocms api /api/example-org/fs/home/list",
      "de''cocms tools call COLLECTION_VIRTUAL_MCP_CREATE --org example-org -d '{}'",
      "d\\ecocms tools call COLLECTION_VIRTUAL_MCP_CREATE --org example-org",
      '"deco"cms tools call COLLECTION_VIRTUAL_MCP_CREATE --org example-org',
    ]) {
      expect(await decide(command)).toMatchObject(denied);
    }
  });

  test("leaves research calls and other commands to the normal gate", async () => {
    expect(
      await decide(
        `decocms tools call web_search --org example-org -d '{"query":"x"}'`,
      ),
    ).toEqual({});
    expect(await decide("git status")).toEqual({});
  });

  test("is mounted only for a plan-mode CLI run", () => {
    const hooks = (overrides: Partial<HarnessStreamInputWire>) =>
      options(overrides).hooks?.PreToolUse ?? [];
    const cli = { studioCli: { org: "example-org" } };
    expect(hooks({ mode: "plan", ...cli })).toContain(planModeStudioCliHook);
    expect(hooks({ mode: "plan" })).not.toContain(planModeStudioCliHook);
    expect(hooks({ mode: "default", ...cli })).not.toContain(
      planModeStudioCliHook,
    );
  });
});

describe("permission callback", () => {
  const decide = (mode: "default" | "plan", toolName: string) =>
    options({ mode }).canUseTool!(
      toolName,
      { q: 1 },
      {
        signal: new AbortController().signal,
        toolUseID: "call-1",
        requestId: "r",
      },
    );

  test("is always set, since it is what offers AskUserQuestion", () => {
    expect(options().canUseTool).toBeDefined();
  });

  test("allows outside plan mode and denies changes in it", async () => {
    expect(await decide("default", "Bash")).toEqual({
      behavior: "allow",
      updatedInput: { q: 1 },
    });
    expect(await decide("plan", "Bash")).toMatchObject({ behavior: "deny" });
    expect(await decide("plan", "mcp__studio__web_search")).toMatchObject({
      behavior: "allow",
    });
  });
});

describe("studioCli runs", () => {
  const studio = {
    url: "https://studio.example/api/example-org/mcp/thread/thrd_1",
    headers: { Authorization: "Bearer k" },
    expiresAt: 1,
  };
  const linear = {
    name: "linear",
    url: "https://studio.example/api/example-org/mcp/conn_1",
    headers: { Authorization: "Bearer k" },
  };
  const cliInput = (overrides: Partial<HarnessStreamInputWire> = {}) =>
    input({
      mcp: studio,
      orgMcps: [linear],
      studioCli: { org: "example-org" },
      ...overrides,
    });
  const cliOptions = (overrides: Partial<HarnessStreamInputWire> = {}) =>
    buildOptions({
      input: cliInput(overrides),
      sessionId: "11111111-1111-5111-8111-111111111111",
      resume: false,
      studioCliHome: "/tmp/studio-cli-example",
    });

  test("mounts the org's servers but not Studio's", () => {
    expect(mcpServersFor(cliInput())).toEqual({
      linear: { type: "http", url: linear.url, headers: linear.headers },
    });
    expect(cliOptions({ orgMcps: [] }).mcpServers).toBeUndefined();
  });

  test("has no Studio MCP to preflight; without the field the preflight is unchanged", () => {
    const failed = [{ name: "studio", status: "failed" }];
    expect(studioMcpPreflight(cliInput(), failed)).toBe(null);
    expect(studioMcpPreflight(input({ mcp: studio }), failed)).toBe(
      "studio=failed",
    );
  });

  test("points the CLI at the run's session dir and tells the model about it", () => {
    const opts = cliOptions();
    expect(opts.env?.DECOCMS_HOME).toBe("/tmp/studio-cli-example");
    expect(opts.env?.PATH).toBe(process.env.PATH);
    const append = (opts.systemPrompt as { append: string }).append;
    expect(append).toContain("decocms-studio skill");
    expect(append).toContain("`example-org`");
  });

  test("loads the image's decocms-studio plugin and strips DATA_DIR", () => {
    const prev = {
      plugin: process.env.DECOCMS_STUDIO_PLUGIN_DIR,
      plugins: process.env.CLAUDE_CODE_PLUGIN_DIRS,
      data: process.env.DATA_DIR,
    };
    const restore = (name: string, value: string | undefined) => {
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
    };
    try {
      const dir = mkdtempSync(join(tmpdir(), "studio-plugin-"));
      process.env.DECOCMS_STUDIO_PLUGIN_DIR = dir;
      process.env.CLAUDE_CODE_PLUGIN_DIRS = "/skills/org";
      process.env.DATA_DIR = "/data";
      const opts = cliOptions();
      expect(opts.plugins).toEqual([
        { type: "local", path: "/skills/org" },
        { type: "local", path: dir },
      ]);
      expect(opts.env).not.toHaveProperty("DATA_DIR");
      expect(options().plugins).toEqual([
        { type: "local", path: "/skills/org" },
      ]);
      process.env.DECOCMS_STUDIO_PLUGIN_DIR = join(dir, "missing");
      expect(cliOptions().plugins).toEqual([
        { type: "local", path: "/skills/org" },
      ]);
    } finally {
      restore("DECOCMS_STUDIO_PLUGIN_DIR", prev.plugin);
      restore("CLAUDE_CODE_PLUGIN_DIRS", prev.plugins);
      restore("DATA_DIR", prev.data);
    }
  });

  test("without the field, options are what they were", () => {
    const opts = buildOptions({
      input: input({ mcp: studio }),
      sessionId: "11111111-1111-5111-8111-111111111111",
      resume: false,
      studioCliHome: "/tmp/studio-cli-example",
    });
    expect(opts).not.toHaveProperty("env");
    expect((opts.systemPrompt as { append: string }).append).not.toContain(
      "decocms",
    );
    expect(Object.keys(opts.mcpServers ?? {})).toEqual(["studio"]);
  });

  describe("plan mode", () => {
    const decide = (
      command: string,
      overrides: Partial<HarnessStreamInputWire> = {},
      extra: Record<string, unknown> = {},
    ) =>
      cliOptions({ mode: "plan", ...overrides }).canUseTool!(
        "Bash",
        { command, ...extra },
        {
          signal: new AbortController().signal,
          toolUseID: "call-1",
          requestId: "r",
        },
      );

    test("allows a plain research-tool call", async () => {
      for (const name of ["web_search", "deep_research", "research_result"]) {
        expect(
          await decide(
            `decocms tools call ${name} --org example-org -d '{"query":"x"}'`,
          ),
        ).toMatchObject({ behavior: "allow" });
      }
    });

    test("denies every other command, tool, or shape", async () => {
      for (const command of [
        `decocms tools call TASK_BOARD_ITEM_CREATE --org example-org -d '{}'`,
        `decocms tools call web_search --org example-org -d '{}' && rm -rf .`,
        `decocms tools call web_search --org example-org -d @args.json`,
        `decocms api /api/example-org/fs/home/list`,
        "ls",
      ]) {
        expect(await decide(command)).toMatchObject({ behavior: "deny" });
      }
      expect(
        await decide(
          `decocms tools call web_search --org example-org`,
          {},
          { run_in_background: true },
        ),
      ).toMatchObject({ behavior: "deny" });
    });

    test("a run without the field does not allow the CLI", async () => {
      expect(
        await options({ mode: "plan" }).canUseTool!(
          "Bash",
          { command: "decocms tools call web_search --org example-org" },
          {
            signal: new AbortController().signal,
            toolUseID: "call-1",
            requestId: "r",
          },
        ),
      ).toMatchObject({ behavior: "deny" });
    });
  });
});

describe("userTurn", () => {
  const image = {
    type: "image" as const,
    source: {
      type: "base64" as const,
      media_type: "image/png" as const,
      data: "iVBORw0KGgo=",
    },
  };

  test("text only stays a plain string prompt", () => {
    expect(userTurn(input(), () => []).message.content).toBe("hi");
  });

  test("every turn is named, so its result can be told from another's", () => {
    const [first, second] = [userTurn(input()), userTurn(input())];
    expect(first.uuid).toBeString();
    expect(second.uuid).not.toBe(first.uuid);
  });

  test("images follow the text, which keeps its path line", () => {
    const text = "- a.png: /app/org/upload/a.png (tool URL: x)\n\nlook";
    const turn = userTurn(
      input({ userMessage: { parts: [{ type: "text", text }] } }),
      () => [image, image],
    );
    expect(turn.message.content).toEqual([
      { type: "text", text },
      image,
      image,
    ]);
  });

  test("a resumed turn carries the images and the continuation", () => {
    const content = userTurn(
      input({ resume: { reason: "pod evicted" } }),
      () => [image],
    ).message.content;
    expect(Array.isArray(content)).toBe(true);
    const [text, ...rest] = content as unknown[];
    expect((text as { text: string }).text).toContain("CONTINUING");
    expect(rest).toEqual([image]);
  });
});
