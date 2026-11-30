/**
 * An experiment's goals: names of events the site already sends (`purchase`,
 * `add_to_cart`…). Nothing checks a name against the site, so one it never
 * sends reads as 0%. The versions are compared on the first conversion goal.
 */

import { KEYS } from "@/lib/query-keys";

/** The same limits `EXPERIMENT_UPDATE` enforces. */
export const MAX_GOALS = 20;
export const MAX_GOAL_LENGTH = 200;
/** Every result already counts visitors: it is the base, not a goal. */
const VISITORS = "visitors";
/** What the results compare when no goal is saved. */
const PURCHASE = "purchase";
/** Deco Analytics' "saw the change" event: the base the exposed are counted
 *  on, never what the versions are compared on. */
const EXPOSURE = "experience_impression";

/** Goals as they are saved: trimmed, unique, at most {@link MAX_GOALS}. */
export function normalizeGoals(goals: readonly string[]): string[] {
  return [...new Set(goals.map((g) => g.trim()))]
    .filter((g) => g && g !== VISITORS && g.length <= MAX_GOAL_LENGTH)
    .slice(0, MAX_GOALS);
}

/** The goal the versions are compared on: the first saved conversion goal,
 *  as the editor shows it, else purchase. */
export function primaryGoal(goals: readonly string[]): string {
  return normalizeGoals(goals).find((g) => g !== EXPOSURE) ?? PURCHASE;
}

/** The goal to mark as compared: what the results answered with, else what
 *  they are asked for (while they load, or where analytics is not wired). */
export function comparedGoal(
  statsGoal: string | null | undefined,
  goals: readonly string[],
): string {
  return statsGoal ?? primaryGoal(goals);
}

/** What to refetch after an experiment update. Saving goals moves the results
 *  to a new key the screen fetches on its own, so only the list refetches:
 *  the old key's read would hold the save and be thrown away. Any other edit
 *  (a status that starts the window) refetches the results too. */
export function updateInvalidation(
  locator: string,
  site: string,
  input: { goals?: readonly string[] },
): { queryKey: readonly unknown[]; exact: boolean } {
  return {
    queryKey: KEYS.experiments(locator, site),
    exact: input.goals !== undefined,
  };
}

/** What the screen asks the results for: compared on the primary goal. */
export function resultsRequest(
  site: string,
  experiment: { key: string; goals: readonly string[] },
): { site: string; key: string; goalOnDash: string } {
  return {
    site,
    key: experiment.key,
    goalOnDash: primaryGoal(experiment.goals),
  };
}

/** The goal row the arms count: the one the results compared, else the first
 *  besides visitors (an answer from before `statsGoal` existed). */
export function conversionGoal<T extends { goal: string }>(
  goals: readonly T[],
  statsGoal: string | null | undefined,
): T | undefined {
  return (
    goals.find((g) => g.goal === statsGoal) ??
    goals.find((g) => g.goal !== VISITORS)
  );
}
