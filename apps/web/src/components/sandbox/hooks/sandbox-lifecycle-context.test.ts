import { describe, expect, test } from "bun:test";
import {
  shouldAutoStart,
  shouldAdoptBranch,
  shouldSelfHeal,
  shouldWakeUnreachable,
  computeDrawerStatus,
  buildSandboxStartArgs,
  overlayThreadSandboxMap,
  deriveStartError,
  isRetryableClaimFailure,
  shouldAutoRetryClaim,
  reconcileClaimRetryEpisode,
  MAX_CLAIM_AUTO_RETRIES,
  resolvePreviewUrl,
  sandboxPreviewKey,
} from "./sandbox-lifecycle-context";
import type { SandboxRecord } from "@decocms/shared/sdk/types";

const entry = (
  handle = "h1",
  url: string | null = "https://example/preview",
): SandboxRecord => ({
  sandboxHandle: handle,
  previewUrl: url,
});

describe("shouldAutoStart", () => {
  const base = {
    executionEnabled: true,
    sandboxAvailable: true,
    hasActiveRepository: true,
    userId: "u1",
    branch: "main",
    vmEntry: null,
    userStopped: false,
    isPending: false,
    attempted: false,
    sessionRuntime: "sandbox" as const,
  };

  test("all conditions met → true", () => {
    expect(shouldAutoStart(base)).toBe(true);
  });

  // A self-hosted install without a sandbox provider: a new draft on a project
  // without Fast Preview is a sandbox session, and its start can only fail.
  test("a deployment without a sandbox provider → false", () => {
    expect(shouldAutoStart({ ...base, sandboxAvailable: false })).toBe(false);
  });

  test("a cms session → false (sandbox-less mode never auto-boots)", () => {
    expect(shouldAutoStart({ ...base, sessionRuntime: "cms" })).toBe(false);
  });

  // The regression: an unloaded project row read as the project default, and
  // acting on that guess fired SANDBOX_START for a `cms` thread.
  test("an unknown runtime → false (never boot on a guess)", () => {
    expect(shouldAutoStart({ ...base, sessionRuntime: null })).toBe(false);
  });

  test("disabled execution boundary → false", () => {
    expect(shouldAutoStart({ ...base, executionEnabled: false })).toBe(false);
  });

  test("no github repo → false", () => {
    expect(shouldAutoStart({ ...base, hasActiveRepository: false })).toBe(
      false,
    );
  });

  test("no userId → false", () => {
    expect(shouldAutoStart({ ...base, userId: null })).toBe(false);
  });

  // Inverted from "no branch → true": letting the server mint the branch here
  // raced COLLECTION_THREADS_CREATE's own mint and leaked an orphan sandbox
  // (see shouldAutoStart). Only the user-driven start() may go branchless.
  test("no branch → false (never let SANDBOX_START mint a branch)", () => {
    expect(shouldAutoStart({ ...base, branch: null })).toBe(false);
  });

  test("vmEntry already present → false", () => {
    expect(
      shouldAutoStart({
        ...base,
        vmEntry: entry(),
      }),
    ).toBe(false);
  });

  test("user stopped → false", () => {
    expect(shouldAutoStart({ ...base, userStopped: true })).toBe(false);
  });

  test("start already pending → false", () => {
    expect(shouldAutoStart({ ...base, isPending: true })).toBe(false);
  });

  test("already attempted for this branch → false", () => {
    expect(shouldAutoStart({ ...base, attempted: true })).toBe(false);
  });
});

describe("shouldAdoptBranch", () => {
  const base = {
    threadLoaded: true,
    isOwner: true,
    hasActiveRepository: true,
    branch: null as string | null,
    attempted: false,
  };

  test("loaded repo-backed thread with no branch → true", () => {
    expect(shouldAdoptBranch(base)).toBe(true);
  });

  // The whole point: shouldAutoStart refuses to start without a branch, so
  // without this these threads would never boot a preview at all.
  test("already has a branch → false", () => {
    expect(shouldAdoptBranch({ ...base, branch: "rafael-z9x1cbam" })).toBe(
      false,
    );
  });

  // A null branch on an unresolved row means "not known yet", not "none" —
  // minting here would race COLLECTION_THREADS_CREATE all over again.
  test("thread row not loaded → false", () => {
    expect(shouldAdoptBranch({ ...base, threadLoaded: false })).toBe(false);
  });

  test("teammate's thread → false (their row stays read-only)", () => {
    expect(shouldAdoptBranch({ ...base, isOwner: false })).toBe(false);
  });

  test("no repo → false (nothing to clone, so no branch is needed)", () => {
    expect(shouldAdoptBranch({ ...base, hasActiveRepository: false })).toBe(
      false,
    );
  });

  test("already adopted for this thread → false", () => {
    expect(shouldAdoptBranch({ ...base, attempted: true })).toBe(false);
  });
});

describe("shouldSelfHeal", () => {
  const base = {
    executionEnabled: true,
    notFound: true,
    deadVmId: "vm-dead",
    lastDeadVmId: null as string | null,
    isPending: false,
    userStopped: false,
  };

  test("fresh dead vm → true", () => {
    expect(shouldSelfHeal(base)).toBe(true);
  });

  test("disabled execution boundary → false", () => {
    expect(shouldSelfHeal({ ...base, executionEnabled: false })).toBe(false);
  });

  test("not notFound → false", () => {
    expect(shouldSelfHeal({ ...base, notFound: false })).toBe(false);
  });

  test("no deadVmId → false", () => {
    expect(shouldSelfHeal({ ...base, deadVmId: null })).toBe(false);
  });

  test("already reprovisioned for this vm → false", () => {
    expect(shouldSelfHeal({ ...base, lastDeadVmId: "vm-dead" })).toBe(false);
  });

  test("start already pending → false", () => {
    expect(shouldSelfHeal({ ...base, isPending: true })).toBe(false);
  });

  test("user stopped → false", () => {
    expect(shouldSelfHeal({ ...base, userStopped: true })).toBe(false);
  });
});

describe("shouldWakeUnreachable", () => {
  const base = {
    executionEnabled: true,
    unreachable: true,
    vmId: "vm-paused",
    lastWokenVmId: null,
    isPending: false,
    userStopped: false,
  };

  test("wakes a sandbox on record whose daemon stopped answering", () => {
    expect(shouldWakeUnreachable(base)).toBe(true);
  });

  test("not while the daemon answers", () => {
    expect(shouldWakeUnreachable({ ...base, unreachable: false })).toBe(false);
  });

  test("not without a sandbox on record", () => {
    expect(shouldWakeUnreachable({ ...base, vmId: null })).toBe(false);
  });

  test("once per unreachable episode", () => {
    expect(shouldWakeUnreachable({ ...base, lastWokenVmId: "vm-paused" })).toBe(
      false,
    );
  });

  test("not while a start is in flight, stopped by the user, or execution is off", () => {
    expect(shouldWakeUnreachable({ ...base, isPending: true })).toBe(false);
    expect(shouldWakeUnreachable({ ...base, userStopped: true })).toBe(false);
    expect(shouldWakeUnreachable({ ...base, executionEnabled: false })).toBe(
      false,
    );
  });
});

describe("buildSandboxStartArgs", () => {
  test("includes branch and thread without a caller-controlled provider", () => {
    expect(buildSandboxStartArgs("vmcp1", "main", "thread-1")).toEqual({
      virtualMcpId: "vmcp1",
      branch: "main",
      threadId: "thread-1",
    });
  });

  test("omits branch and thread when absent", () => {
    expect(buildSandboxStartArgs("vmcp1", null, null)).toEqual({
      virtualMcpId: "vmcp1",
    });
  });
});

describe("computeDrawerStatus", () => {
  test("suspended → suspended", () => {
    expect(computeDrawerStatus({ kind: "suspended" })).toBe("suspended");
  });

  test("starting → starting", () => {
    expect(computeDrawerStatus({ kind: "starting" })).toBe("starting");
  });

  test("iframe → running", () => {
    expect(
      computeDrawerStatus({ kind: "iframe", previewUrl: "https://x" }),
    ).toBe("running");
  });

  test("errored → errored", () => {
    expect(
      computeDrawerStatus({
        kind: "errored",
        error: { code: null, message: "boom" },
      }),
    ).toBe("errored");
  });
});

describe("overlayThreadSandboxMap", () => {
  const branch = "thread:t1/conn_1";
  const threadMap = {
    owner: { [branch]: { "agent-sandbox": entry("the-one") } },
  } as never;

  test("re-keys the thread owner's record onto the viewer", () => {
    // A thread has ONE sandbox, recorded under its creator and resolved
    // server-side for whoever opens the thread (resolveSandboxUserId). The
    // viewer-keyed lookups downstream must find it, or auto-start boots a
    // second sandbox on the same git branch.
    const result = overlayThreadSandboxMap({
      agentSandboxMap: undefined,
      threadSandboxMap: threadMap,
      userId: "viewer",
      ownerId: "owner",
      branch,
    });
    expect(result?.viewer?.[branch]?.["agent-sandbox"]?.sandboxHandle).toBe(
      "the-one",
    );
  });

  test("own thread: ownerId absent falls back to the viewer", () => {
    const result = overlayThreadSandboxMap({
      agentSandboxMap: undefined,
      threadSandboxMap: {
        me: { [branch]: { "agent-sandbox": entry("mine") } },
      } as never,
      userId: "me",
      ownerId: null,
      branch,
    });
    expect(result?.me?.[branch]?.["agent-sandbox"]?.sandboxHandle).toBe("mine");
  });

  test("keeps sibling branches on the agent's map", () => {
    const agentMap = {
      viewer: { main: { "agent-sandbox": entry("agent") } },
    } as never;
    const result = overlayThreadSandboxMap({
      agentSandboxMap: agentMap,
      threadSandboxMap: threadMap,
      userId: "viewer",
      ownerId: "owner",
      branch,
    });
    expect(result?.viewer?.main?.["agent-sandbox"]?.sandboxHandle).toBe(
      "agent",
    );
    expect(result?.viewer?.[branch]?.["agent-sandbox"]?.sandboxHandle).toBe(
      "the-one",
    );
  });

  test("no entry for this branch → the agent's map, unchanged reference", () => {
    const agentMap = {
      viewer: { main: { "agent-sandbox": entry("agent") } },
    } as never;
    expect(
      overlayThreadSandboxMap({
        agentSandboxMap: agentMap,
        threadSandboxMap: undefined,
        userId: "viewer",
        ownerId: "owner",
        branch,
      }),
    ).toBe(agentMap);
  });

  test("no userId / no branch → passthrough", () => {
    expect(
      overlayThreadSandboxMap({
        agentSandboxMap: undefined,
        threadSandboxMap: threadMap,
        userId: null,
        ownerId: "owner",
        branch,
      }),
    ).toBeUndefined();
  });
});

describe("deriveStartError", () => {
  const base = {
    mutationError: null,
    phase: null,
    startPending: false,
    // Default to exhausted so the failed-phase tests assert the terminal
    // surfacing; the not-exhausted (keep-booting) case is tested explicitly.
    claimRetryExhausted: true,
  } as const;

  test("no error, no failed phase → null (still booting)", () => {
    expect(deriveStartError(base)).toBeNull();
  });

  test("no sandbox provider → unavailable, before anything is asked", () => {
    expect(deriveStartError({ ...base, sandboxAvailable: false })).toEqual({
      code: "SANDBOX_UNAVAILABLE",
      message: "This Studio runs without a sandbox provider.",
    });
  });

  test("no sandbox provider wins over a rejected start", () => {
    expect(
      deriveStartError({
        ...base,
        sandboxAvailable: false,
        mutationError: { code: null, message: "boom" },
      })?.code,
    ).toBe("SANDBOX_UNAVAILABLE");
  });

  test("mutation rejection wins → surfaces the decoded error", () => {
    const mutationError = { code: null, message: "boom" };
    expect(deriveStartError({ ...base, mutationError })).toEqual(mutationError);
  });

  test("terminal claim-failed phase, retries exhausted → errored", () => {
    // Regression: a terminal claim failure arrives on the SSE lifecycle stream,
    // never as a SANDBOX_START rejection, so the preview used to spin on
    // "starting" forever. It must surface as a terminal error instead.
    expect(
      deriveStartError({
        ...base,
        phase: {
          kind: "failed",
          reason: "scheduling-timeout",
          message: "no capacity",
        },
      }),
    ).toEqual({ code: null, message: "no capacity" });
  });

  test("failed phase with auto-retry budget left → null (keep booting overlay)", () => {
    expect(
      deriveStartError({
        ...base,
        phase: {
          kind: "failed",
          reason: "scheduling-timeout",
          message: "no capacity",
        },
        claimRetryExhausted: false,
      }),
    ).toBeNull();
  });

  test("failed phase while a start is in flight → null (keep booting overlay)", () => {
    expect(
      deriveStartError({
        ...base,
        phase: { kind: "failed", reason: "unknown", message: "x" },
        startPending: true,
      }),
    ).toBeNull();
  });

  test("non-terminal phase (still provisioning) → null", () => {
    expect(
      deriveStartError({
        ...base,
        phase: { kind: "pulling-image", since: 0 },
      }),
    ).toBeNull();
  });

  test("ready phase → null", () => {
    expect(deriveStartError({ ...base, phase: { kind: "ready" } })).toBeNull();
  });
});

describe("isRetryableClaimFailure", () => {
  test("infra-transient reasons are retryable", () => {
    expect(isRetryableClaimFailure("scheduling-timeout")).toBe(true);
    expect(isRetryableClaimFailure("reconciler-error")).toBe(true);
    expect(isRetryableClaimFailure("claim-never-created")).toBe(true);
    expect(isRetryableClaimFailure("unknown")).toBe(true);
  });

  test("bad-image / crash-loop are NOT retryable (fail identically)", () => {
    expect(isRetryableClaimFailure("image-pull-backoff")).toBe(false);
    expect(isRetryableClaimFailure("crash-loop-backoff")).toBe(false);
  });
});

describe("shouldAutoRetryClaim", () => {
  const base = {
    executionEnabled: true,
    failedReason: "scheduling-timeout" as const,
    attempts: 0,
    isPending: false,
    userStopped: false,
    alreadyHandled: false,
  };

  test("retryable failure, budget left, not handled → true", () => {
    expect(shouldAutoRetryClaim(base)).toBe(true);
  });

  test("disabled execution boundary → false", () => {
    expect(shouldAutoRetryClaim({ ...base, executionEnabled: false })).toBe(
      false,
    );
  });

  test("not a failed phase (null reason) → false", () => {
    expect(shouldAutoRetryClaim({ ...base, failedReason: null })).toBe(false);
  });

  test("non-retryable reason → false", () => {
    expect(
      shouldAutoRetryClaim({ ...base, failedReason: "image-pull-backoff" }),
    ).toBe(false);
  });

  test("budget exhausted → false", () => {
    expect(
      shouldAutoRetryClaim({ ...base, attempts: MAX_CLAIM_AUTO_RETRIES }),
    ).toBe(false);
  });

  test("start already in flight → false", () => {
    expect(shouldAutoRetryClaim({ ...base, isPending: true })).toBe(false);
  });

  test("this episode already handled → false (fires once per episode)", () => {
    expect(shouldAutoRetryClaim({ ...base, alreadyHandled: true })).toBe(false);
  });

  test("user stopped → false", () => {
    expect(shouldAutoRetryClaim({ ...base, userStopped: true })).toBe(false);
  });
});

describe("reconcileClaimRetryEpisode", () => {
  test("same branch → returns the same reference (no reset)", () => {
    const prev = { branch: "main", count: 2, handled: true };
    expect(reconcileClaimRetryEpisode(prev, "main")).toBe(prev);
  });

  test("different branch → fresh budget", () => {
    // Regression: the lifecycle provider outlives a task switch, so a budget
    // exhausted by one branch's failed boot must not carry over and silently
    // skip auto-retry for a different branch's fresh boot.
    const prev = { branch: "main", count: 2, handled: true };
    expect(reconcileClaimRetryEpisode(prev, "feature-x")).toEqual({
      branch: "feature-x",
      count: 0,
      handled: false,
    });
  });

  test("null → a real branch resets too", () => {
    const prev = { branch: null, count: 1, handled: false };
    expect(reconcileClaimRetryEpisode(prev, "main")).toEqual({
      branch: "main",
      count: 0,
      handled: false,
    });
  });
});

describe("sandboxPreviewKey", () => {
  test("distinguishes branches of the same vmcp", () => {
    expect(sandboxPreviewKey("vm1", "main")).not.toBe(
      sandboxPreviewKey("vm1", "feat"),
    );
  });

  test("distinguishes the same branch across vmcps", () => {
    expect(sandboxPreviewKey("vm1", "main")).not.toBe(
      sandboxPreviewKey("vm2", "main"),
    );
  });

  test("a null branch is its own key, not a wildcard", () => {
    expect(sandboxPreviewKey("vm1", null)).toBe("vm1::");
    expect(sandboxPreviewKey("vm1", null)).not.toBe(
      sandboxPreviewKey("vm1", "main"),
    );
  });
});

describe("resolvePreviewUrl", () => {
  const KEY = sandboxPreviewKey("vm1", "main");
  const SEED = { key: KEY, url: "https://claimed.example" };

  test("the recorded entry wins over a seed", () => {
    expect(
      resolvePreviewUrl({
        vmEntry: entry("h1", "https://recorded.example"),
        seeded: SEED,
        key: KEY,
      }),
    ).toBe("https://recorded.example");
  });

  test("falls back to the claim seed while the entity query is stale", () => {
    // The window this exists for: the daemon is up and SANDBOX_START already
    // returned its URL, but sandboxMap hasn't been refetched yet.
    expect(resolvePreviewUrl({ vmEntry: null, seeded: SEED, key: KEY })).toBe(
      "https://claimed.example",
    );
  });

  test("falls back when an entry exists but carries no previewUrl", () => {
    expect(
      resolvePreviewUrl({
        vmEntry: entry("h1", null),
        seeded: SEED,
        key: KEY,
      }),
    ).toBe("https://claimed.example");
  });

  test("ignores a seed claimed for another branch", () => {
    // Guards the real hazard: painting the previous branch's sandbox after a
    // switch. Stale seeds are scoped out, never reset.
    expect(
      resolvePreviewUrl({
        vmEntry: null,
        seeded: SEED,
        key: sandboxPreviewKey("vm1", "other"),
      }),
    ).toBeNull();
  });

  test("null with neither source", () => {
    expect(
      resolvePreviewUrl({ vmEntry: null, seeded: null, key: KEY }),
    ).toBeNull();
  });
});

describe("resolvePreviewUrl + claim failure (integration of the two rules)", () => {
  const KEY = sandboxPreviewKey("vm1", "main");
  const SEED = { key: KEY, url: "https://claimed.example" };

  test("a dropped seed leaves nothing to paint, so the errored card wins", () => {
    // The provider passes `seeded: null` on a terminal claim failure. Encoded
    // here because computePreviewState reads any previewUrl as "sandbox live"
    // and would paint a dead iframe over the error.
    expect(
      resolvePreviewUrl({ vmEntry: null, seeded: null, key: KEY }),
    ).toBeNull();
  });

  test("a recorded entry still wins on failure — a failed restart can't blank a working preview", () => {
    expect(
      resolvePreviewUrl({
        vmEntry: entry("h1", "https://recorded.example"),
        seeded: null,
        key: KEY,
      }),
    ).toBe("https://recorded.example");
  });

  test("the seed applies while no failure is present", () => {
    expect(resolvePreviewUrl({ vmEntry: null, seeded: SEED, key: KEY })).toBe(
      "https://claimed.example",
    );
  });
});
