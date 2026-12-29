/**
 * Which filter fields a set of `TaskFilters` actually narrows by — the pure
 * half of the view controls.
 *
 * Kept separate from the components because two surfaces have to agree on it:
 * the applied-filters strip draws one chip per active field, and the filter
 * button's dot lights up when there is at least one. A field that narrows
 * nothing must appear in neither, and `projects` is the one where "set" and
 * "narrows" come apart — an id the index cannot resolve narrows nothing (see
 * `narrowingProjects`).
 */

import { narrowingProjects, type ProjectIndex } from "@/lib/project-index";
import type { TaskBoardItem } from "./config";
import { taskMatchesFilters, type TaskFilters } from "./task-filters-core";

/** Every field the filter menu offers, in the order both surfaces list it. */
const FILTER_FIELD_IDS = [
  "sprint",
  "assignee",
  "priority",
  "due",
  "tags",
  "project",
] as const;

export type FilterFieldId = (typeof FILTER_FIELD_IDS)[number];

export function activeFilterFieldIds(
  filters: TaskFilters,
  index: ProjectIndex,
): FilterFieldId[] {
  return FILTER_FIELD_IDS.filter((id) => {
    switch (id) {
      case "assignee":
        return filters.assignee !== null;
      case "priority":
        return filters.priority !== null;
      case "due":
        return filters.due !== null;
      case "tags":
        return filters.tags.length > 0;
      case "project":
        return narrowingProjects(filters.projects, index).length > 0;
      // The running sprint is where the board opens; its chip says so, since nothing else in the header does.
      case "sprint":
        return filters.sprint !== null;
      default: {
        const exhaustive: never = id;
        return exhaustive;
      }
    }
  });
}

/** Clearing one chip leaves the others alone. A cleared sprint shows every sprint. */
export function withFieldCleared(
  filters: TaskFilters,
  id: FilterFieldId,
): TaskFilters {
  switch (id) {
    case "assignee":
      return { ...filters, assignee: null };
    case "priority":
      return { ...filters, priority: null };
    case "due":
      return { ...filters, due: null };
    case "tags":
      return { ...filters, tags: [] };
    case "project":
      return { ...filters, projects: [] };
    case "sprint":
      return { ...filters, sprint: null };
    default: {
      const exhaustive: never = id;
      return exhaustive;
    }
  }
}

/** How many cards have one value of a field, with the other fields' filters
 *  still on. The field is cleared first: a field that takes several values
 *  would count the cards of those already picked too. */
export function countWithValue(
  items: readonly TaskBoardItem[],
  filters: TaskFilters,
  id: FilterFieldId,
  pick: (filters: TaskFilters) => TaskFilters,
  index: ProjectIndex,
): number {
  const alone = pick(withFieldCleared(filters, id));
  return items.filter((item) => taskMatchesFilters(item, alone, index)).length;
}
