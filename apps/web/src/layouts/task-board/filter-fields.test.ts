import { describe, expect, test } from "bun:test";
import { buildProjectIndex, NO_PROJECT_FILTER } from "@/lib/project-index";
import type { TaskBoardItem } from "./config";
import {
  activeFilterFieldIds,
  countWithValue,
  withFieldCleared,
} from "./filter-fields";
import {
  BACKLOG_SPRINT_FILTER,
  EMPTY_FILTERS,
  type TaskFilters,
} from "./task-filters-core";

const EMPTY_INDEX = buildProjectIndex([]);
const SITE_INDEX = buildProjectIndex([], ["acme/site"]);

describe("activeFilterFieldIds", () => {
  test("no filters set means no chips", () => {
    expect(activeFilterFieldIds(EMPTY_FILTERS, EMPTY_INDEX)).toEqual([]);
  });

  test("free-text search is not a chip — it has its own control", () => {
    expect(
      activeFilterFieldIds({ ...EMPTY_FILTERS, search: "login" }, EMPTY_INDEX),
    ).toEqual([]);
  });

  test("listed in the menu's order, not the order they were set", () => {
    expect(
      activeFilterFieldIds(
        { ...EMPTY_FILTERS, tags: ["t1"], priority: "high" },
        EMPTY_INDEX,
      ),
    ).toEqual(["priority", "tags"]);
  });

  test("an empty tag list is not active", () => {
    expect(
      activeFilterFieldIds({ ...EMPTY_FILTERS, tags: [] }, EMPTY_INDEX),
    ).toEqual([]);
  });

  /** A project id the index cannot resolve lets every card through, so a chip
   *  for it would claim a narrowing the board is not doing. */
  test("a project filter that narrows nothing gets no chip", () => {
    expect(
      activeFilterFieldIds(
        { ...EMPTY_FILTERS, projects: ["vir_gone"] },
        EMPTY_INDEX,
      ),
    ).toEqual([]);
  });

  test("a resolvable project bucket does get a chip", () => {
    expect(
      activeFilterFieldIds(
        { ...EMPTY_FILTERS, projects: ["vir_gone", "acme/site"] },
        SITE_INDEX,
      ),
    ).toEqual(["project"]);
  });

  test("the no-project bucket narrows, so it gets a chip", () => {
    expect(
      activeFilterFieldIds(
        { ...EMPTY_FILTERS, projects: [NO_PROJECT_FILTER] },
        EMPTY_INDEX,
      ),
    ).toEqual(["project"]);
  });
});

describe("withFieldCleared", () => {
  test("clears only the named field", () => {
    const filters = {
      ...EMPTY_FILTERS,
      assignee: "u1",
      priority: "high" as const,
      tags: ["t1"],
      search: "login",
    };

    expect(withFieldCleared(filters, "priority")).toEqual({
      ...filters,
      priority: null,
    });
    expect(withFieldCleared(filters, "tags")).toEqual({
      ...filters,
      tags: [],
    });
  });

  test("leaves the free-text search alone", () => {
    expect(
      withFieldCleared({ ...EMPTY_FILTERS, search: "login" }, "assignee")
        .search,
    ).toBe("login");
  });
});

describe("countWithValue", () => {
  const card = (repo: string | null, priority = "none", tag?: string) =>
    ({
      title: "",
      description: null,
      repo,
      priority,
      tags: tag ? [{ id: tag, name: tag }] : [],
    }) as unknown as TaskBoardItem;

  /** Several tags match any of them, so the count of a second one must not
   *  include the cards of the first. */
  test("a second tag counts its own cards alone", () => {
    const cards = [
      card(null, "high", "bug"),
      card(null, "high", "docs"),
      card(null, "low", "docs"),
    ];
    const addDocs = (f: TaskFilters) => ({ ...f, tags: [...f.tags, "docs"] });
    const count = (filters: Partial<TaskFilters>) =>
      countWithValue(
        cards,
        { ...EMPTY_FILTERS, ...filters },
        "tags",
        addDocs,
        EMPTY_INDEX,
      );

    expect(count({ tags: ["bug"] })).toBe(2);
    /** The other fields still narrow it. */
    expect(count({ tags: ["bug"], priority: "high" })).toBe(1);
  });

  test("so does a second project", () => {
    const cards = [card("acme/site"), card("acme/site"), card(null)];
    expect(
      countWithValue(
        cards,
        { ...EMPTY_FILTERS, projects: ["acme/site"] },
        "project",
        (f) => ({ ...f, projects: [...f.projects, NO_PROJECT_FILTER] }),
        SITE_INDEX,
      ),
    ).toBe(1);
  });
});

describe("the sprint chip", () => {
  const withSprint = (sprint: string | null) => ({ ...EMPTY_FILTERS, sprint });

  test("any sprint, the running one included, or the backlog is a chip", () => {
    expect(activeFilterFieldIds(withSprint("sprint_now"), EMPTY_INDEX)).toEqual(
      ["sprint"],
    );
    expect(
      activeFilterFieldIds(withSprint(BACKLOG_SPRINT_FILTER), EMPTY_INDEX),
    ).toEqual(["sprint"]);
  });

  test("every sprint is no chip", () => {
    expect(activeFilterFieldIds(withSprint(null), EMPTY_INDEX)).toEqual([]);
  });

  test("clearing it shows every sprint", () => {
    expect(
      withFieldCleared(withSprint("sprint_old"), "sprint").sprint,
    ).toBeNull();
    expect(
      withFieldCleared(withSprint(BACKLOG_SPRINT_FILTER), "sprint").sprint,
    ).toBeNull();
  });
});
