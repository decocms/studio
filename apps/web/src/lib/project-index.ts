/**
 * The Tasks board's one list of work buckets — where a repository IS a project.
 *
 * The board used to narrow by two vocabularies that named the same thing. The
 * ambient app-wide scope (`?virtualmcpid=`) spoke PROJECTS; the board's own
 * control (`?repo=`) spoke `owner/name` strings; and two more copies of the
 * repo→project rule lived in the org home's feed and the sidebar's task groups.
 * Four places, three vocabularies, one relation.
 *
 * This is that relation, once. A `ProjectIndexEntry` is a bucket of work: the
 * project you recognize, carrying the repository it pins as a subtitle. Picking
 * one on the board is picking a project — which is what the picker now says,
 * because a repository is how a project is identified on a task, not a second
 * thing to choose.
 *
 * A card may also carry `virtualMcpId`, the project it was stamped for. When
 * the index knows that project it outranks every inference below — it is the
 * only way to tell apart projects that share one repository. `repo` keeps its
 * shape and its writers, so every server consumer of it
 * (`shouldAdvanceToReview`, the reviewer's connection pin, stall recovery,
 * GLOBAL_SEARCH) keeps working untouched.
 *
 * WHAT IS NOT HERE, deliberately:
 *  - No write to `?virtualmcpid=` from a board control. Coupling the exact
 *    board filter to the inclusive ambient scope is what #6801 removed, and
 *    re-creating it from the other end would hide every repo-less card the
 *    moment a project was picked.
 *
 * Pure and hook-free on purpose: attribution is the feature, and it is a thing
 * a unit test can hold. {@link useProjectIndex} is the React front door.
 */

import type { VirtualMCPEntity } from "@decocms/shared/sdk/types";
import { projectRepo, resolveRepositoryAttachment } from "./repository-binding";

/** The repo field can also contain a project id written by existing clients. */
export interface AttributableTask {
  repo?: string | null;
  /** The project the card was stamped for, which outranks every inference. */
  virtualMcpId?: string | null;
  threads?: readonly { virtualMcpId?: string | null }[];
}

/**
 * The board's "no project" bucket. Its WIRE VALUE is unchanged from the repo
 * filter it replaces, so every `?repo=__no_repo__` link anyone has shared keeps
 * selecting the same control.
 */
export const NO_PROJECT_FILTER = "__no_repo__";

/**
 * Repository identity, folded. GitHub treats `owner/repo` case-insensitively
 * and so must every join built on it.
 *
 * Local rather than imported from `@decocms/shared/github-repo-scope`, whose
 * `repoIdentity` is private to that module and composes `owner` and `repo`
 * separately — a card carries the two already joined. The two must agree; they
 * are the same one-line rule.
 */
export function normalizeRepo(label: string | null | undefined): string {
  return (label ?? "").trim().toLowerCase();
}

/**
 * One bucket of work on the board.
 *
 * `kind: "repo"` — keyed by the normalized `owner/name`. `projects` holds EVERY
 * project pinning that repository: none (a repository nobody has made a project
 * of), one (the ordinary case — the entry IS that project), or several (two
 * projects over one monorepo, which the data model has allowed since migration
 * 158 dropped its one-parent trigger).
 *
 * `kind: "project"` — keyed by the `vir_…` id: a project with no repository,
 * or one of several sharing a repository (an option, see
 * {@link ProjectIndex.options}). Cards reach it through a stamp, a linked
 * thread, or a project id stored in `repo`.
 */
export interface ProjectIndexEntry {
  /** The value the board's `?repo=` param carries for this bucket. */
  id: string;
  kind: "repo" | "project";
  /** `owner/name` in its first-seen display casing, or null for a repo-less project. */
  repo: string | null;
  /** What the picker and the chip read: the project's name, or the repository's. */
  title: string;
  /** Every project in this bucket, `created_at` asc then `id` asc. */
  projects: VirtualMCPEntity[];
}

export interface ProjectIndex {
  /** Projects first (by title), then unclaimed repositories (by label). */
  entries: ProjectIndexEntry[];
  /**
   * What a picker offers: {@link entries} with every shared repository split
   * into one entry per project, keyed by project id. A card can be stamped for
   * one of those projects, so each is a choice of its own. The shared bucket
   * stays in {@link entries} for `?repo=owner/name` links.
   */
  options: ProjectIndexEntry[];
  /** Option id → option, for the ids {@link byId} does not hold. */
  byOption: Map<string, ProjectIndexEntry>;
  byId: Map<string, ProjectIndexEntry>;
  /** Normalized `owner/name` → entry. */
  byRepo: Map<string, ProjectIndexEntry>;
  /**
   * Project id → its entry. Two projects sharing a repository BOTH map to the
   * same entry, so nothing overwrites anything — which is the whole difference
   * from the `Map<repo, project>` this replaces, where the last project
   * iterated won and its sibling's cards were routed to it silently.
   */
  byProject: Map<string, ProjectIndexEntry>;
}

/** `created_at` asc, `id` asc — so a bucket's representative never depends on
 *  the order its projects happened to arrive in. */
function byCreation(a: VirtualMCPEntity, b: VirtualMCPEntity): number {
  const created = (a.created_at ?? "").localeCompare(b.created_at ?? "");
  return created !== 0 ? created : a.id.localeCompare(b.id);
}

/**
 * A bucket's display name: its project's when exactly one project names it,
 * the repository's otherwise — neither sibling's name is honest for the other's
 * work, and an unclaimed repository has only itself to be called.
 */
function entryTitle(entry: ProjectIndexEntry): string {
  if (entry.projects.length === 1) {
    return entry.projects[0]?.title ?? entry.repo ?? entry.id;
  }
  return entry.repo ?? entry.id;
}

/**
 * The board's buckets, from the org's projects and every repository in play.
 *
 * `extraRepos` is what keeps the index CLOSED over the cards it will be asked
 * about: callers pass every `task.repo` in the loaded list, so a card whose
 * repository no project claims still lands in a bucket instead of falling into
 * "No project". The board additionally passes the org's imported repositories,
 * which can only add empty buckets to the picker — a repository that no card
 * and no project names cannot change any card's attribution.
 */
export function buildProjectIndex(
  projects: readonly VirtualMCPEntity[],
  extraRepos: readonly (string | null | undefined)[] = [],
): ProjectIndex {
  const byRepo = new Map<string, ProjectIndexEntry>();
  const byProject = new Map<string, ProjectIndexEntry>();
  const repoless: ProjectIndexEntry[] = [];

  /** The bucket for a repository, created on first sight. Keeps the casing it
   *  was first seen in — the label is for reading, the key is for joining. */
  const repoEntry = (label: string): ProjectIndexEntry => {
    const key = normalizeRepo(label);
    const existing = byRepo.get(key);
    if (existing) return existing;
    const entry: ProjectIndexEntry = {
      id: key,
      kind: "repo",
      repo: label.trim(),
      title: label.trim(),
      projects: [],
    };
    byRepo.set(key, entry);
    return entry;
  };

  for (const project of projects) {
    const repo = projectRepo(project);
    if (repo) {
      const entry = repoEntry(repo);
      entry.projects.push(project);
      byProject.set(project.id, entry);
      continue;
    }
    const entry: ProjectIndexEntry = {
      id: project.id,
      kind: "project",
      repo: null,
      title: project.title,
      projects: [project],
    };
    repoless.push(entry);
    byProject.set(project.id, entry);
  }

  for (const label of extraRepos) {
    const trimmed = (label ?? "").trim();
    // A project-id stamp must not create a second bucket with the same id.
    if (trimmed && !byProject.has(trimmed)) repoEntry(trimmed);
  }

  for (const entry of byRepo.values()) {
    entry.projects.sort(byCreation);
    entry.title = entryTitle(entry);
  }

  const claimed = [...byRepo.values()].filter((e) => e.projects.length > 0);
  const unclaimed = [...byRepo.values()].filter((e) => e.projects.length === 0);
  const byTitle = (a: ProjectIndexEntry, b: ProjectIndexEntry) =>
    a.title.localeCompare(b.title);
  const entries = [
    ...[...claimed, ...repoless].sort(byTitle),
    ...unclaimed.sort(byTitle),
  ];
  const perProject = [...claimed, ...repoless].flatMap((entry) =>
    entry.projects.length > 1
      ? entry.projects.map(
          (project): ProjectIndexEntry => ({
            id: project.id,
            kind: "project",
            repo: entry.repo,
            title: project.title,
            projects: [project],
          }),
        )
      : [entry],
  );
  const options = [...perProject.sort(byTitle), ...unclaimed];

  return {
    entries,
    options,
    byId: new Map(entries.map((entry) => [entry.id, entry] as const)),
    byOption: new Map(options.map((entry) => [entry.id, entry] as const)),
    byRepo,
    byProject,
  };
}

/** The project a card was stamped for, when the index knows it. An unknown
 *  stamp (a project past the listed page, or the first frame before the list
 *  lands) falls back to inference rather than hiding the card. */
function stampedProject(
  task: AttributableTask,
  index: ProjectIndex,
): VirtualMCPEntity | undefined {
  const id = task.virtualMcpId?.trim();
  if (!id) return undefined;
  return index.byProject.get(id)?.projects.find((p) => p.id === id);
}

/**
 * Which bucket a card belongs to, or null when nothing says.
 *
 * A stamped project decides. Then threads, then `repo` read as an exact
 * project id, then `repo` as a case-insensitive repository name. A hint that
 * names one of several projects sharing a repository resolves to that
 * project's own option.
 *
 * A repository several projects share names none of them: the card belongs to
 * no project until it is stamped, so it shows on the org board under "No
 * project" rather than on every sibling's board.
 */
export function entryForTask(
  task: AttributableTask,
  index: ProjectIndex,
): ProjectIndexEntry | null {
  const named = [
    stampedProject(task, index)?.id,
    ...(task.threads ?? []).map((thread) => thread.virtualMcpId),
    task.repo?.trim(),
  ];
  for (const id of named) {
    if (!id) continue;
    const entry = index.byProject.get(id);
    if (!entry) continue;
    return entry.projects.length > 1 ? (index.byOption.get(id) ?? null) : entry;
  }
  const repo = normalizeRepo(task.repo);
  const entry = repo ? index.byRepo.get(repo) : undefined;
  return entry && entry.projects.length <= 1 ? entry : null;
}

/** The projects a card is listed under: at most one, see {@link entryForTask}. */
export function projectsForTask(
  task: AttributableTask,
  index: ProjectIndex,
): VirtualMCPEntity[] {
  return entryForTask(task, index)?.projects ?? [];
}

/**
 * Every card that belongs to one project.
 *
 * The narrowing a PROJECT-SCOPED view applies before it does anything else —
 * the board rendered as a project's home, the org home's per-project lines.
 * Deliberately NOT the board's `?repo=` filter: that one is an exact string
 * match, so scoping through it hid every repo-less card the moment a project
 * was picked (see the inverted tests in `task-board/filters-search.test.ts`).
 * Scope is a narrowing of the INPUT; the filter is a choice the reader makes
 * inside it, and conflating the two is what made them indistinguishable.
 *
 * Attribution is `projectsForTask`, so a repo-less project is still reached
 * through its runs, and an unstamped card on a repository two projects share
 * belongs to neither — the same answer the sidebar and the home give. The
 * index must hold the org's projects, not just this one, or a shared
 * repository reads as this project's alone.
 */
export function tasksForProject<T extends AttributableTask>(
  tasks: readonly T[],
  index: ProjectIndex,
  projectId: string,
): T[] {
  return tasks.filter((task) =>
    projectsForTask(task, index).some((project) => project.id === projectId),
  );
}

/** The single project a card belongs to, or null when the answer is "several"
 *  or "none" — a caller that renders ONE name must be told when there isn't one. */
export function projectForTask(
  task: AttributableTask,
  index: ProjectIndex,
): VirtualMCPEntity | null {
  const named = projectsForTask(task, index);
  return named.length === 1 ? (named[0] ?? null) : null;
}

/**
 * The bucket a filter value names — by bucket id, then by repository, then by
 * project id. All three, because a bucket's id is not stable for the lifetime
 * of a link.
 *
 * The repository lookup makes a `?repo=` link written before any of this
 * existed resolve to a BUCKET rather than a bare string: those carry whatever
 * casing GitHub showed at the time, and `byId` is keyed on the folded form.
 *
 * The project lookup covers the other drift: a project with no repository is
 * keyed by its `vir_…` id, and the day someone imports a repository into it
 * that bucket is re-keyed to `owner/name`. Without this, every link anyone
 * shared while it was repo-less would fall through to the unresolved branch,
 * quietly stop filtering, and say nothing about it.
 */
export function entryForFilter(
  filterId: string,
  index: ProjectIndex,
): ProjectIndexEntry | undefined {
  return (
    index.byId.get(filterId) ??
    index.byRepo.get(normalizeRepo(filterId)) ??
    index.byOption.get(filterId) ??
    index.byProject.get(filterId)
  );
}

/**
 * Whether a card survives the board's project filter.
 *
 * The branches, and why each is what it is:
 *  - No filter: everything.
 *  - {@link NO_PROJECT_FILTER}: the cards no bucket claims, which includes an
 *    unstamped card on a repository several projects share. On the first
 *    frame `byProject` is still empty, so a thread-attributed card appears
 *    here and then leaves.
 *  - A stamped card the index knows, or a project's own option: membership is
 *    the project `projectsForTask` names, never the repository string.
 *  - A resolved bucket: the card's literal `repo` matches it (the exact test
 *    this replaces) OR the card RESOLVES into it. Since `entryForTask` reads
 *    threads before `repo`, that second clause also admits a card stamped for
 *    another repository that one of this project's runs touched — so buckets
 *    are inclusive, not a partition.
 *  - An id with no bucket: a repo-shaped id falls back to the raw
 *    case-insensitive compare, which is byte-identical to today and right for a
 *    link naming a repository nothing carries. Anything else — an unresolved
 *    `vir_…` id, or the first frame before the project list has loaded —
 *    resolves like an ABSENT filter, the rule `resolveSprintFilter` already
 *    documents for a URL that outlives what it names. Failing closed there
 *    would blank a project-filtered board on every cold load.
 */
export function taskMatchesProjectFilter(
  task: AttributableTask,
  filterId: string | null,
  index: ProjectIndex,
): boolean {
  if (filterId === null) return true;
  if (filterId === NO_PROJECT_FILTER) return entryForTask(task, index) === null;

  const entry = entryForFilter(filterId, index);
  if (!entry) {
    if (!filterId.includes("/")) return true;
    return normalizeRepo(task.repo) === normalizeRepo(filterId);
  }
  if (entry.kind === "project" || stampedProject(task, index)) {
    return projectsForTask(task, index).some((p) =>
      entry.projects.some((q) => q.id === p.id),
    );
  }
  if (entry.repo && normalizeRepo(task.repo) === normalizeRepo(entry.repo)) {
    return true;
  }
  return entryForTask(task, index) === entry;
}

/**
 * Whether this filter is actually narrowing anything.
 *
 * False for the one id {@link taskMatchesProjectFilter} lets every card
 * through: a `vir_…` the index cannot resolve — the first frame before the
 * project list has loaded, and a link naming a project since deleted. The
 * control must READ the way it behaves; a chip that shows a raw `vir_01j9x…`
 * over an unnarrowed board claims a filter that is not being applied.
 *
 * A repo-shaped id is always narrowing, resolved or not: it falls back to an
 * exact compare against the card's own `repo`, which is a real answer even
 * when nothing in the org declares that repository.
 */
export function projectFilterNarrows(
  filterId: string | null,
  index: ProjectIndex,
): boolean {
  if (filterId === null) return false;
  if (filterId === NO_PROJECT_FILTER) return true;
  return !!entryForFilter(filterId, index) || filterId.includes("/");
}

/**
 * The picked projects that narrow the board. An id the index cannot resolve
 * says nothing, so it is left out: beside a project that does resolve, it
 * would otherwise let every card through.
 */
export function narrowingProjects(
  filterIds: readonly string[],
  index: ProjectIndex,
): string[] {
  return filterIds.filter((id) => projectFilterNarrows(id, index));
}

/** Whether a card is in at least one of the picked projects. With none
 *  picked, or none that narrows, every card is. */
export function taskMatchesProjects(
  task: AttributableTask,
  filterIds: readonly string[],
  index: ProjectIndex,
): boolean {
  const picked = narrowingProjects(filterIds, index);
  return (
    picked.length === 0 ||
    picked.some((id) => taskMatchesProjectFilter(task, id, index))
  );
}

/**
 * The filter to keep after creating a card, or none, to widen back to all.
 *
 * A person who types a task while the board is narrowed must see it appear.
 * The board would rather drop its own filter than swallow the thing you just
 * made — and dropping it is visible, where an empty lane is not.
 */
export function filterAfterCreate(
  created: AttributableTask,
  filterIds: string[],
  index: ProjectIndex,
): string[] {
  return taskMatchesProjects(created, filterIds, index) ? filterIds : [];
}

/**
 * The options a card can be STAMPED with.
 *
 * Every project, each as its own option — including each of several that
 * share a repository, and a project with no repository, which a card reaches
 * through `virtualMcpId` alone. A repository no project claims is offered
 * too, stamping `repo` only.
 *
 * A project whose repository connection was torn down is left out:
 * `projectRepo` still answers for a `detached` project so its existing cards
 * stay visible, but no PR can ever be opened there, and the server refuses to
 * advance a card with `repo != null && !hasPr`. Stamping one parks a card In
 * Progress forever.
 *
 * The test is the project's own attachment, NOT the org's connection list. A
 * list-based gate empties this picker whenever the org reaches its repositories
 * some other way, and again on every frame before that list resolves — which is
 * a worse failure than the one it prevents, because it is the common case.
 */
export function stampableEntries(index: ProjectIndex): ProjectIndexEntry[] {
  return index.options.filter((entry) =>
    entry.projects.every(
      (project) =>
        entry.repo === null ||
        resolveRepositoryAttachment(project).status !== "detached",
    ),
  );
}

/** What picking an option writes on a card: its repository, and its project
 *  when it is one. */
export function stampFor(entry: ProjectIndexEntry | null): {
  repo: string | null;
  virtualMcpId: string | null;
} {
  return {
    repo: entry?.repo ?? null,
    virtualMcpId:
      entry?.projects.length === 1 ? (entry.projects[0]?.id ?? null) : null,
  };
}
