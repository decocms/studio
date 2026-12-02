import { describe, expect, test } from "bun:test";
import type { BranchMeta } from "@decocms/sandbox/shared";
import {
  isCmsStateSettling,
  selectCmsHeaderButton,
  type SelectCmsHeaderButtonInput,
} from "./cms-panel-state";
import type { CheckRun, PrSummary } from "./use-pr-data";
import type { PrReviewSignals } from "./use-pr-reviews";
import type { TFunction, TranslationKey } from "@/i18n/use-t.ts";
import type { InterpolationVars } from "@/i18n/interpolate.ts";
import { thread as threadEn } from "@/i18n/en/thread.ts";

const mockT: TFunction = (key: TranslationKey, vars?: InterpolationVars) => {
  const template =
    (threadEn as Record<string, string>)[key as string] ?? (key as string);
  if (!vars) return template;
  return Object.entries(vars).reduce(
    (s, [k, v]) => s.replace(`{${k}}`, String(v)),
    template,
  );
};

type ReadyBranch = Extract<BranchMeta, { kind: "ready" }>;

/** Auto-commit-off saves are represented as dirty work until submitted. */
function ready(over: Partial<ReadyBranch> = {}): ReadyBranch {
  return {
    kind: "ready",
    branch: "content/x",
    base: "main",
    workingTreeDirty: false,
    unpushed: 0,
    aheadOfBase: 0,
    behindBase: 0,
    headSha: "abc123",
    ...over,
  };
}

function input(
  over: Partial<SelectCmsHeaderButtonInput> = {},
): SelectCmsHeaderButtonInput {
  return {
    branch: ready(),
    pr: null,
    checks: [],
    reviews: null,
    publishing: false,
    saving: false,
    loading: false,
    statusError: null,
    syncing: false,
    statusRetrying: false,
    // Manifest-less fallback by default; manifest cases opt in explicitly.
    publishableChangeCount: null,
    t: mockT,
    ...over,
  };
}

function pr(over: Partial<PrSummary> = {}): PrSummary {
  return {
    number: 42,
    title: "Update homepage copy",
    body: "",
    state: "open",
    merged: false,
    mergedAt: null,
    base: "main",
    head: "content/x",
    headSha: "abc123",
    headRepoFullName: "acme/web",
    htmlUrl: "https://github.com/acme/web/pull/42",
    author: "me",
    changedFiles: 3,
    ...over,
  };
}

function check(over: Partial<CheckRun> = {}): CheckRun {
  return {
    id: "1",
    name: "lint",
    status: "completed",
    conclusion: "success",
    htmlUrl: "",
    durationMs: null,
    ...over,
  };
}

function reviews(over: Partial<PrReviewSignals> = {}): PrReviewSignals {
  return {
    draft: false,
    mergeableState: "clean",
    unresolvedConversations: 0,
    missingRequiredApprovals: false,
    ...over,
  };
}

const running = check({
  id: "2",
  name: "build",
  status: "in_progress",
  conclusion: null,
});
const failed = check({ id: "3", name: "unit", conclusion: "failure" });

function menuKeys(menu: { key: string }[]): string[] {
  return menu.map((m) => m.key);
}

describe("selectCmsHeaderButton — 1. loading", () => {
  test("loading flag → Loading… (disabled, spinner, no menu)", () => {
    const r = selectCmsHeaderButton(input({ loading: true }));
    expect(r.label).toBe("Loading…");
    expect(r.variant).toBe("outline");
    expect(r.disabled).toBe(true);
    expect(r.loading).toBe(true);
    expect(r.action).toBeUndefined();
    expect(r.menu).toEqual([]);
  });

  test("branch not ready → Loading…", () => {
    const r = selectCmsHeaderButton(input({ branch: { kind: "unknown" } }));
    expect(r.label).toBe("Loading…");
    expect(r.loading).toBe(true);
  });

  test("loading beats publishing", () => {
    const r = selectCmsHeaderButton(input({ loading: true, publishing: true }));
    expect(r.label).toBe("Loading…");
  });

  test("branch not ready beats an open PR ready to publish", () => {
    const r = selectCmsHeaderButton(
      input({
        branch: { kind: "unknown" },
        pr: pr(),
        reviews: reviews(),
      }),
    );
    expect(r.label).toBe("Loading…");
  });
});

describe("selectCmsHeaderButton — 2. publishing", () => {
  test("publishing → Publishing… (disabled, spinner, no menu)", () => {
    const r = selectCmsHeaderButton(input({ publishing: true }));
    expect(r.label).toBe("Publishing…");
    expect(r.variant).toBe("outline");
    expect(r.disabled).toBe(true);
    expect(r.loading).toBe(true);
    expect(r.menu).toEqual([]);
  });

  test("publishing beats every PR state, including conflicts", () => {
    const r = selectCmsHeaderButton(
      input({
        publishing: true,
        branch: ready({ aheadOfBase: 2, behindBase: 3 }),
        pr: pr(),
        reviews: reviews({ mergeableState: "dirty" }),
      }),
    );
    expect(r.label).toBe("Publishing…");
    expect(r.menu).toEqual([]);
  });
});

describe("selectCmsHeaderButton — 3. needs attention (conflicts)", () => {
  test("open PR + dirty → Get latest with Resolve on provider menu", () => {
    const r = selectCmsHeaderButton(
      input({
        branch: ready({ aheadOfBase: 2 }),
        pr: pr(),
        reviews: reviews({ mergeableState: "dirty" }),
      }),
    );
    expect(r.label).toBe("Get latest");
    expect(r.action).toBe("get-latest");
    expect(r.variant).toBe("default");
    expect(r.tooltip).toBe("Bring in new changes from production");
    expect(r.menu).toEqual([
      {
        key: "resolve-on-provider",
        label: "Resolve on provider",
        action: "open-pr",
      },
    ]);
  });

  test("conflicts beat draft and beat failing checks", () => {
    const r = selectCmsHeaderButton(
      input({
        branch: ready({ aheadOfBase: 2 }),
        pr: pr(),
        checks: [failed],
        reviews: reviews({ mergeableState: "dirty", draft: true }),
      }),
    );
    expect(r.label).toBe("Get latest");
    expect(r.variant).toBe("default");
    expect(r.tooltip).toBe("Bring in new changes from production");
  });

  test("conflicts + behind base → no duplicate Get latest in the menu", () => {
    const r = selectCmsHeaderButton(
      input({
        branch: ready({ aheadOfBase: 2, behindBase: 5 }),
        pr: pr(),
        reviews: reviews({ mergeableState: "dirty" }),
      }),
    );
    expect(menuKeys(r.menu)).toEqual(["resolve-on-provider"]);
  });
});

describe("selectCmsHeaderButton — 4. waiting for approval", () => {
  test("open PR + blocked → Waiting for review (opens the PR)", () => {
    const r = selectCmsHeaderButton(
      input({
        branch: ready({ aheadOfBase: 2 }),
        pr: pr(),
        reviews: reviews({ mergeableState: "blocked" }),
      }),
    );
    expect(r.label).toBe("Waiting for review");
    expect(r.action).toBe("open-pr");
    expect(r.variant).toBe("outline");
    expect(r.disabled).toBeFalsy();
    expect(r.menu).toEqual([
      {
        key: "view-change-request",
        label: "View on provider",
        action: "open-pr",
      },
    ]);
  });

  test("open PR + draft (clean mergeable state) → Waiting for review", () => {
    const r = selectCmsHeaderButton(
      input({
        branch: ready({ aheadOfBase: 2 }),
        pr: pr(),
        reviews: reviews({ draft: true }),
      }),
    );
    expect(r.label).toBe("Waiting for review");
    expect(r.action).toBe("open-pr");
  });

  test("no checks → outline, no spinner, no tooltip", () => {
    const r = selectCmsHeaderButton(
      input({
        branch: ready({ aheadOfBase: 2 }),
        pr: pr(),
        reviews: reviews({ mergeableState: "blocked" }),
      }),
    );
    expect(r.variant).toBe("outline");
    expect(r.loading).toBeFalsy();
    expect(r.tooltip).toBeUndefined();
  });

  test("all checks passed → outline, no spinner", () => {
    const r = selectCmsHeaderButton(
      input({
        branch: ready({ aheadOfBase: 2 }),
        pr: pr(),
        checks: [check(), check({ id: "9", name: "types" })],
        reviews: reviews({ mergeableState: "blocked" }),
      }),
    );
    expect(r.variant).toBe("outline");
    expect(r.loading).toBeFalsy();
    expect(r.tooltip).toBeUndefined();
  });

  test("check running → spinner (not pulse) + progress tooltip", () => {
    const r = selectCmsHeaderButton(
      input({
        branch: ready({ aheadOfBase: 2 }),
        pr: pr(),
        checks: [check(), running],
        reviews: reviews({ mergeableState: "blocked" }),
      }),
    );
    expect(r.loading).toBe(true);
    expect(r.tooltip).toBe("Running checks 1 of 2 done");
    expect(r.variant).toBe("outline");
  });

  test("check failed, none running → warning + failing tooltip, not disabled", () => {
    const r = selectCmsHeaderButton(
      input({
        branch: ready({ aheadOfBase: 2 }),
        pr: pr(),
        checks: [check(), failed],
        reviews: reviews({ mergeableState: "blocked" }),
      }),
    );
    expect(r.variant).toBe("warning");
    expect(r.tooltip).toBe("1 of 2 checks are not passing");
    expect(r.disabled).toBeFalsy();
    expect(r.action).toBe("open-pr");
    expect(r.loading).toBeFalsy();
  });

  test("mixed failed + running → running wins (spinner, outline)", () => {
    const r = selectCmsHeaderButton(
      input({
        branch: ready({ aheadOfBase: 2 }),
        pr: pr(),
        checks: [check(), failed, running],
        reviews: reviews({ mergeableState: "blocked" }),
      }),
    );
    expect(r.loading).toBe(true);
    expect(r.variant).toBe("outline");
    expect(r.tooltip).toBe("Running checks 2 of 3 done");
  });
});

describe("selectCmsHeaderButton — 5. ready to publish", () => {
  test("open PR + clean → Review & Publish (brand)", () => {
    const r = selectCmsHeaderButton(
      input({
        branch: ready({ aheadOfBase: 2 }),
        pr: pr(),
        reviews: reviews(),
      }),
    );
    expect(r.label).toBe("Review & Publish");
    expect(r.action).toBe("publish");
    expect(r.variant).toBe("brand");
    expect(r.menu).toEqual([
      {
        key: "view-change-request",
        label: "View on provider",
        action: "open-pr",
      },
    ]);
  });

  test("reviews still loading (null → unknown) → Review & Publish", () => {
    const r = selectCmsHeaderButton(
      input({ branch: ready({ aheadOfBase: 2 }), pr: pr(), reviews: null }),
    );
    expect(r.label).toBe("Review & Publish");
    expect(r.action).toBe("publish");
  });

  /** "unstable"/"behind" left with `mergeable_state`; CI now lives in `checks`. */
  test.each(["clean", "unknown"] as const)(
    "mergeableState=%s → Review & Publish",
    (mergeableState) => {
      const r = selectCmsHeaderButton(
        input({
          branch: ready({ aheadOfBase: 2 }),
          pr: pr(),
          reviews: reviews({ mergeableState }),
        }),
      );
      expect(r.label).toBe("Review & Publish");
      expect(r.variant).toBe("brand");
    },
  );

  test("no checks → brand, no spinner, no tooltip", () => {
    const r = selectCmsHeaderButton(
      input({
        branch: ready({ aheadOfBase: 2 }),
        pr: pr(),
        reviews: reviews(),
      }),
    );
    expect(r.variant).toBe("brand");
    expect(r.loading).toBeFalsy();
    expect(r.tooltip).toBeUndefined();
  });

  test("all checks passed → brand, no spinner", () => {
    const r = selectCmsHeaderButton(
      input({
        branch: ready({ aheadOfBase: 2 }),
        pr: pr(),
        checks: [check(), check({ id: "9", name: "types" })],
        reviews: reviews(),
      }),
    );
    expect(r.variant).toBe("brand");
    expect(r.loading).toBeFalsy();
    expect(r.tooltip).toBeUndefined();
  });

  test("check running → still, tooltip only (never animates a clickable button)", () => {
    const r = selectCmsHeaderButton(
      input({
        branch: ready({ aheadOfBase: 2 }),
        pr: pr(),
        checks: [check(), running],
        reviews: reviews(),
      }),
    );
    expect(r.loading).toBeFalsy();
    expect(r.tooltip).toBe("Running checks 1 of 2 done");
    expect(r.variant).toBe("brand");
    expect(r.action).toBe("publish");
  });

  test("check failed, none running → warning overrides brand, still publishable", () => {
    const r = selectCmsHeaderButton(
      input({
        branch: ready({ aheadOfBase: 2 }),
        pr: pr(),
        checks: [check(), failed, check({ id: "4", conclusion: "timed_out" })],
        reviews: reviews(),
      }),
    );
    expect(r.variant).toBe("warning");
    expect(r.tooltip).toBe("2 of 3 checks are not passing");
    expect(r.action).toBe("publish");
    expect(r.disabled).toBeFalsy();
  });

  test("mixed failed + running → running wins (brand, no warning)", () => {
    const r = selectCmsHeaderButton(
      input({
        branch: ready({ aheadOfBase: 2 }),
        pr: pr(),
        checks: [failed, running],
        reviews: reviews(),
      }),
    );
    expect(r.loading).toBeFalsy();
    expect(r.variant).toBe("brand");
    expect(r.tooltip).toBe("Running checks 1 of 2 done");
  });
});

describe("selectCmsHeaderButton — 6. draft (no open PR)", () => {
  test("ahead of base, no PR → Review & Publish + Submit for review", () => {
    const r = selectCmsHeaderButton(
      input({ branch: ready({ aheadOfBase: 3 }) }),
    );
    expect(r.label).toBe("Review & Publish");
    expect(r.action).toBe("publish");
    expect(r.variant).toBe("brand");
    expect(r.menu).toEqual([
      {
        key: "request-approval",
        label: "Submit for review",
        action: "request-approval",
      },
    ]);
  });

  test("ahead of a merged PR the branch has moved past → Draft", () => {
    const r = selectCmsHeaderButton(
      input({
        branch: ready({ aheadOfBase: 3, headSha: "after-merge" }),
        pr: pr({
          state: "closed",
          merged: true,
          mergedAt: "2026-04-22",
          headSha: "at-merge",
        }),
      }),
    );
    expect(r.label).toBe("Review & Publish");
    expect(menuKeys(r.menu)).toEqual(["request-approval"]);
  });

  test("ahead of base + closed PR → Draft", () => {
    const r = selectCmsHeaderButton(
      input({
        branch: ready({ aheadOfBase: 3 }),
        pr: pr({ state: "closed", merged: false }),
      }),
    );
    expect(r.label).toBe("Review & Publish");
    expect(r.action).toBe("publish");
  });

  test("checks are ignored without an open PR", () => {
    const r = selectCmsHeaderButton(
      input({ branch: ready({ aheadOfBase: 3 }), checks: [failed, running] }),
    );
    expect(r.variant).toBe("brand");
    expect(r.tooltip).toBeUndefined();
    expect(r.loading).toBeFalsy();
  });
});

describe("selectCmsHeaderButton — 7. up to date", () => {
  test("nothing ahead, no PR → Up to date (disabled, empty menu)", () => {
    const r = selectCmsHeaderButton(input());
    expect(r.label).toBe("Up to date");
    expect(r.variant).toBe("outline");
    expect(r.disabled).toBe(true);
    expect(r.action).toBeUndefined();
    expect(r.menu).toEqual([]);
  });

  /** A branch behind base is not up to date — that label would be a lie. */
  test("behind base → Get latest as the primary, not a disabled pill", () => {
    const r = selectCmsHeaderButton(
      input({ branch: ready({ behindBase: 4 }) }),
    );
    expect(r.label).toBe("Get latest");
    expect(r.action).toBe("get-latest");
    expect(r.variant).toBe("default");
    expect(r.disabled).toBeFalsy();
    expect(r.tooltip).toBe("Bring in new changes from production");
    expect(r.menu).toEqual([]);
  });
});

describe("selectCmsHeaderButton — Get latest in every menu when behind", () => {
  test("state 4 (waiting for approval) appends Get latest", () => {
    const r = selectCmsHeaderButton(
      input({
        branch: ready({ aheadOfBase: 2, behindBase: 1 }),
        pr: pr(),
        reviews: reviews({ mergeableState: "blocked" }),
      }),
    );
    expect(menuKeys(r.menu)).toEqual(["view-change-request", "get-latest"]);
  });

  test("state 5 (ready to publish) appends Get latest", () => {
    const r = selectCmsHeaderButton(
      input({
        branch: ready({ aheadOfBase: 2, behindBase: 1 }),
        pr: pr(),
        reviews: reviews(),
      }),
    );
    expect(menuKeys(r.menu)).toEqual(["view-change-request", "get-latest"]);
  });

  test("state 6 (draft) appends Get latest", () => {
    const r = selectCmsHeaderButton(
      input({ branch: ready({ aheadOfBase: 2, behindBase: 1 }) }),
    );
    expect(menuKeys(r.menu)).toEqual(["request-approval", "get-latest"]);
  });

  test("state 7 promotes Get latest to the primary instead of the menu", () => {
    const r = selectCmsHeaderButton(
      input({ branch: ready({ behindBase: 1 }) }),
    );
    expect(r.action).toBe("get-latest");
    expect(menuKeys(r.menu)).toEqual([]);
  });

  test("behindBase = 0 → no Get latest anywhere", () => {
    for (const r of [
      selectCmsHeaderButton(
        input({
          branch: ready({ aheadOfBase: 2 }),
          pr: pr(),
          reviews: reviews({ mergeableState: "blocked" }),
        }),
      ),
      selectCmsHeaderButton(
        input({
          branch: ready({ aheadOfBase: 2 }),
          pr: pr(),
          reviews: reviews(),
        }),
      ),
      selectCmsHeaderButton(input({ branch: ready({ aheadOfBase: 2 }) })),
      selectCmsHeaderButton(input()),
    ]) {
      expect(menuKeys(r.menu)).not.toContain("get-latest");
    }
  });

  test("Get latest is appended alongside the check treatment", () => {
    const r = selectCmsHeaderButton(
      input({
        branch: ready({ aheadOfBase: 2, behindBase: 3 }),
        pr: pr(),
        checks: [failed],
        reviews: reviews(),
      }),
    );
    expect(r.variant).toBe("warning");
    expect(menuKeys(r.menu)).toEqual(["view-change-request", "get-latest"]);
  });
});

describe("autoRun", () => {
  test("behind base with nothing to publish → Get latest runs unprompted", () => {
    const r = selectCmsHeaderButton(
      input({ branch: ready({ behindBase: 4 }), publishableChangeCount: 0 }),
    );
    expect(r.action).toBe("get-latest");
    expect(r.autoRun).toBe(true);
  });

  /** Commits of its own make the sync a merge, not a fast-forward — the editor clicks. */
  test("ahead only by artifacts the manifest drops → manual Get latest", () => {
    const r = selectCmsHeaderButton(
      input({
        branch: ready({ aheadOfBase: 2, behindBase: 1 }),
        publishableChangeCount: 0,
      }),
    );
    expect(r.action).toBe("get-latest");
    expect(r.autoRun).toBe(false);
  });

  test("never auto-runs over the editor's own work, a PR, or a conflict", () => {
    for (const r of [
      selectCmsHeaderButton(input()),
      selectCmsHeaderButton(
        input({ branch: ready({ aheadOfBase: 2, behindBase: 1 }) }),
      ),
      selectCmsHeaderButton(
        input({
          branch: ready({ behindBase: 1, workingTreeDirty: true }),
          publishableChangeCount: 0,
        }),
      ),
      selectCmsHeaderButton(
        input({
          branch: ready({ aheadOfBase: 2, behindBase: 1 }),
          pr: pr(),
          reviews: reviews(),
        }),
      ),
      selectCmsHeaderButton(
        input({
          branch: ready({ aheadOfBase: 2, behindBase: 1 }),
          pr: pr(),
          reviews: reviews({ mergeableState: "dirty" }),
        }),
      ),
      selectCmsHeaderButton(
        input({
          branch: ready({
            aheadOfBase: 2,
            behindBase: 3,
            headSha: "merged-sha",
          }),
          pr: pr({ state: "closed", merged: true, headSha: "merged-sha" }),
        }),
      ),
    ]) {
      expect(r.autoRun).toBeFalsy();
    }
  });

  test("never auto-runs mid-write, mid-sync, or while loading", () => {
    const behind = ready({ behindBase: 4 });
    for (const over of [
      { saving: true },
      { syncing: true },
      { publishing: true },
      { loading: true },
    ]) {
      expect(
        selectCmsHeaderButton(input({ branch: behind, ...over })).autoRun,
      ).toBeFalsy();
    }
  });
});

describe("isCmsStateSettling", () => {
  const idle = { isPending: false, fetchStatus: "idle" };
  const inFlight = { isPending: true, fetchStatus: "fetching" };

  test("the PR query alone can hold the window", () => {
    expect(
      isCmsStateSettling({
        pr: null,
        prQuery: inFlight,
        checksQuery: idle,
        reviewsQuery: idle,
      }),
    ).toBe(true);
  });

  test("checks still in flight keep it settling — the flicker this prevents", () => {
    expect(
      isCmsStateSettling({
        pr: pr(),
        prQuery: idle,
        checksQuery: inFlight,
        reviewsQuery: idle,
      }),
    ).toBe(true);
  });

  test("reviews still in flight keep it settling", () => {
    expect(
      isCmsStateSettling({
        pr: pr(),
        prQuery: idle,
        checksQuery: idle,
        reviewsQuery: inFlight,
      }),
    ).toBe(true);
  });

  test("settled once all three are idle", () => {
    expect(
      isCmsStateSettling({
        pr: pr(),
        prQuery: idle,
        checksQuery: idle,
        reviewsQuery: idle,
      }),
    ).toBe(false);
  });

  test("without an open PR the dependent queries never run, so they cannot hold it", () => {
    for (const p of [null, pr({ state: "closed", merged: true })]) {
      expect(
        isCmsStateSettling({
          pr: p,
          prQuery: idle,
          checksQuery: inFlight,
          reviewsQuery: inFlight,
        }),
      ).toBe(false);
    }
  });
});

describe("status read failure", () => {
  test("a failed status read offers Retry instead of spinning forever", () => {
    const r = selectCmsHeaderButton(
      input({
        branch: { kind: "unknown" },
        statusError: "repository not initialized",
      }),
    );
    expect(r.label).toBe(threadEn["thread.cmsActions.retry"]);
    expect(r.action).toBe("retry-status");
    expect(r.loading).toBeFalsy();
    expect(r.disabled).toBeFalsy();
    expect(r.tooltip).toBe("repository not initialized");
  });

  test("a stale error never overrides branch metadata that did arrive", () => {
    const r = selectCmsHeaderButton(
      input({
        branch: ready({ aheadOfBase: 2 }),
        statusError: "repository not initialized",
      }),
    );
    expect(r.label).toBe(threadEn["thread.cmsActions.reviewAndPublish"]);
  });

  test("no error still reads as Loading while the branch is unknown", () => {
    const r = selectCmsHeaderButton(input({ branch: { kind: "unknown" } }));
    expect(r.label).toBe(threadEn["thread.headerActions.loading"]);
    expect(r.loading).toBe(true);
  });
});

describe("in-flight actions", () => {
  test("a Get latest merge holds the button with a spinner", () => {
    const r = selectCmsHeaderButton(
      input({
        branch: ready({ aheadOfBase: 2, behindBase: 3 }),
        syncing: true,
      }),
    );
    expect(r.label).toBe(threadEn["thread.cmsActions.gettingLatest"]);
    expect(r.disabled).toBe(true);
    expect(r.loading).toBe(true);
    expect(r.menu).toEqual([]);
  });

  test("publishing outranks syncing", () => {
    const r = selectCmsHeaderButton(input({ publishing: true, syncing: true }));
    expect(r.label).toBe(threadEn["thread.cmsActions.publishing"]);
  });

  test("a retry in flight spins on the Retry button", () => {
    const r = selectCmsHeaderButton(
      input({
        branch: { kind: "unknown" },
        statusError: "repository not initialized",
        statusRetrying: true,
      }),
    );
    expect(r.label).toBe(threadEn["thread.cmsActions.retry"]);
    expect(r.loading).toBe(true);
    expect(r.disabled).toBe(true);
  });
});

describe("post-write status refresh", () => {
  test("a save still in flight never renders the pre-write status", () => {
    const r = selectCmsHeaderButton(
      input({
        branch: ready({ aheadOfBase: 0, workingTreeDirty: false }),
        saving: true,
      }),
    );
    expect(r.label).toBe(threadEn["thread.headerActions.saving"]);
    expect(r.loading).toBe(true);
    expect(r.menu).toEqual([]);
  });

  test("releases to the real state once the re-read lands", () => {
    const r = selectCmsHeaderButton(
      input({
        branch: ready({ aheadOfBase: 1 }),
      }),
    );
    expect(r.label).toBe(threadEn["thread.cmsActions.reviewAndPublish"]);
  });

  test("a genuinely clean branch still settles on Up to date", () => {
    const r = selectCmsHeaderButton(input({ branch: ready() }));
    expect(r.label).toBe(threadEn["thread.headerActions.upToDate"]);
  });
});

describe("saving", () => {
  test("an in-flight block write holds the button", () => {
    const r = selectCmsHeaderButton(
      input({ branch: ready({ aheadOfBase: 2 }), saving: true }),
    );
    expect(r.label).toBe(threadEn["thread.headerActions.saving"]);
    expect(r.disabled).toBe(true);
    expect(r.loading).toBe(true);
    expect(r.action).toBeUndefined();
    expect(r.menu).toEqual([]);
  });

  test("Get latest is withheld while saving, even when behind", () => {
    const r = selectCmsHeaderButton(
      input({ branch: ready({ behindBase: 4 }), saving: true }),
    );
    expect(r.menu).toEqual([]);
  });

  test("publishing outranks saving", () => {
    const r = selectCmsHeaderButton(input({ publishing: true, saving: true }));
    expect(r.label).toBe(threadEn["thread.cmsActions.publishing"]);
  });

  test("saving is transparent once the write settles", () => {
    const r = selectCmsHeaderButton(
      input({ branch: ready({ aheadOfBase: 2 }), saving: false }),
    );
    expect(r.label).toBe(threadEn["thread.cmsActions.reviewAndPublish"]);
  });
});

describe("uncommitted work", () => {
  test("a dirty tree with nothing committed is still Draft", () => {
    const r = selectCmsHeaderButton(
      input({ branch: ready({ aheadOfBase: 0, workingTreeDirty: true }) }),
    );
    expect(r.label).toBe(threadEn["thread.cmsActions.reviewAndPublish"]);
    expect(r.action).toBe("publish");
    expect(r.disabled).toBeFalsy();
  });

  test("a clean branch level with base is Up to date", () => {
    const r = selectCmsHeaderButton(
      input({ branch: ready({ aheadOfBase: 0, workingTreeDirty: false }) }),
    );
    expect(r.label).toBe(threadEn["thread.headerActions.upToDate"]);
    expect(r.disabled).toBe(true);
  });

  test("a dirty tree beats a merged PR at the same head", () => {
    const r = selectCmsHeaderButton(
      input({
        branch: ready({ headSha: "merged-sha", workingTreeDirty: true }),
        pr: pr({ state: "closed", merged: true, headSha: "merged-sha" }),
      }),
    );
    expect(r.label).toBe(threadEn["thread.cmsActions.reviewAndPublish"]);
    expect(r.action).toBe("publish");
  });
});

describe("publish manifest gates the draft state", () => {
  /** The bug: commits ahead of base whose only diff is regenerated artifacts
   *  the popover drops. The header must agree with the popover's empty list. */
  test("ahead of base but zero publishable changes → Up to date", () => {
    const r = selectCmsHeaderButton(
      input({
        branch: ready({ aheadOfBase: 2 }),
        publishableChangeCount: 0,
      }),
    );
    expect(r.label).toBe(threadEn["thread.headerActions.upToDate"]);
    expect(r.disabled).toBe(true);
    expect(r.action).toBeUndefined();
  });

  test("a positive manifest count → Review & Publish", () => {
    const r = selectCmsHeaderButton(
      input({
        branch: ready({ aheadOfBase: 2 }),
        publishableChangeCount: 3,
      }),
    );
    expect(r.label).toBe(threadEn["thread.cmsActions.reviewAndPublish"]);
    expect(r.action).toBe("publish");
  });

  /** An uncommitted edit is publishable even when the base…head manifest is
   *  empty — the backend that leaves each save in the working tree. */
  test("a dirty tree publishes even at manifest count 0", () => {
    const r = selectCmsHeaderButton(
      input({
        branch: ready({ aheadOfBase: 0, workingTreeDirty: true }),
        publishableChangeCount: 0,
      }),
    );
    expect(r.label).toBe(threadEn["thread.cmsActions.reviewAndPublish"]);
    expect(r.action).toBe("publish");
  });

  /** No manifest (sandbox daemon): the coarse commit count is all there is. */
  test("null count falls back to aheadOfBase", () => {
    const publishable = selectCmsHeaderButton(
      input({
        branch: ready({ aheadOfBase: 2 }),
        publishableChangeCount: null,
      }),
    );
    expect(publishable.action).toBe("publish");
    const clean = selectCmsHeaderButton(
      input({
        branch: ready({ aheadOfBase: 0 }),
        publishableChangeCount: null,
      }),
    );
    expect(clean.label).toBe(threadEn["thread.headerActions.upToDate"]);
  });

  /** An open PR is publishable on its own terms; the draft-state count gate
   *  never runs for it. */
  test("an open PR still publishes at manifest count 0", () => {
    const r = selectCmsHeaderButton(
      input({
        branch: ready({ aheadOfBase: 2 }),
        pr: pr(),
        reviews: reviews(),
        publishableChangeCount: 0,
      }),
    );
    expect(r.label).toBe(threadEn["thread.cmsActions.reviewAndPublish"]);
    expect(r.action).toBe("publish");
  });
});

describe("merged pull request", () => {
  test("stays 'Up to date' when the branch is level with a merged PR", () => {
    const r = selectCmsHeaderButton(
      input({
        branch: ready({ aheadOfBase: 2, headSha: "merged-sha" }),
        pr: pr({ state: "closed", merged: true, headSha: "merged-sha" }),
      }),
    );
    expect(r.label).toBe(threadEn["thread.headerActions.upToDate"]);
    expect(r.disabled).toBe(true);
    expect(r.action).toBeUndefined();
  });

  /** Publishing is done, so syncing this branch is not the next step. */
  test("a merged PR behind base stays Up to date, Get latest in the menu", () => {
    const r = selectCmsHeaderButton(
      input({
        branch: ready({ aheadOfBase: 2, behindBase: 3, headSha: "merged-sha" }),
        pr: pr({ state: "closed", merged: true, headSha: "merged-sha" }),
      }),
    );
    expect(r.label).toBe(threadEn["thread.headerActions.upToDate"]);
    expect(r.disabled).toBe(true);
    expect(r.action).toBeUndefined();
    expect(menuKeys(r.menu)).toEqual(["get-latest"]);
  });

  test("offers to publish again once the branch advances past the merge", () => {
    const r = selectCmsHeaderButton(
      input({
        branch: ready({ aheadOfBase: 3, headSha: "new-sha" }),
        pr: pr({ state: "closed", merged: true, headSha: "merged-sha" }),
      }),
    );
    expect(r.label).toBe(threadEn["thread.cmsActions.reviewAndPublish"]);
    expect(r.action).toBe("publish");
  });
});

describe("pending edits on a pull request awaiting review", () => {
  test.each([
    { mergeableState: "blocked" as const, draft: false },
    { mergeableState: "clean" as const, draft: true },
  ])("offers submission for $mergeableState, draft=$draft", (review) => {
    const r = selectCmsHeaderButton(
      input({
        branch: ready({ aheadOfBase: 2, workingTreeDirty: true }),
        pr: pr(),
        reviews: reviews(review),
      }),
    );
    expect(r.action).toBe("request-approval");
    expect(r.label).toBe("Publish to branch");
    expect(r.disabled).toBeFalsy();
    expect(r.loading).toBeFalsy();
    expect(r.menu.some((item) => item.action === "open-pr")).toBe(true);
  });
});

test("an awaiting-review PR can receive another batch, then returns to waiting", () => {
  const state = input({
    branch: ready({ aheadOfBase: 2 }),
    pr: pr(),
    reviews: reviews({ mergeableState: "blocked" }),
    checks: [check({ status: "in_progress", conclusion: null })],
  });
  expect(selectCmsHeaderButton(state).action).toBe("open-pr");
  const edited = selectCmsHeaderButton({
    ...state,
    branch: ready({ aheadOfBase: 2, workingTreeDirty: true }),
  });
  expect(edited.action).toBe("request-approval");
  expect(edited.loading).toBeFalsy();
  const unpushed = selectCmsHeaderButton({
    ...state,
    branch: ready({ aheadOfBase: 3, unpushed: 1 }),
  });
  expect(unpushed.action).toBe("request-approval");
  expect(selectCmsHeaderButton(state).action).toBe("open-pr");
});
