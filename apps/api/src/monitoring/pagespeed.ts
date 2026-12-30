/**
 * PageSpeed Insights for a site's home. Google opens the page and scores it;
 * we send only the public URL. One measurement takes about 20 seconds and the
 * key has a daily quota, so results are kept for a day and concurrent readers
 * share one.
 *
 * The cache is keyed by host, not by organization: it holds a public page's
 * public score, and callers check that the org owns the site first.
 */

import { z } from "zod";
import {
  PAGESPEED_FIXES,
  type PageSpeedFix,
  type PageSpeedResult,
  type PageSpeedStrategy,
} from "@decocms/shared/pagespeed";
import {
  evictExpiredTtlCacheEntries,
  refreshTtlCacheEntry,
} from "../core/ttl-lru-cache";
import { createSingleFlight } from "../decofile/single-flight";

type Measured = Extract<PageSpeedResult, { status: "measured" }>;
type Failed = Extract<PageSpeedResult, { status: "failed" }>;

const DAY_MS = 86_400_000;
/** "Measure again" within this window gets the last result, to spare the quota. */
const FRESH_MS = 5 * 60_000;
const MAX_ENTRIES = 1000;
/** Google gives up on a page by itself at about a minute. */
const TIMEOUT_MS = 80_000;
const MAX_FIXES = 5;
/** Lighthouse's own cut for a passed audit. */
const PASSED = 0.9;

const Audit = z.object({
  score: z.number().nullish(),
  numericValue: z.number().optional(),
  metricSavings: z.record(z.string(), z.number()).optional(),
});

const PsiAnswer = z.object({
  lighthouseResult: z.object({
    categories: z.object({
      performance: z.object({ score: z.number() }),
    }),
    audits: z.record(z.string(), Audit),
  }),
});

const PsiError = z.object({ error: z.object({ message: z.string() }) });

/** Null when the answer carries no performance score. */
export function parsePageSpeed(
  json: unknown,
  url: string,
  measuredAt: string,
): Measured | null {
  const parsed = PsiAnswer.safeParse(json);
  if (!parsed.success) return null;
  const { audits, categories } = parsed.data.lighthouseResult;
  const metric = (id: string) => {
    const audit = audits[id];
    return typeof audit?.numericValue === "number" &&
      typeof audit.score === "number"
      ? { value: audit.numericValue, score: audit.score }
      : null;
  };
  return {
    status: "measured",
    url,
    measuredAt,
    score: Math.round(categories.performance.score * 100),
    metrics: {
      lcp: metric("largest-contentful-paint"),
      cls: metric("cumulative-layout-shift"),
      tbt: metric("total-blocking-time"),
      fcp: metric("first-contentful-paint"),
    },
    fixes: topFixes(audits),
  };
}

/** The failed audits that cost the most time, then the ones scored worst. */
function topFixes(
  audits: Record<string, z.infer<typeof Audit>>,
): Measured["fixes"] {
  return PAGESPEED_FIXES.flatMap((id: PageSpeedFix) => {
    const audit = audits[id];
    if (typeof audit?.score !== "number" || audit.score >= PASSED) return [];
    // CLS savings are a score, not milliseconds.
    const { FCP = 0, LCP = 0, TBT = 0 } = audit.metricSavings ?? {};
    return [{ id, score: audit.score, savings: Math.max(FCP, LCP, TBT) }];
  })
    .sort((a, b) => b.savings - a.savings || a.score - b.score)
    .slice(0, MAX_FIXES)
    .map(({ id, savings }) => ({
      id,
      savingsMs: Math.round(savings) || null,
    }));
}

export function pageSpeedFailure(status: number, body: unknown): Failed {
  const parsed = PsiError.safeParse(body);
  const message = parsed.success ? parsed.data.error.message : "";
  const reason =
    status === 429
      ? "quota"
      : /status code:\s*(401|403|429)/i.test(message)
        ? "blocked"
        : /FAILED_DOCUMENT_REQUEST|ERRORED_DOCUMENT_REQUEST|DNS_FAILURE|INSECURE_DOCUMENT_REQUEST|CHROME_INTERSTITIAL/i.test(
              message,
            )
          ? "unreachable"
          : "error";
  return { status: "failed", reason };
}

const cache = new Map<string, { value: Measured; at: number }>();
const flights = createSingleFlight<Measured | Failed>();

/** Tests share the module's cache. */
export function clearPageSpeedCache(): void {
  cache.clear();
}

async function measure(
  host: string,
  strategy: PageSpeedStrategy,
  apiKey: string,
): Promise<Measured | Failed> {
  const url = `https://${host}/`;
  const query = new URLSearchParams({
    url,
    strategy,
    category: "performance",
  });
  try {
    const res = await fetch(
      `https://www.googleapis.com/pagespeedonline/v5/runPagespeed?${query}`,
      {
        // A header, so the key stays out of URLs that end up in logs.
        headers: { "x-goog-api-key": apiKey },
        signal: AbortSignal.timeout(TIMEOUT_MS),
      },
    );
    const body: unknown = await res.json().catch(() => null);
    const result = res.ok
      ? parsePageSpeed(body, url, new Date().toISOString())
      : pageSpeedFailure(res.status, body);
    if (result?.status === "measured") return result;
    console.error(
      `[pagespeed] ${strategy} measurement of ${host} failed: HTTP ${res.status} (${result?.reason ?? "no score"})`,
    );
    return result ?? { status: "failed", reason: "error" };
  } catch (err) {
    console.error(
      `[pagespeed] ${strategy} measurement of ${host} failed:`,
      err,
    );
    return { status: "failed", reason: "error" };
  }
}

/**
 * The home's score, from the last day unless `fresh`. Many stores answer only
 * with or only without `www.`, so an unreachable host is tried the other way.
 * Failures are never kept: the next reader tries again.
 */
export async function readPageSpeed(
  host: string,
  strategy: PageSpeedStrategy,
  { apiKey, fresh = false }: { apiKey: string; fresh?: boolean },
): Promise<Measured | Failed> {
  const key = `${strategy}:${host}`;
  const hit = cache.get(key);
  if (hit && Date.now() - hit.at < (fresh ? FRESH_MS : DAY_MS)) {
    return hit.value;
  }
  return flights.run(key, async () => {
    let result = await measure(host, strategy, apiKey);
    if (result.status === "failed" && result.reason === "unreachable") {
      const other = host.startsWith("www.") ? host.slice(4) : `www.${host}`;
      result = await measure(other, strategy, apiKey);
    }
    if (result.status === "measured") {
      refreshTtlCacheEntry(cache, key, result);
      evictExpiredTtlCacheEntries(cache, MAX_ENTRIES, DAY_MS);
    }
    return result;
  });
}
