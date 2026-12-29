/**
 * Which tools a run's MCP endpoint serves, by run thread.
 *
 * The bug this encodes: reviewer runs were told to finish by calling
 * `TASK_BOARD_REVIEW_DECISION` and never had it — reviews reached a verdict and
 * threw it away, leaving the task stuck In Review. The narrow surface must stay
 * narrow for a WORKER run (an agent must not approve its own work), so the two
 * lists are distinguished by the thread title the board itself assigned.
 */
import { describe, expect, test } from "bun:test";
import { checkApiKeyPermission } from "@/auth/api-key-permissions";
import { botRolePermission } from "@/auth/bot-role";
import { selfToolGrantsFor } from "@/harnesses/org-mcp-grants";
import { runKeyPermissions } from "@/mcp-clients/virtual-mcp/mint-endpoint";
import { TOOL_BY_NAME } from "..";
import {
  REVIEW_RUN_TOOL_NAMES,
  JIRA_RUN_TOOL_NAMES,
  resolveRunCmsKeys,
  resolveRunOrgFsKeys,
  resolveRunScopedToolNames,
  resolveThreadToolNames,
  TASK_RUN_TOOL_NAMES,
  THREAD_TOOL_NAMES,
} from "./task-run-context";

describe("resolveThreadToolNames", () => {
  test("a Reviewer run can record its decision", () => {
    expect(resolveThreadToolNames({ title: "Reviewer: Add an H1" })).toContain(
      "TASK_BOARD_REVIEW_DECISION",
    );
  });

  // An in-flight run from the two-reviewer era must not lose the decision tool
  // mid-run: unrecognised, its verdict has nowhere to go and the card stays In
  // Review forever.
  for (const legacy of ["QA Agent", "Code Reviewer"]) {
    test(`a ${legacy} run from before the merge still can`, () => {
      expect(
        resolveThreadToolNames({ title: `${legacy}: Add an H1` }),
      ).toContain("TASK_BOARD_REVIEW_DECISION");
    });
  }

  // The invariant the narrow list exists for: the worker must not be able to
  // approve or bounce its own work.
  test("a Super Agent run cannot record a review decision", () => {
    const names = resolveThreadToolNames({ title: "Super Agent: Add an H1" });
    expect(names).toEqual(THREAD_TOOL_NAMES);
    expect(names).not.toContain("TASK_BOARD_REVIEW_DECISION");
    expect(names).not.toContain("TASK_BOARD_PROMOTE_TO_PRODUCTION");
  });

  test("a chat, an unknown title, or a missing thread gets the chat surface", () => {
    for (const title of [null, undefined, "", "Some chat"]) {
      expect(resolveThreadToolNames({ title })).toEqual(THREAD_TOOL_NAMES);
    }
    expect(resolveThreadToolNames(null)).toEqual(THREAD_TOOL_NAMES);
  });

  // What Decopilot gave a chat as built-ins, now over MCP (spec §4).
  test("every chat gets the ported built-ins and the Studio tools it used", () => {
    for (const name of [
      "generate_image",
      "web_search",
      "deep_research",
      "suggest_task",
      "update_interests",
      "COLLECTION_THREADS_LIST",
      "COLLECTION_THREADS_GET",
      "COLLECTION_THREAD_MESSAGES_LIST",
      "TASK_BOARD_ITEM_CREATE",
      "COLLECTION_VIRTUAL_MCP_CREATE",
      "COLLECTION_CONNECTIONS_LIST",
      "COLLECTION_CONNECTIONS_GET",
    ] as const) {
      expect(THREAD_TOOL_NAMES).toContain(name);
    }
  });

  // `TASK_ADD_REPO` replaced `load_repo`, so a chat needs it as much as a run.
  test("the chat surface includes the whole task-run surface", () => {
    for (const name of TASK_RUN_TOOL_NAMES) {
      expect(THREAD_TOOL_NAMES).toContain(name);
    }
  });

  // Decopilot only ran these behind an approval, which this path lacks.
  test("a chat cannot rewrite the board's prompts", () => {
    for (const name of [
      "TASK_BOARD_PROMPT_UPSERT",
      "TASK_BOARD_PROMPT_DELETE",
    ] as const) {
      expect(THREAD_TOOL_NAMES).not.toContain(name);
    }
  });

  // `toolSubsetMCP` skips unknown names, so a typo would silently drop a tool.
  test("every name a thread can be served is a registered tool", () => {
    for (const name of [
      ...THREAD_TOOL_NAMES,
      ...REVIEW_RUN_TOOL_NAMES,
      ...JIRA_RUN_TOOL_NAMES,
    ]) {
      expect(TOOL_BY_NAME.has(name)).toBe(true);
    }
  });

  // The Super Agent on Claude Code reaches Studio and Jira directly, not
  // through the connection search/call gateway.
  test("a chat gets the Studio catalog, Jira included", () => {
    for (const name of JIRA_RUN_TOOL_NAMES) {
      expect(THREAD_TOOL_NAMES).toContain(name);
    }
    expect(THREAD_TOOL_NAMES.length).toBe(TOOL_BY_NAME.size - 4);
  });

  test("a chat's run-scoped tools are only its task-run ones", () => {
    const scoped = resolveRunScopedToolNames({ title: "Some chat" });
    expect([...scoped]).toEqual([...TASK_RUN_TOOL_NAMES]);
    expect(scoped.has("JIRA_COMMENT_ADD")).toBe(false);
    expect(scoped.has("COLLECTION_VIRTUAL_MCP_DELETE")).toBe(false);
  });

  // The dispatch tells any run with no repository to call it (`sandboxStateInstruction`).
  test("every run's key carries TASK_ADD_REPO, whatever the dispatcher's role", () => {
    for (const thread of [
      { title: "Some chat" },
      { title: "Super Agent: Add an H1" },
      { title: "Reviewer: Add an H1" },
      { title: "Jira EX-12: x", metadata: { source: "jira" } },
      null,
    ]) {
      expect(resolveRunScopedToolNames(thread).has("TASK_ADD_REPO")).toBe(true);
    }
  });

  test("a Jira run's tools come with the run", () => {
    const scoped = resolveRunScopedToolNames({
      title: "Jira EX-12: x",
      metadata: { source: "jira" },
    });
    expect(scoped.has("JIRA_COMMENT_ADD")).toBe(true);
  });

  // A reviewer needs to FIND the PR as well as rule on it: `enable_tool` came
  // back `not_found` for this one too, in every observed review.
  test("a reviewer can look up the task's PR", () => {
    expect(REVIEW_RUN_TOOL_NAMES).toContain("TASK_BOARD_ITEM_PRS_GET");
  });

  // Inverted from "a task run can look up the PR it opened". The board no
  // longer takes the run's word for its PR — it finds it by the branch the run
  // was given (`pr-by-branch.ts`), so a Super Agent run needs no PR tool.
  test("a task run does not look up its own PR", () => {
    expect(TASK_RUN_TOOL_NAMES).not.toContain("TASK_BOARD_ITEM_PRS_GET");
  });

  test("the review surface only ADDS to the narrow one", () => {
    for (const name of TASK_RUN_TOOL_NAMES) {
      expect(REVIEW_RUN_TOOL_NAMES).toContain(name);
    }
    expect(REVIEW_RUN_TOOL_NAMES).toHaveLength(TASK_RUN_TOOL_NAMES.length + 2);
  });

  // The card behind a Jira-triggered run is only its anchor. Serving the board
  // tools there would let the agent update a card nobody reads instead of the
  // issue everybody does — so the Jira surface has none of them.
  test("a Jira-triggered run gets the issue's tools and none of the board's", () => {
    const names = resolveThreadToolNames({
      title: "Jira EX-12: Fix the checkout button",
      metadata: { source: "jira" },
    });
    expect(names).toEqual(JIRA_RUN_TOOL_NAMES);
    expect(names).toContain("JIRA_COMMENT_ADD");
    expect(names.some((n: string) => n.startsWith("TASK_BOARD_"))).toBe(false);
  });

  test("the Jira stamp wins over a title that looks like a reviewer's", () => {
    expect(
      resolveThreadToolNames({
        title: "Reviewer: EX-12",
        metadata: { source: "jira" },
      }),
    ).toEqual(JIRA_RUN_TOOL_NAMES);
  });
});

/**
 * The run's KEY has to authorize everything the run's SERVER serves.
 *
 * These are two independent halves and they drifted: the key was minted from a
 * hardcoded `REVIEW_RUN_TOOL_NAMES` on the reasoning that it was a superset of
 * every run kind, which stopped being true the moment the Jira kind existed.
 * The endpoint served `JIRA_COMMENT_ADD`, the key did not authorize it, and the
 * first production Jira run did all its work and then got
 * "Access denied to: JIRA_COMMENT_ADD" on the one call that reports back.
 *
 * Asserted over every kind rather than for Jira alone, so a FOURTH kind cannot
 * reintroduce it.
 */
describe("a run's key covers the surface its endpoint serves", () => {
  const threads = {
    worker: { title: "Super Agent: Add an H1" },
    chat: { title: "Some chat" },
    reviewer: { title: "Reviewer: Add an H1" },
    jira: { title: "Jira ABC-1: x", metadata: { source: "jira" as const } },
  };

  for (const [kind, thread] of Object.entries(threads)) {
    test(`${kind}`, () => {
      const served = resolveThreadToolNames(thread);
      const authorized = runKeyPermissions({
        toolNames: served,
        grants: {},
      }).self;
      for (const tool of served) expect(authorized).toContain(tool);
    });
  }

  // The half that actually broke, stated on its own so the reason survives.
  test("a Jira run may comment on its issue", () => {
    expect(
      runKeyPermissions({
        toolNames: resolveThreadToolNames(threads.jira),
        grants: {},
      }).self,
    ).toContain("JIRA_COMMENT_ADD");
  });

  // Inverted: the reviewer list is no longer a superset of every kind, so
  // nothing may mint a key from it again.
  test("the reviewer list does not cover a Jira run", () => {
    expect(REVIEW_RUN_TOOL_NAMES).not.toContain("JIRA_COMMENT_ADD");
    expect(JIRA_RUN_TOOL_NAMES).toContain("JIRA_COMMENT_ADD");
  });
});

describe("resolveRunCmsKeys", () => {
  test("a chat or Super Agent run asks for CMS read and write, the member editor permissions and settings, never publish", () => {
    for (const thread of [
      { title: "Some chat" },
      { title: "Super Agent: Add an H1" },
      null,
    ]) {
      const keys = resolveRunCmsKeys(thread);
      expect(keys).toEqual([
        "CMS_READ",
        "CMS_WRITE",
        "editor:site.read",
        "editor:draft.write",
        "plp:read",
        "product-match:read",
        "analytics:settings.read",
        "editor:settings.write",
      ]);
      for (const denied of [
        "CMS_PUBLISH",
        "editor:site.publish",
        "editor:release.rollback",
      ]) {
        expect(keys).not.toContain(denied);
      }
    }
  });

  test("reviewer and Jira runs ask for none", () => {
    expect(resolveRunCmsKeys({ title: "Reviewer: Add an H1" })).toEqual([]);
    expect(
      resolveRunCmsKeys({
        title: "Jira ABC-1: x",
        metadata: { source: "jira" },
      }),
    ).toEqual([]);
  });

  // Resource keys of an HTTP API, not tools: the endpoint must not serve them.
  test("the CMS keys are not on any served surface", () => {
    for (const key of [
      "CMS_READ",
      "CMS_WRITE",
      "CMS_PUBLISH",
      "editor:site.read",
      "editor:draft.write",
      "editor:settings.write",
    ]) {
      expect(THREAD_TOOL_NAMES as readonly string[]).not.toContain(key);
    }
  });
});

describe("resolveRunOrgFsKeys", () => {
  test("a chat or Super Agent run asks for org-fs read and write", () => {
    for (const thread of [
      { title: "Some chat" },
      { title: "Super Agent: Add an H1" },
      null,
    ]) {
      expect(resolveRunOrgFsKeys(thread)).toEqual([
        "ORG_FS_READ",
        "ORG_FS_WRITE",
      ]);
    }
  });

  test("reviewer and Jira runs ask for none", () => {
    expect(resolveRunOrgFsKeys({ title: "Reviewer: Add an H1" })).toEqual([]);
    expect(
      resolveRunOrgFsKeys({
        title: "Jira ABC-1: x",
        metadata: { source: "jira" },
      }),
    ).toEqual([]);
  });

  test("the org-fs keys are not on any served surface", () => {
    for (const key of ["ORG_FS_READ", "ORG_FS_WRITE"]) {
      expect(THREAD_TOOL_NAMES as readonly string[]).not.toContain(key);
    }
  });

  // The bug: a bot's chat run (Dex answering on WhatsApp) sent an image by
  // its home path and got "needs permission to read the organization's files
  // (ORG_FS_READ)". The run's key is an API key, so its allowlist is the whole
  // decision and the members' basic-usage grant never reached it.
  test("a bot member's chat run key may read and write the org's files", () => {
    const authority = { role: "bot", roleStatements: [botRolePermission()] };
    const thread = { title: "WhatsApp" };
    const key = runKeyPermissions({
      toolNames: [
        ...selfToolGrantsFor({
          ...authority,
          toolNames: resolveThreadToolNames(thread),
          runScoped: resolveRunScopedToolNames(thread),
        }),
        ...selfToolGrantsFor({
          ...authority,
          toolNames: resolveRunOrgFsKeys(thread),
          runScoped: new Set(),
        }),
      ],
      grants: {},
    });
    expect(checkApiKeyPermission(key, { self: ["ORG_FS_READ"] })).toBe(true);
    expect(checkApiKeyPermission(key, { self: ["ORG_FS_WRITE"] })).toBe(true);
  });
});
