/** What the alert history is filtered by, and how a filter matches. */

import type { AlertSeverity } from "@decocms/shared/alerts";
import { localDay } from "./parts";

export const ALL = "__all";

/** Local `YYYY-MM-DD` days, both included. */
export interface DayRange {
  from: string;
  to: string;
}

export interface HistoryFilter {
  place: string;
  kind: string;
  severity: AlertSeverity | typeof ALL;
  range: DayRange | null;
}

export const NO_FILTER: HistoryFilter = {
  place: ALL,
  kind: ALL,
  severity: ALL,
  range: null,
};

export function activeFilters(f: HistoryFilter) {
  return (
    Number(f.place !== ALL) +
    Number(f.kind !== ALL) +
    Number(f.severity !== ALL) +
    Number(f.range !== null)
  );
}

export function matchesFilter(
  f: HistoryFilter,
  r: {
    place: string;
    rule: string;
    severity: AlertSeverity;
    createdAt: string;
  },
) {
  const day = localDay(new Date(r.createdAt));
  return (
    (f.place === ALL || r.place === f.place) &&
    (f.kind === ALL || r.rule === f.kind) &&
    (f.severity === ALL || r.severity === f.severity) &&
    (f.range === null || (day >= f.range.from && day <= f.range.to))
  );
}

/** A select's options, keeping the chosen one even when no row has it now. */
export function withChosen(options: string[], chosen: string) {
  return chosen === ALL || options.includes(chosen)
    ? options
    : [...options, chosen];
}

/** The instants a day range covers here: from its first day's midnight up to,
 * not including, the midnight after its last day. */
export function rangeBounds(range: DayRange) {
  const start = (day: string, plusDays: number) => {
    const [y = 0, m = 1, d = 1] = day.split("-").map(Number);
    return new Date(y, m - 1, d + plusDays).toISOString();
  };
  return { since: start(range.from, 0), until: start(range.to, 1) };
}
