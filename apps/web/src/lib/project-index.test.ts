import { describe, expect, test } from "bun:test";
import type { VirtualMCPEntity } from "@decocms/shared/sdk/types";
import {
  buildProjectIndex,
  entryForFilter,
  entryForTask,
  filterAfterCreate,
  NO_PROJECT_FILTER,
  normalizeRepo,
  projectFilterNarrows,
  projectForTask,
  projectsForTask,
  stampableEntries,
  stampFor,
  taskMatchesProjectFilter,
  taskMatchesProjects,
  tasksForProject,
  type AttributableTask,
} from "./project-index";

function project(
  id: string,
  title: string,
  repo?: string,
  createdAt = "2026-01-01T00:00:00Z",
): VirtualMCPEntity {
  return {
    id,
    title,
    created_at: createdAt,
    metadata: repo
      ? {
          repository: {
            url: `https://github.com/${repo}`,
            owner: repo.split("/")[0],
            name: repo.split("/")[1],
          },
        }
      : {},
  } as unknown as VirtualMCPEntity;
}

function task(
  link: { repo?: string | null; virtualMcpId?: string } = {},
): AttributableTask {
  return {
    repo: link.repo ?? null,
    threads: link.virtualMcpId
      ? [{ virtualMcpId: link.virtualMcpId }]
      : [{ virtualMcpId: null }],
  };
}

const ALPHA = project("vir_a", "Alpha", "acme/alpha");
const BRAVO = project("vir_b", "Bravo", "acme/bravo");
/** Two projects over ONE monorepo — legal since migration 158 dropped the
 *  one-parent trigger, and the case the two `Map<repo, project>` copies this
 *  index replaces resolved by iteration order. */
const MONO_1 = project("vir_m1", "Storefront", "acme/mono", "2026-01-01Z");
const MONO_2 = project("vir_m2", "Checkout", "acme/mono", "2026-02-01Z");
/** A project created from scratch — no repository for a card to point at. */
const BARE = project("vir_bare", "Ideas");

describe("normalizeRepo", () => {
  test("folds case and trims, the way GitHub reads owner/repo", () => {
    expect(normalizeRepo(" ACME/Alpha ")).toBe("acme/alpha");
    expect(normalizeRepo(null)).toBe("");
    expect(normalizeRepo(undefined)).toBe("");
  });
});

describe("buildProjectIndex", () => {
  test("attributes a task stamped with a repository-free project id", () => {
    const card = task({ repo: BARE.id });
    const feedIndex = buildProjectIndex([BARE]);
    const boardIndex = buildProjectIndex([BARE], [card.repo]);

    expect(projectForTask(card, feedIndex)?.id).toBe(BARE.id);
    expect(projectForTask(card, boardIndex)?.id).toBe(BARE.id);
    expect(taskMatchesProjectFilter(card, BARE.id, boardIndex)).toBe(true);
    expect(boardIndex.entries).toHaveLength(1);
    expect(entryForFilter(BARE.id, boardIndex)?.title).toBe(BARE.title);
    expect(taskMatchesProjectFilter(task(), BARE.id, boardIndex)).toBe(false);
    expect(taskMatchesProjectFilter(card, NO_PROJECT_FILTER, boardIndex)).toBe(
      false,
    );
  });

  test("keeps project-id stamps after a repository is attached", () => {
    const index = buildProjectIndex([ALPHA], [ALPHA.id, "acme/alpha"]);
    const card = task({ repo: ALPHA.id });
    expect(index.entries).toHaveLength(1);
    expect(projectForTask(card, index)?.id).toBe(ALPHA.id);
    expect(taskMatchesProjectFilter(card, ALPHA.id, index)).toBe(true);
    expect(taskMatchesProjectFilter(card, "acme/alpha", index)).toBe(true);
  });

  test("preserves exact project ids and thread precedence", () => {
    const index = buildProjectIndex([BARE, ALPHA]);
    expect(
      projectForTask(task({ repo: BARE.id.toUpperCase() }), index),
    ).toBeNull();
    expect(
      projectForTask(task({ repo: BARE.id, virtualMcpId: ALPHA.id }), index)
        ?.id,
    ).toBe(ALPHA.id);
  });

  test("a project-id stamp identifies one project sharing a repository", () => {
    const index = buildProjectIndex([MONO_1, MONO_2], [MONO_2.id]);
    expect(projectForTask(task({ repo: MONO_2.id }), index)?.id).toBe(
      MONO_2.id,
    );
    expect(index.entries).toHaveLength(1);
  });

  test("a project with a repository is one bucket, named after the project", () => {
    const index = buildProjectIndex([ALPHA]);
    expect(index.entries).toHaveLength(1);
    expect(index.entries[0]).toMatchObject({
      id: "acme/alpha",
      kind: "repo",
      repo: "acme/alpha",
      title: "Alpha",
    });
    expect(index.byProject.get("vir_a")).toBe(index.entries[0]!);
  });

  test("a project with no repository is its own bucket, keyed by its id", () => {
    const index = buildProjectIndex([BARE]);
    expect(index.entries[0]).toMatchObject({
      id: "vir_bare",
      kind: "project",
      repo: null,
      title: "Ideas",
    });
  });

  test("a repository no project claims is a bucket with no projects", () => {
    const index = buildProjectIndex([], ["acme/orphan"]);
    expect(index.entries[0]).toMatchObject({
      id: "acme/orphan",
      kind: "repo",
      repo: "acme/orphan",
      title: "acme/orphan",
      projects: [],
    });
  });

  test("case and whitespace never split one repository into two buckets", () => {
    const index = buildProjectIndex([ALPHA], [" ACME/Alpha ", "acme/ALPHA"]);
    expect(index.entries).toHaveLength(1);
    expect(index.byRepo.get("acme/alpha")).toBe(index.entries[0]!);
  });

  /** THE COLLISION FIX. The two `Map<repo, project>` copies this replaces let
   *  the last project iterated win, silently routing its sibling's cards to it.
   *  One bucket, both projects, and the answer cannot depend on input order. */
  test("two projects on one repository share ONE bucket, named after the repo", () => {
    const index = buildProjectIndex([MONO_1, MONO_2]);
    expect(index.entries).toHaveLength(1);
    expect(index.entries[0]).toMatchObject({
      id: "acme/mono",
      title: "acme/mono",
    });
    expect(index.entries[0]!.projects.map((p) => p.id)).toEqual([
      "vir_m1",
      "vir_m2",
    ]);
    expect(index.byProject.get("vir_m1")).toBe(index.entries[0]!);
    expect(index.byProject.get("vir_m2")).toBe(index.entries[0]!);
  });

  test("reversing the input does not change a shared bucket's answer", () => {
    const forward = buildProjectIndex([MONO_1, MONO_2]);
    const reverse = buildProjectIndex([MONO_2, MONO_1]);
    expect(reverse.entries[0]!.title).toBe(forward.entries[0]!.title);
    expect(reverse.entries[0]!.projects.map((p) => p.id)).toEqual(
      forward.entries[0]!.projects.map((p) => p.id),
    );
  });

  test("orders projects first by title, then unclaimed repositories", () => {
    const index = buildProjectIndex(
      [BRAVO, ALPHA, BARE],
      ["acme/zulu", "acme/orphan"],
    );
    expect(index.entries.map((e) => e.title)).toEqual([
      "Alpha",
      "Bravo",
      "Ideas",
      "acme/orphan",
      "acme/zulu",
    ]);
  });

  /**
   * THE ONE-INDEX INVARIANT. The board enriches the option set with the org's
   * imported repositories; the sidebar and the feed do not. That difference
   * must never change what a card is attributed to — otherwise "one index" is
   * a claim rather than a property.
   */
  test("extra repositories add buckets but never move a card", () => {
    const cards = [
      task({ repo: "acme/alpha" }),
      task({ repo: "acme/mono" }),
      task({ virtualMcpId: "vir_bare" }),
      task(),
    ];
    const lean = buildProjectIndex([ALPHA, MONO_1, MONO_2, BARE]);
    const rich = buildProjectIndex(
      [ALPHA, MONO_1, MONO_2, BARE],
      ["acme/unused", "acme/also-unused"],
    );
    for (const card of cards) {
      expect(entryForTask(card, rich)?.id ?? null).toBe(
        entryForTask(card, lean)?.id ?? null,
      );
    }
    expect(rich.entries.length).toBe(lean.entries.length + 2);
  });
});

describe("entryForTask", () => {
  const index = buildProjectIndex([ALPHA, BRAVO, BARE]);

  /** Today's precedence, asserted so replacing the feed's and the sidebar's
   *  copies with this one is provably behaviour-neutral. */
  test("prefers the project a run named over the card's repo", () => {
    expect(
      entryForTask(
        { repo: "acme/bravo", threads: [{ virtualMcpId: "vir_a" }] },
        index,
      )?.id,
    ).toBe("acme/alpha");
  });

  test("falls back to the repo for a card nobody has run", () => {
    expect(entryForTask(task({ repo: "ACME/Alpha" }), index)?.id).toBe(
      "acme/alpha",
    );
  });

  test("reaches a repo-less project through its thread", () => {
    expect(entryForTask(task({ virtualMcpId: "vir_bare" }), index)?.id).toBe(
      "vir_bare",
    );
  });

  test("ignores a thread naming a project the org does not list", () => {
    expect(
      entryForTask(
        task({ repo: "acme/bravo", virtualMcpId: "decopilot_org" }),
        index,
      )?.id,
    ).toBe("acme/bravo");
  });

  test("null when nothing says", () => {
    expect(entryForTask(task(), index)).toBeNull();
    expect(entryForTask({}, index)).toBeNull();
  });
});

describe("projectsForTask / projectForTask", () => {
  const index = buildProjectIndex([ALPHA, MONO_1, MONO_2]);

  test("one project for an ordinary bucket", () => {
    expect(projectForTask(task({ repo: "acme/alpha" }), index)?.id).toBe(
      "vir_a",
    );
  });

  test("a shared bucket with a thread hint resolves to the one that ran it", () => {
    const card = task({ repo: "acme/mono", virtualMcpId: "vir_m2" });
    expect(projectsForTask(card, index).map((p) => p.id)).toEqual(["vir_m2"]);
    expect(projectForTask(card, index)?.id).toBe("vir_m2");
  });

  /** Listing a shared card under both is honest; listing it under one at
   *  random is the bug this index exists to remove. */
  /** Neither sibling owns it until it is stamped: it waits under "No
   *  project" on the org board instead of showing on both project boards. */
  test("a shared bucket with no hint resolves to no project", () => {
    const card = task({ repo: "acme/mono" });
    expect(projectsForTask(card, index)).toEqual([]);
    expect(projectForTask(card, index)).toBeNull();
    expect(entryForTask(card, index)).toBeNull();
    expect(taskMatchesProjectFilter(card, NO_PROJECT_FILTER, index)).toBe(true);
  });

  test("nothing for an unattributable card", () => {
    expect(projectsForTask(task(), index)).toEqual([]);
    expect(projectForTask(task(), index)).toBeNull();
  });
});

describe("taskMatchesProjectFilter", () => {
  const index = buildProjectIndex(
    [ALPHA, BRAVO, BARE, MONO_1, MONO_2],
    ["acme/orphan"],
  );

  test("no filter keeps everything", () => {
    expect(taskMatchesProjectFilter(task(), null, index)).toBe(true);
    expect(
      taskMatchesProjectFilter(task({ repo: "acme/alpha" }), null, index),
    ).toBe(true);
  });

  test("matches a card carrying the bucket's repo, case-insensitively", () => {
    expect(
      taskMatchesProjectFilter(
        task({ repo: "ACME/Alpha" }),
        "acme/alpha",
        index,
      ),
    ).toBe(true);
    expect(
      taskMatchesProjectFilter(
        task({ repo: "acme/bravo" }),
        "acme/alpha",
        index,
      ),
    ).toBe(false);
  });

  /** The widening the merge buys: a card with no repo whose run named a
   *  project pinning one now belongs to that project's bucket. */
  test("matches a repo-less card whose run named a project in the bucket", () => {
    expect(
      taskMatchesProjectFilter(
        task({ virtualMcpId: "vir_a" }),
        "acme/alpha",
        index,
      ),
    ).toBe(true);
  });

  test("a repo-less project's bucket matches by thread", () => {
    expect(
      taskMatchesProjectFilter(
        task({ virtualMcpId: "vir_bare" }),
        "vir_bare",
        index,
      ),
    ).toBe(true);
    expect(
      taskMatchesProjectFilter(task({ repo: "acme/alpha" }), "vir_bare", index),
    ).toBe(false);
  });

  test("either project of a shared monorepo bucket selects the same cards", () => {
    const card = task({ repo: "acme/mono", virtualMcpId: "vir_m1" });
    expect(taskMatchesProjectFilter(card, "acme/mono", index)).toBe(true);
  });

  test("an unclaimed repository still filters", () => {
    expect(
      taskMatchesProjectFilter(
        task({ repo: "acme/orphan" }),
        "acme/orphan",
        index,
      ),
    ).toBe(true);
    expect(
      taskMatchesProjectFilter(
        task({ repo: "acme/alpha" }),
        "acme/orphan",
        index,
      ),
    ).toBe(false);
  });

  describe("the no-project bucket", () => {
    test("keeps exactly the cards no bucket claims", () => {
      expect(taskMatchesProjectFilter(task(), NO_PROJECT_FILTER, index)).toBe(
        true,
      );
      expect(
        taskMatchesProjectFilter(
          task({ repo: "acme/alpha" }),
          NO_PROJECT_FILTER,
          index,
        ),
      ).toBe(false);
    });

    /**
     * INVERTED from the repo filter's `item.repo == null`. A repo-less card
     * whose run named a real project is that project's work, so it leaves this
     * bucket — the one behavioural delta of the merge, and the only direction
     * it moves.
     */
    test("no longer keeps a repo-less card whose run named a project", () => {
      expect(
        taskMatchesProjectFilter(
          task({ virtualMcpId: "vir_a" }),
          NO_PROJECT_FILTER,
          index,
        ),
      ).toBe(false);
    });

    /** A card stamped with a repository nothing declares is still SOMEWHERE:
     *  callers union every loaded card's repo into the index, which is what
     *  makes this bucket a strict subset rather than a superset. */
    test("keeps a stamped card out, even when only the card declares the repo", () => {
      const closed = buildProjectIndex([ALPHA], ["acme/only-on-a-card"]);
      expect(
        taskMatchesProjectFilter(
          task({ repo: "acme/only-on-a-card" }),
          NO_PROJECT_FILTER,
          closed,
        ),
      ).toBe(false);
    });
  });

  describe("an id the index cannot resolve", () => {
    /** The first frame, before the project list has loaded, and a link naming
     *  a project since deleted. Failing closed here blanks the board. */
    test("an unresolved project id resolves like an absent filter", () => {
      const empty = buildProjectIndex([]);
      expect(
        taskMatchesProjectFilter(
          task({ repo: "acme/alpha" }),
          "vir_gone",
          empty,
        ),
      ).toBe(true);
      expect(taskMatchesProjectFilter(task(), "vir_gone", empty)).toBe(true);
    });

    /**
     * A `?repo=` link written before any of this existed carries whatever
     * casing GitHub showed at the time, and `byId` is keyed on the folded
     * form. Such a link must resolve to its BUCKET — so the chip names the
     * project rather than echoing the URL back at the reader.
     */
    test("a differently-cased repo id resolves to its bucket", () => {
      expect(entryForFilter("ACME/Alpha", index)?.title).toBe("Alpha");
      expect(entryForFilter("Acme/Nothing", index)).toBeUndefined();
      expect(projectFilterNarrows("ACME/Alpha", index)).toBe(true);
      expect(
        taskMatchesProjectFilter(
          task({ repo: "acme/alpha" }),
          "ACME/Alpha",
          index,
        ),
      ).toBe(true);
      /** And it gets the same widening a folded id gets — one rule, not two. */
      expect(
        taskMatchesProjectFilter(
          task({ virtualMcpId: "vir_a" }),
          "ACME/Alpha",
          index,
        ),
      ).toBe(true);
    });

    /**
     * A bucket's id is not stable for the lifetime of a link: a repo-less
     * project is keyed `vir_…` until someone imports a repository into it, at
     * which point the bucket is re-keyed `owner/name`. Without the `byProject`
     * leg of `entryForFilter`, every link shared while it was repo-less falls
     * through to the unresolved branch and silently stops filtering.
     */
    test("a link naming a project that has since gained a repo still resolves", () => {
      const before = buildProjectIndex([BARE]);
      expect(before.byId.has("vir_bare")).toBe(true);

      const attached = project("vir_bare", "Ideas", "acme/ideas");
      const after = buildProjectIndex([attached]);
      expect(after.byId.has("vir_bare")).toBe(false);

      expect(entryForFilter("vir_bare", after)?.id).toBe("acme/ideas");
      expect(projectFilterNarrows("vir_bare", after)).toBe(true);
      expect(
        taskMatchesProjectFilter(
          task({ repo: "acme/ideas" }),
          "vir_bare",
          after,
        ),
      ).toBe(true);
      expect(
        taskMatchesProjectFilter(
          task({ repo: "acme/alpha" }),
          "vir_bare",
          after,
        ),
      ).toBe(false);
    });

    /** A shared `?repo=` link naming a repository nothing carries: the raw
     *  compare it always did, byte for byte. */
    test("an unresolved repo id falls back to the raw compare", () => {
      const empty = buildProjectIndex([]);
      expect(
        taskMatchesProjectFilter(
          task({ repo: "Acme/Ghost" }),
          "acme/ghost",
          empty,
        ),
      ).toBe(true);
      expect(
        taskMatchesProjectFilter(
          task({ repo: "acme/alpha" }),
          "acme/ghost",
          empty,
        ),
      ).toBe(false);
    });
  });
});

/**
 * The control has to READ the way it behaves. The one id
 * `taskMatchesProjectFilter` lets every card through must not render as a set
 * filter — otherwise the chip claims a narrowing the board is not doing.
 */
describe("projectFilterNarrows", () => {
  const index = buildProjectIndex([ALPHA, BARE]);

  test("no filter narrows nothing", () => {
    expect(projectFilterNarrows(null, index)).toBe(false);
  });

  test("a resolved bucket narrows", () => {
    expect(projectFilterNarrows("acme/alpha", index)).toBe(true);
    expect(projectFilterNarrows("vir_bare", index)).toBe(true);
  });

  test("the no-project bucket narrows", () => {
    expect(projectFilterNarrows(NO_PROJECT_FILTER, index)).toBe(true);
  });

  /** The cold-load frame and a link naming a deleted project: every card
   *  passes, so the chip must read unset. */
  test("an unresolved project id narrows nothing", () => {
    expect(projectFilterNarrows("vir_gone", index)).toBe(false);
    expect(projectFilterNarrows("vir_bare", buildProjectIndex([]))).toBe(false);
  });

  /** An unresolved REPO id still narrows — it falls back to an exact compare
   *  against the card's own `repo`, which is a real answer. */
  test("an unresolved repo id still narrows", () => {
    expect(projectFilterNarrows("acme/ghost", index)).toBe(true);
  });

  /** The invariant tying the two together, asserted in BOTH directions:
   *  a filter narrows exactly when it drops some card. Stating it one way let
   *  `projectFilterNarrows` return true for everything and stay green. */
  test("narrows exactly when it drops a card", () => {
    const cards = [
      task({ repo: "acme/alpha" }),
      task({ repo: "acme/bravo" }),
      task({ virtualMcpId: "vir_bare" }),
      task(),
    ];
    for (const filterId of [
      null,
      "vir_gone",
      "acme/alpha",
      "acme/ghost",
      "vir_bare",
      NO_PROJECT_FILTER,
    ]) {
      const dropsSomething = cards.some(
        (c) => !taskMatchesProjectFilter(c, filterId, index),
      );
      expect({
        filterId,
        narrows: projectFilterNarrows(filterId, index),
      }).toEqual({ filterId, narrows: dropsSomething });
    }
  });
});

describe("taskMatchesProjects", () => {
  const index = buildProjectIndex([ALPHA, MONO_1, MONO_2]);
  const alpha = task({ repo: "acme/alpha" });
  const first = task({ repo: "acme/mono", virtualMcpId: "vir_m1" });
  const second = task({ repo: "acme/mono", virtualMcpId: "vir_m2" });

  test("a card in any of the picked projects matches", () => {
    const picked = ["acme/alpha", "vir_m1"];
    expect(taskMatchesProjects(alpha, picked, index)).toBe(true);
    expect(taskMatchesProjects(first, picked, index)).toBe(true);
    expect(taskMatchesProjects(second, picked, index)).toBe(false);
  });

  /** Alone, a deleted project's id lets every card through; beside a live
   *  project it must not. */
  test("an id nothing resolves is left out", () => {
    expect(taskMatchesProjects(second, ["vir_gone"], index)).toBe(true);
    expect(taskMatchesProjects(second, ["vir_gone", "vir_m1"], index)).toBe(
      false,
    );
    expect(taskMatchesProjects(first, ["vir_gone", "vir_m1"], index)).toBe(
      true,
    );
  });
});

describe("filterAfterCreate", () => {
  const index = buildProjectIndex([ALPHA]);

  test("keeps a filter the new card survives", () => {
    expect(
      filterAfterCreate(task({ repo: "acme/alpha" }), ["acme/alpha"], index),
    ).toEqual(["acme/alpha"]);
  });

  /** A card you just typed must never be invisible on the board that made it.
   *  Widening is visible; an empty lane is not. */
  test("clears a filter the new card would fall outside", () => {
    expect(filterAfterCreate(task(), ["acme/alpha"], index)).toEqual([]);
  });

  test("leaves an unfiltered board unfiltered", () => {
    expect(filterAfterCreate(task(), [], index)).toEqual([]);
  });
});

describe("stampableEntries", () => {
  /** A repo-less project is reached through `virtualMcpId`; a shared
   *  repository is one option per project. */
  test("offers every project, and repositories no project claims", () => {
    const index = buildProjectIndex(
      [ALPHA, BARE, MONO_1, MONO_2],
      ["acme/orphan"],
    );
    expect(stampableEntries(index).map((e) => e.id)).toEqual([
      "acme/alpha",
      "vir_m2",
      "vir_bare",
      "vir_m1",
      "acme/orphan",
    ]);
  });

  /**
   * A project whose repo connection was torn down still REPORTS its repo —
   * `projectRepo` answers for `detached` on purpose, so its existing cards stay
   * visible. Stamping a NEW card with it would be unrecoverable: no PR can be
   * opened there, so `shouldAdvanceToReview`'s `repo != null && !hasPr` never
   * passes and the card sits In Progress forever.
   */
  test("refuses a project whose connection was torn down", () => {
    const detached = {
      id: "vir_d",
      title: "Detached",
      created_at: "2026-01-01T00:00:00Z",
      metadata: {
        repository: {
          url: "https://github.com/acme/gone",
          owner: "acme",
          name: "gone",
          connectionId: "c_gone",
        },
      },
      connections: [],
    } as unknown as VirtualMCPEntity;
    const index = buildProjectIndex([ALPHA, detached]);
    expect(index.byRepo.has("acme/gone")).toBe(true);
    expect(stampableEntries(index).map((e) => e.id)).toEqual(["acme/alpha"]);
  });

  /**
   * The gate reads the PROJECT's attachment, never the org's connection list.
   * A list-based gate emptied this picker in every org that reaches its
   * repositories another way, and on every frame before that list resolved —
   * a worse failure than the one it prevents, because it is the common case.
   */
  test("offers a project the org lists no mcp-github connection for", () => {
    const index = buildProjectIndex([ALPHA]);
    expect(stampableEntries(index).map((e) => e.id)).toEqual(["acme/alpha"]);
  });

  test("offers a repository no project claims", () => {
    const index = buildProjectIndex([], ["acme/orphan"]);
    expect(stampableEntries(index).map((e) => e.id)).toEqual(["acme/orphan"]);
  });
});

/**
 * Scope is a narrowing of the INPUT, not a value in the board's filter. The
 * filter is an exact string match, and scoping through it hid every repo-less
 * card the moment a project was picked — see `task-board/filters-search.test.ts`
 * for the inverted form of that bug.
 */
describe("tasksForProject", () => {
  const index = buildProjectIndex([
    project("p1", "Store", "acme/store"),
    project("p2", "App", "acme/app"),
  ]);

  test("keeps only the cards attributed to the project", () => {
    const store = task({ repo: "acme/store" });
    const app = task({ repo: "acme/app" });
    expect(tasksForProject([store, app], index, "p1")).toEqual([store]);
  });

  test("a project with no cards gets none rather than everything", () => {
    expect(
      tasksForProject([task({ repo: "acme/store" })], index, "p9"),
    ).toEqual([]);
  });

  /** The reason this cannot be the `?repo=` filter: a repo-less project has no
   *  string to match on and is reached through its runs. */
  test("a repo-less project keeps the cards its runs claim", () => {
    const repoless = buildProjectIndex([project("p3", "Ops")]);
    const linked = task({ virtualMcpId: "p3" });
    expect(
      tasksForProject([linked, task({ repo: "acme/store" })], repoless, "p3"),
    ).toEqual([linked]);
  });

  /** Two projects over one monorepo both claim the card, the same answer the
   *  sidebar and the home already give. */
  test("a shared repository alone counts for none of the projects pinning it", () => {
    const shared = buildProjectIndex([
      project("a", "A", "acme/mono"),
      project("b", "B", "acme/mono"),
    ]);
    const card = task({ repo: "acme/mono" });
    expect(tasksForProject([card], shared, "a")).toEqual([]);
    expect(tasksForProject([card], shared, "b")).toEqual([]);
  });
});

describe("stamped projects", () => {
  const stamped = (virtualMcpId: string, repo: string | null = null) => ({
    ...task({ repo }),
    virtualMcpId,
  });
  const index = buildProjectIndex([ALPHA, MONO_1, MONO_2]);

  test("a shared repository is one option per project", () => {
    expect(index.options.map((e) => [e.id, e.title, e.repo])).toEqual([
      ["acme/alpha", "Alpha", "acme/alpha"],
      ["vir_m2", "Checkout", "acme/mono"],
      ["vir_m1", "Storefront", "acme/mono"],
    ]);
    expect(entryForFilter("vir_m1", index)?.title).toBe("Storefront");
    // The bucket itself stays, for the cards nobody stamped.
    expect(entryForFilter("acme/mono", index)?.projects).toHaveLength(2);
  });

  test("the stamp names one project where the repository named none", () => {
    const card = stamped("vir_m2", "acme/mono");
    expect(projectsForTask(card, index).map((p) => p.id)).toEqual(["vir_m2"]);
    expect(entryForTask(card, index)?.id).toBe("vir_m2");
    expect(projectsForTask(task({ repo: "acme/mono" }), index)).toEqual([]);
  });

  test("a run in one of the siblings names that sibling", () => {
    const card = task({ repo: "acme/mono", virtualMcpId: "vir_m1" });
    expect(entryForTask(card, index)?.id).toBe("vir_m1");
  });

  test("the stamp outranks the repository and the runs", () => {
    const card = {
      ...stamped("vir_a", "acme/mono"),
      threads: [{ virtualMcpId: "vir_m1" }],
    };
    expect(projectForTask(card, index)?.id).toBe("vir_a");
  });

  test("a project's board holds only the cards stamped or run for it", () => {
    const cards = [
      { id: "mine", ...stamped("vir_m1", "acme/mono") },
      { id: "sibling", ...stamped("vir_m2", "acme/mono") },
      { id: "shared", ...task({ repo: "acme/mono" }) },
    ];
    expect(tasksForProject(cards, index, "vir_m1").map((c) => c.id)).toEqual([
      "mine",
    ]);
  });

  test("a project option filters by the project, not the repository", () => {
    expect(
      taskMatchesProjectFilter(stamped("vir_m1", "acme/mono"), "vir_m1", index),
    ).toBe(true);
    expect(
      taskMatchesProjectFilter(stamped("vir_m2", "acme/mono"), "vir_m1", index),
    ).toBe(false);
    expect(
      taskMatchesProjectFilter(task({ repo: "acme/mono" }), "vir_m1", index),
    ).toBe(false);
  });

  test("a repository filter does not admit a card stamped elsewhere", () => {
    const card = stamped("vir_a", "acme/mono");
    expect(taskMatchesProjectFilter(card, "acme/mono", index)).toBe(false);
    expect(taskMatchesProjectFilter(card, "acme/alpha", index)).toBe(true);
    expect(taskMatchesProjectFilter(card, NO_PROJECT_FILTER, index)).toBe(
      false,
    );
  });

  test("an unknown stamp falls back to the repository", () => {
    const card = stamped("vir_gone", "acme/alpha");
    expect(projectForTask(card, index)?.id).toBe("vir_a");
    expect(taskMatchesProjectFilter(card, "acme/alpha", index)).toBe(true);
  });

  test("stampFor writes the project only when the option is one", () => {
    expect(stampFor(entryForFilter("vir_m1", index) ?? null)).toEqual({
      repo: "acme/mono",
      virtualMcpId: "vir_m1",
    });
    expect(
      stampFor(
        entryForFilter("acme/orphan", buildProjectIndex([], ["acme/orphan"])) ??
          null,
      ),
    ).toEqual({ repo: "acme/orphan", virtualMcpId: null });
    expect(stampFor(null)).toEqual({ repo: null, virtualMcpId: null });
  });
});
