import { describe, expect, test } from "bun:test";
import { buildCodingWorkspacePrompt } from "./coding-workspace-prompt";

describe("buildCodingWorkspacePrompt", () => {
  test("renders repo, branch, cwd, and repository link status", () => {
    const prompt = buildCodingWorkspacePrompt({
      repo: {
        owner: "deco",
        name: "site",
        linked: true,
      },
      branch: "feature/chat",
      cwd: "/repo",
      workspaceKind: "repository",
    });

    expect(prompt).toContain("<coding-workspace>");
    expect(prompt).toContain("Repository: deco/site");
    expect(prompt).toContain("Branch: feature/chat");
    expect(prompt).toContain("Working directory: /repo");
    expect(prompt).toContain("Repository linked: yes");
    expect(prompt).toContain(
      "Use the repository and working tree as the source of truth",
    );
    expect(prompt).toContain("Cite files as `path:line`");
  });

  test("omits unknown fields and never renders placeholder values", () => {
    const prompt = buildCodingWorkspacePrompt({
      workspaceKind: "unknown",
    });

    expect(prompt).toContain("<coding-workspace>");
    expect(prompt).not.toContain("Repository:");
    expect(prompt).not.toContain("Branch:");
    expect(prompt).not.toContain("Working directory:");
    expect(prompt).not.toContain("undefined");
    expect(prompt).not.toContain("null");
  });

  test("warns disconnected repository workspaces not to assume remote operations", () => {
    const prompt = buildCodingWorkspacePrompt({
      repo: {
        owner: "template",
        name: "starter",
        linked: false,
      },
      cwd: "/repo",
    });

    expect(prompt).toContain("Repository linked: no");
    expect(prompt).toContain(
      "do not assume authenticated remote operations are available",
    );
  });

  test("warns template workspaces not to assume remote operations even when linked", () => {
    const prompt = buildCodingWorkspacePrompt({
      repo: {
        owner: "template",
        name: "starter",
        linked: true,
      },
      workspaceKind: "template",
      cwd: "/repo",
    });

    expect(prompt).toContain("Repository linked: yes");
    expect(prompt).toContain(
      "do not assume authenticated remote operations are available",
    );
  });

  test("warns local workspaces not to assume remote operations even without repo metadata", () => {
    const prompt = buildCodingWorkspacePrompt({
      workspaceKind: "local",
      cwd: "/repo",
    });

    expect(prompt).not.toContain("Repository linked:");
    expect(prompt).toContain(
      "do not assume authenticated remote operations are available",
    );
  });

  test("warns local workspaces not to assume remote operations even when linked", () => {
    const prompt = buildCodingWorkspacePrompt({
      repo: {
        owner: "local",
        name: "workspace",
        linked: true,
      },
      workspaceKind: "local",
      cwd: "/repo",
    });

    expect(prompt).toContain("Repository linked: yes");
    expect(prompt).toContain(
      "do not assume authenticated remote operations are available",
    );
  });

  test("includes Deco CMS content rules only when isDecoSite is set", () => {
    const decoPrompt = buildCodingWorkspacePrompt({
      repo: { owner: "deco", name: "site", linked: true },
      workspaceKind: "repository",
      cwd: "/repo",
      isDecoSite: true,
    });
    expect(decoPrompt).toContain("This is a Deco CMS site");
    expect(decoPrompt).toContain(".deco/blocks/<encoded-key>.json");
    expect(decoPrompt).toContain("NEVER edit generated artifacts");
    expect(decoPrompt).toContain("blocks.gen.json");
    expect(decoPrompt).toContain("AGENTS.md");
  });

  test("omits Deco CMS content rules for non-deco or unverified workspaces", () => {
    for (const input of [
      undefined,
      { workspaceKind: "local" as const },
      // A repo workspace that was NOT confirmed to be a deco site.
      {
        repo: { owner: "deco", name: "site", linked: true },
        workspaceKind: "repository" as const,
        cwd: "/repo",
      },
      // Explicitly not a deco site.
      {
        repo: { owner: "acme", name: "app", linked: true },
        workspaceKind: "repository" as const,
        cwd: "/repo",
        isDecoSite: false,
      },
    ]) {
      const prompt = buildCodingWorkspacePrompt(input);
      expect(prompt).not.toContain("This is a Deco CMS site");
      expect(prompt).not.toContain(".deco/blocks/<encoded-key>.json");
      expect(prompt).not.toContain("NEVER edit generated artifacts");
    }
  });

  test("Blocks v8 sites send content to the editor draft, not .deco/blocks", () => {
    for (const isDecoSite of [true, false, undefined]) {
      const prompt = buildCodingWorkspacePrompt({
        repo: { owner: "deco", name: "site", linked: true },
        workspaceKind: "repository",
        cwd: "/repo",
        isDecoSite,
        blocksV8: true,
      });
      expect(prompt).toContain("This is a Blocks v8 site");
      expect(prompt).toContain("`edit_open_draft`");
      expect(prompt).toContain("JSON Pointer");
      expect(prompt).toContain(
        "Do not write the draft yourself with `content_rpc`",
      );
      expect(prompt).not.toContain("blocks.apply");
      expect(prompt).toContain("App Context");
      expect(prompt).toContain("Never call `publish` or `rollback`");
      expect(prompt).toContain("do not fall back to editing repository files");
      // No card in the chat shows the outcome: the model tells the person.
      expect(prompt).toContain("No card in this chat shows the result");
      expect(prompt).toContain("The last change handed from the chat");
      expect(prompt).not.toContain("card in this chat says");
      expect(prompt).toContain("Code changes");
      // The v7 rules would send content to the stale repository copy.
      expect(prompt).not.toContain("This is a Deco CMS site");
      expect(prompt).not.toContain(
        "Edit ONLY the matching `.deco/blocks/*.json`",
      );
    }
  });

  test("blocksV8: false keeps the repository content rules", () => {
    const prompt = buildCodingWorkspacePrompt({
      repo: { owner: "deco", name: "site", linked: true },
      workspaceKind: "repository",
      cwd: "/repo",
      isDecoSite: true,
      blocksV8: false,
    });
    expect(prompt).toContain("This is a Deco CMS site");
    expect(prompt).not.toContain("This is a Blocks v8 site");
  });

  test("does not include Decopilot-only tool vocabulary", () => {
    const prompt = buildCodingWorkspacePrompt({
      repo: {
        owner: "deco",
        name: "site",
        linked: true,
      },
    });

    expect(prompt).not.toContain("<available-agents>");
    expect(prompt).not.toContain("<available-prompts>");
    expect(prompt).not.toContain("<connections-usage>");
    expect(prompt).not.toContain("enable_tool");
    expect(prompt).not.toContain("read_prompt");
    expect(prompt).not.toContain("todo_write");
  });

  test("tells an Editor v8 project to push the section schema for its draft", () => {
    const prompt = buildCodingWorkspacePrompt({
      branch: "dev-abc123",
      cwd: "/repo",
      editorV8: true,
    });
    expect(prompt).toContain("npx deco schema push --draft dev-abc123");

    for (const branch of [undefined, "sandbox/thread-thrd_1-conn_1"]) {
      expect(
        buildCodingWorkspacePrompt({ branch, cwd: "/repo", editorV8: true }),
      ).not.toContain("deco schema push");
    }
    expect(
      buildCodingWorkspacePrompt({ branch: "dev-abc123", cwd: "/repo" }),
    ).not.toContain("deco schema push");
  });
});
