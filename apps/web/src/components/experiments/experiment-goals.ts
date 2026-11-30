/**
 * An experiment's goals: names of events the site already sends (`purchase`,
 * `add_to_cart`…). Nothing checks a name against the site, so one it never
 * sends reads as 0%. The first goal is the one the versions are compared on.
 */

/** The same limits `EXPERIMENT_UPDATE` enforces. */
export const MAX_GOALS = 20;
export const MAX_GOAL_LENGTH = 200;
/** Every result already counts visitors: it is the base, not a goal. */
const VISITORS = "visitors";
/** What the results compare when no goal is saved. */
const PURCHASE = "purchase";

/** Goals as they are saved: trimmed, unique, at most {@link MAX_GOALS}. */
export function normalizeGoals(goals: readonly string[]): string[] {
  return [...new Set(goals.map((g) => g.trim()))]
    .filter((g) => g && g !== VISITORS && g.length <= MAX_GOAL_LENGTH)
    .slice(0, MAX_GOALS);
}

/** The goal the versions are compared on: the first saved one, else purchase. */
export function primaryGoal(goals: readonly string[]): string {
  return goals.find((g) => g !== VISITORS) ?? PURCHASE;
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
