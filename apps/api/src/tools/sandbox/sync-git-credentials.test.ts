import { execFileSync, spawnSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, mock, test } from "bun:test";
import { sleep } from "@decocms/shared/std";
import {
  encodeSandboxStartError,
  SANDBOX_START_ERROR_CODES,
} from "@decocms/shared/sandbox-start-errors";
import type { StudioContext } from "../../core/studio-context";

const buildCloneInfo = mock(
  async (..._args: unknown[]): Promise<Record<string, string>> => {
    throw new Error(
      encodeSandboxStartError(
        SANDBOX_START_ERROR_CODES.githubConnectionMissing,
        "GitHub connection conn_1 no longer exists. Link acme/site again.",
      ),
    );
  },
);
const ensureGithubCloneToken = mock(async (_params: unknown) => {});

mock.module("../../shared/github-clone-info", () => ({
  buildCloneInfo,
  ensureGithubCloneToken,
}));

const {
  GitPushAuthError,
  parseRepositoryBinding,
  refreshSandboxGitCredentials,
  rotateGitCredentialWhileRunning,
  rotateReusedSandboxGitCredential,
} = await import("./sync-git-credentials");

const legacyRepoCtx = {
  organization: { id: "org_1" },
  storage: {
    connections: { findById: async () => null },
    // No repository row: these tests cover the legacy `mcp-github` path.
    repositories: { get: async () => null, findByRef: async () => null },
    gitProviderAccounts: { getUnscoped: async () => null },
  },
  db: {},
  vault: {},
} as unknown as StudioContext;

const bindingOf = (name: string) => ({
  url: `https://github.com/acme/${name}`,
  owner: "acme",
  name,
  connectionId: "conn_1",
});

const legacyRepo = bindingOf("site");

const ctxOnThread = (metadata: Record<string, unknown>) =>
  ({
    ...legacyRepoCtx,
    storage: {
      ...legacyRepoCtx.storage,
      connections: { findById: async () => ({ metadata: null }) },
      threads: {
        get: async () => ({ metadata }),
        getOrganizationId: () => "org_1",
      },
    },
  }) as unknown as StudioContext;

describe("parseRepositoryBinding", () => {
  test("returns public-clone repo without connectionId", () => {
    const repo = parseRepositoryBinding(
      {
        repository: {
          owner: "deco-sites",
          name: "baggagio-tanstack",
        },
      },
      [],
    );
    expect(repo?.owner).toBe("deco-sites");
    expect(repo?.connectionId).toBeUndefined();
  });

  test("returns null when connectionId is stale", () => {
    const repo = parseRepositoryBinding(
      {
        repository: {
          owner: "deco-sites",
          name: "baggagio-tanstack",
          connectionId: "conn_github",
        },
      },
      ["conn_other"],
    );
    expect(repo).toBeNull();
  });

  test("returns repo when connectionId is attached", () => {
    const repo = parseRepositoryBinding(
      {
        repository: {
          owner: "deco-sites",
          name: "baggagio-tanstack",
          connectionId: "conn_github",
        },
      },
      ["conn_github"],
    );
    expect(repo?.connectionId).toBe("conn_github");
  });
});

describe("GitPushAuthError", () => {
  test("is instanceof Error", () => {
    const err = new GitPushAuthError("nope");
    expect(err).toBeInstanceOf(Error);
    expect(err.name).toBe("GitPushAuthError");
  });
});

describe("refreshSandboxGitCredentials", () => {
  test("decodes buildCloneInfo's SANDBOX_START_ERROR_CODES prefix into a clean GitPushAuthError", async () => {
    const runner = {} as Parameters<typeof refreshSandboxGitCredentials>[1];

    await expect(
      refreshSandboxGitCredentials(
        legacyRepoCtx,
        runner,
        "handle_1",
        legacyRepo,
      ),
    ).rejects.toThrow(
      new GitPushAuthError(
        "GitHub connection conn_1 no longer exists. Link acme/site again.",
      ),
    );
  });
});

describe("rotateReusedSandboxGitCredential", () => {
  test("puts only the clone URL, minted without forcing a fresh token", async () => {
    const cloneUrl = "https://x-access-token:fresh@github.com/acme/site.git";
    buildCloneInfo.mockImplementationOnce(async () => ({
      cloneUrl,
      gitUserName: "someone",
      gitUserEmail: "someone@example.com",
    }));
    ensureGithubCloneToken.mockClear();
    const requests: { path: string; init: RequestInit }[] = [];
    const runner = {
      proxyDaemonRequest: async (
        _handle: string,
        path: string,
        init: RequestInit,
      ) => {
        requests.push({ path, init });
        return new Response("{}");
      },
    } as unknown as Parameters<typeof rotateReusedSandboxGitCredential>[1];

    await rotateReusedSandboxGitCredential(
      legacyRepoCtx,
      runner,
      "handle_1",
      undefined,
      legacyRepo,
    );

    expect(ensureGithubCloneToken.mock.calls[0]?.[0]).toMatchObject({
      forceRefresh: false,
    });
    expect(buildCloneInfo.mock.calls.at(-1)?.[5]).toEqual({
      bufferMs: 30 * 60_000,
    });
    expect(requests).toHaveLength(1);
    expect(requests[0]?.path).toBe("/_sandbox/config");
    expect(JSON.parse(String(requests[0]?.init.body))).toEqual({
      git: { repository: { cloneUrl } },
    });
  });

  test("surfaces a rejected config request", async () => {
    buildCloneInfo.mockImplementationOnce(async () => ({
      cloneUrl: "https://x-access-token:fresh@github.com/acme/site.git",
      gitUserName: "someone",
      gitUserEmail: "someone@example.com",
    }));
    const runner = {
      proxyDaemonRequest: async () => new Response("gone", { status: 410 }),
    } as unknown as Parameters<typeof rotateReusedSandboxGitCredential>[1];

    await expect(
      rotateReusedSandboxGitCredential(
        legacyRepoCtx,
        runner,
        "handle_1",
        undefined,
        legacyRepo,
      ),
    ).rejects.toThrow("(410)");
  });
});

describe("rotateGitCredentialWhileRunning", () => {
  test("keeps rotating until stopped, and survives a failed rotation", async () => {
    buildCloneInfo.mockImplementation(async () => ({
      cloneUrl: "https://x-access-token:fresh@github.com/acme/site.git",
      gitUserName: "someone",
      gitUserEmail: "someone@example.com",
    }));
    let puts = 0;
    const runner = {
      proxyDaemonRequest: async () =>
        ++puts === 1
          ? new Response("busy", { status: 503 })
          : new Response("{}"),
    } as unknown as Parameters<typeof rotateGitCredentialWhileRunning>[1];

    const stop = rotateGitCredentialWhileRunning(
      ctxOnThread({}),
      runner,
      "handle_1",
      "thread_1",
      legacyRepo,
      5,
    );
    await sleep(40);
    stop();
    const atStop = puts;
    await sleep(30);

    expect(atStop).toBeGreaterThanOrEqual(2);
    expect(puts).toBe(atStop);
    buildCloneInfo.mockReset();
  });
});

describe("a run with several checkouts", () => {
  const urlOf = (name: string, token: string) =>
    `https://x-access-token:${token}@github.com/acme/${name}.git`;
  const git = (args: string[]) =>
    execFileSync("git", args, { encoding: "utf8" }).trim();

  let root: string;
  let configs: unknown[];
  let commands: string[];
  let broken: string[];
  let onRequest: () => void;

  /** Runs a command as the daemon runs one that brings `env`: from the first
   *  checkout, with nothing else in its environment. */
  const runner = {
    proxyDaemonRequest: async (
      _handle: string,
      path: string,
      init: RequestInit,
    ) => {
      const body = JSON.parse(String(init.body));
      let exitCode: number | null = null;
      if (path === "/_sandbox/config") {
        configs.push(body);
      } else {
        commands.push(body.command);
        exitCode = spawnSync("/bin/bash", ["-c", body.command], {
          cwd: join(root, "repo"),
          env: body.env,
        }).status;
      }
      onRequest();
      return Response.json({ exitCode });
    },
  } as unknown as Parameters<typeof rotateReusedSandboxGitCredential>[1];

  const originOf = (name: string) =>
    git(["-C", join(root, "repos", name), "remote", "get-url", "origin"]);

  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), "git-rotation-"));
    configs = [];
    commands = [];
    broken = [];
    onRequest = () => {};
    git(["init", "-q", join(root, "repo")]);
    for (const name of ["api", "docs", "cloning"]) {
      const dir = join(root, "repos", name);
      git(["init", "-q", dir]);
      git(["-C", dir, "remote", "add", "origin", urlOf(name, "old")]);
      if (name !== "cloning") git(["-C", dir, "read-tree", "--empty"]);
    }
    buildCloneInfo.mockImplementation(async (_connectionId, _owner, name) => {
      if (broken.includes(String(name))) throw new Error(`no token: ${name}`);
      return { cloneUrl: urlOf(String(name), `new-${name}`) };
    });
  });

  afterEach(() => {
    buildCloneInfo.mockReset();
    rmSync(root, { recursive: true, force: true });
  });

  test("gives each one its own token, and leaves alone one still being cloned", async () => {
    await rotateReusedSandboxGitCredential(
      ctxOnThread({
        additionalRepositories: ["api", "docs", "cloning"].map(bindingOf),
      }),
      runner,
      "handle_1",
      "thread_1",
      legacyRepo,
    );

    expect(configs).toEqual([
      { git: { repository: { cloneUrl: urlOf("site", "new-site") } } },
    ]);
    expect(originOf("api")).toBe(urlOf("api", "new-api"));
    expect(originOf("docs")).toBe(urlOf("docs", "new-docs"));
    expect(originOf("cloning")).toBe(urlOf("cloning", "old"));
    // The daemon shows and logs a command's text.
    expect(commands.join("\n")).not.toContain("new-");
  });

  test("renews the others when one has no token", async () => {
    const rotate = () =>
      rotateReusedSandboxGitCredential(
        ctxOnThread({ additionalRepositories: ["api", "docs"].map(bindingOf) }),
        runner,
        "handle_1",
        "thread_1",
        legacyRepo,
      );

    broken = ["api"];
    await rotate();
    expect(configs).toHaveLength(1);
    expect(originOf("api")).toBe(urlOf("api", "old"));
    expect(originOf("docs")).toBe(urlOf("docs", "new-docs"));

    broken = ["site"];
    await expect(rotate()).rejects.toThrow("no token: site");
    expect(originOf("api")).toBe(urlOf("api", "new-api"));
  });

  test("renews the ones added after the run started", async () => {
    const metadata: Record<string, unknown> = {};
    const renewed = new Promise<void>((resolve) => {
      onRequest = () => {
        if (configs.length > 0 && commands.length > 0) resolve();
      };
    });
    const stop = rotateGitCredentialWhileRunning(
      ctxOnThread(metadata),
      runner,
      "handle_1",
      "thread_1",
      null,
      5,
    );
    // What TASK_ADD_REPO writes on the thread.
    Object.assign(metadata, {
      repository: legacyRepo,
      additionalRepositories: [bindingOf("api")],
    });
    await renewed;
    stop();

    expect(configs[0]).toEqual({
      git: { repository: { cloneUrl: urlOf("site", "new-site") } },
    });
    expect(originOf("api")).toBe(urlOf("api", "new-api"));
  });
});
