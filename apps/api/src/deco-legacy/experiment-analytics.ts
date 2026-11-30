/**
 * A/B experiment results — the native port of the deco.cx admin's Experiments
 * dashboard math (`decocms/admin-mcp/api/tools/experiments.ts` →
 * `experiment_results`), reading the SAME OneDollarStats (Plausible-compatible)
 * backend Studio's Monitor "Analytics" tab already reads.
 *
 * The traffic split is recorded as an event custom-property whose key is the
 * matcher block id: `event:props:<key>` = "true" (drawn in) | "false"
 * (default). Results are per-goal visitor counts for each variant, a daily
 * timeseries for the selected goal, and the A/B statistics (see ./ab-test.ts).
 *
 * Unconfigured (no ONEDOLLAR_BACKEND_API_KEY, or the site resolves to no host)
 * returns a `not_configured`/`no_site_data` outcome — never a wrong
 * zero. Env + host resolution mirror `api/routes/monitor.ts`.
 */

import { mapBounded } from "@decocms/shared/std";
import { getSettings } from "../settings";
import { analyticsQuery, isAnalyticsConfigured } from "./clickhouse-analytics";
import { toOneDollarHostname } from "./onedollarstats";
import { experimentStats, type Variant } from "./ab-test";

const OD_API = "https://deco.lilstts.com/plausible";
const OD_TIMEOUT_MS = 12_000;
/** Third-party POSTs one read keeps in flight, across every goal and host. */
const CONCURRENCY = 12;
/** "visitors" is the implicit baseline goal — every stat is relative to it. */
const VISITORS_GOAL = "visitors";
const PURCHASE_GOAL = "purchase";
/** The 20 goals a list may hold (the experiment schemas' cap), plus the
 *  implicit `purchase` and `goalOnDash`. Each costs two POSTs per host. */
const MAX_GOALS = 22;

/**
 * The goals to count and the one the statistics compare: `purchase`, then
 * `goalOnDash` (compared unless it is `visitors`, which falls back to
 * `purchase`), then the asked and the experiment's goals. Unlike Deco
 * Analytics event names, OneDollarStats goals are free text.
 */
export function legacyGoals(
  requested: string[],
  configured: string[],
  goalOnDash: string,
): { goals: string[]; statsGoal: string } {
  const goals = [
    ...new Set([PURCHASE_GOAL, goalOnDash, ...requested, ...configured]),
  ]
    .filter((g) => g && g !== VISITORS_GOAL)
    .slice(0, MAX_GOALS);
  return {
    goals,
    statsGoal: goals.includes(goalOnDash) ? goalOnDash : PURCHASE_GOAL,
  };
}

const SITE_SCOPE =
  "site_id IN (SELECT id FROM default.dim_sites WHERE name = {slug:String})";

export interface ExperimentResults {
  visitors: { default: number; variant: number };
  goals: { goal: string; default: number; variant: number }[];
  timeseries: { date: string; default: number; variant: number }[];
  stats: {
    totalParticipants: number;
    sampleSize: number;
    /** Null while either arm has no visitors or no conversions. */
    probabilityVariantBest: number | null;
    probabilityDefaultBest: number | null;
  };
}

export interface ExperimentResultsInput {
  slug: string;
  /** Experiment key — the `event:props:<key>` the variants are split on. */
  testName: string;
  /** Inclusive window, `YYYY-MM-DD`. */
  since: string;
  until: string;
  /** Goals to aggregate conversions for (the visitors baseline is implicit). */
  goals: string[];
  /** Goal plotted in the timeseries and used for the statistics. */
  goalOnDash: string;
}

interface OdRow {
  dimensions: string[];
  metrics: number[];
}

interface OdQuery {
  dimensions: string[];
  filters: PFilter[];
}

/**
 * The site's OneDollarStats hosts (busiest first, `www.` variant, deduped).
 * Resolved from the warehouse domain set — no Supabase, same bridge Monitor and
 * Infra Billing use. Empty when the warehouse isn't wired.
 */
async function siteOdHosts(
  slug: string,
  since: string,
  until: string,
): Promise<string[]> {
  const rows = await analyticsQuery<{ host: string }>(
    `SELECT host
       FROM default.fact_usage_daily_view
      WHERE ${SITE_SCOPE}
        AND date >= {since:Date} AND date <= {until:Date}
      GROUP BY host
      ORDER BY sum(requests) DESC
      LIMIT 25`,
    { slug, since, until },
  );
  return [
    ...new Set(rows.map((r) => toOneDollarHostname(r.host)).filter(Boolean)),
  ];
}

type PFilter = [string, string, string[]];

/** Why a result is absent is part of the answer — "the backend is not wired"
 *  and "this site reports no traffic" need different fixes. */
export type ExperimentResultsOutcome =
  | { status: "ok"; results: ExperimentResults }
  | { status: "not_configured" }
  | { status: "no_site_data" };

/**
 * Compute experiment results. Sums across every host the site is served on so a
 * www/apex split doesn't halve the counts.
 */
export async function queryExperimentResults(
  input: ExperimentResultsInput,
): Promise<ExperimentResultsOutcome> {
  const apiKey = getSettings().oneDollarStatsApiKey;
  if (!apiKey || !isAnalyticsConfigured()) return { status: "not_configured" };

  const { slug, testName, since, until, goalOnDash } = input;
  const hosts = await siteOdHosts(slug, since, until);
  if (hosts.length === 0) return { status: "no_site_data" };

  const propKey = `event:props:${testName}`;
  const dateRange: [string, string] = [since, until];

  // Always include the visitors baseline and the goal the statistics compare.
  const goals = Array.from(
    new Set([VISITORS_GOAL, goalOnDash, ...input.goals]),
  );

  /** One Plausible query on one host. A failure counts as no rows. */
  const post = async (host: string, query: OdQuery): Promise<OdRow[]> => {
    const res = await fetch(OD_API, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "x-api-key": apiKey,
        Accept: "application/json",
      },
      body: JSON.stringify({
        site_id: host,
        metrics: ["visitors"],
        date_range: dateRange,
        dimensions: query.dimensions,
        filters: query.filters,
        pagination: { limit: 10000, offset: 0 },
      }),
      signal: AbortSignal.timeout(OD_TIMEOUT_MS),
    }).catch(() => null);
    if (!res || !res.ok) return [];
    const payload = (await res.json().catch(() => null)) as {
      results?: OdRow[];
    } | null;
    return payload?.results ?? [];
  };

  /** Each query's rows across every host, all POSTs under one cap. */
  const runAll = async (queries: OdQuery[]): Promise<OdRow[][]> => {
    const jobs = queries.flatMap((query, i) =>
      hosts.map((host) => ({ i, host, query })),
    );
    const rows = await mapBounded(jobs, CONCURRENCY, (job) =>
      post(job.host, job.query),
    );
    const out = queries.map((): OdRow[] => []);
    jobs.forEach((job, k) => out[job.i]?.push(...(rows[k] ?? [])));
    return out;
  };

  // The variant flag lives in the event prop: "true" = test, "false" = default.
  const odQuery = (goal: string, variant: string, daily = false): OdQuery => {
    const isVisitors = goal === VISITORS_GOAL;
    return {
      dimensions: [
        ...(daily ? ["time:day"] : []),
        propKey,
        ...(isVisitors ? [] : ["event:goal"]),
      ],
      filters: [
        ["is", propKey, [variant]],
        ...(isVisitors ? [] : ([["is", "event:goal", [goal]]] as PFilter[])),
      ],
    };
  };
  const total = (result: OdRow[] = []) =>
    result.reduce((acc, r) => acc + (r.metrics?.[0] ?? 0), 0);

  // Per goal, the test side then the default; the daily series come last.
  const rows = await runAll([
    ...goals.flatMap((goal) => [odQuery(goal, "true"), odQuery(goal, "false")]),
    odQuery(goalOnDash, "false", true),
    odQuery(goalOnDash, "true", true),
  ]);
  const goalCounts = goals.map((goal, i) => ({
    goal,
    variant: total(rows[2 * i]),
    default: total(rows[2 * i + 1]),
  }));
  const tsDefault = rows[2 * goals.length] ?? [];
  const tsVariant = rows[2 * goals.length + 1] ?? [];

  const visitorsRow = goalCounts.find((g) => g.goal === VISITORS_GOAL);
  const visitors = {
    default: visitorsRow?.default ?? 0,
    variant: visitorsRow?.variant ?? 0,
  };

  // Merge the two variant timeseries by day (summed across hosts already).
  const byDate = new Map<string, { default: number; variant: number }>();
  for (const row of tsDefault) {
    const date = row.dimensions?.[0]?.split(" ")[0] ?? "";
    if (!date) continue;
    const entry = byDate.get(date) ?? { default: 0, variant: 0 };
    entry.default += row.metrics?.[0] ?? 0;
    byDate.set(date, entry);
  }
  for (const row of tsVariant) {
    const date = row.dimensions?.[0]?.split(" ")[0] ?? "";
    if (!date) continue;
    const entry = byDate.get(date) ?? { default: 0, variant: 0 };
    entry.variant += row.metrics?.[0] ?? 0;
    byDate.set(date, entry);
  }
  const mergedTimeseries = Array.from(byDate.entries())
    .map(([date, v]) => ({ date, ...v }))
    .sort((a, b) => a.date.localeCompare(b.date));

  // Converters over the whole window, as the goals table counts them: the
  // daily series would count a visitor once per day they converted.
  const converted = goalCounts.find((g) => g.goal === goalOnDash);
  const defaultVariant: Variant = {
    successes: converted?.default ?? 0,
    total: visitors.default,
  };
  const testVariant: Variant = {
    successes: converted?.variant ?? 0,
    total: visitors.variant,
  };

  return {
    status: "ok",
    results: {
      visitors,
      goals: goalCounts,
      timeseries: mergedTimeseries,
      stats: experimentStats(
        defaultVariant,
        testVariant,
        visitors.default + visitors.variant,
      ),
    },
  };
}
