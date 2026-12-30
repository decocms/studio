/**
 * A page's PageSpeed Insights result as the Monitor reads it: the API measures
 * it (`apps/api/src/monitoring/pagespeed.ts`), the Performance tab draws it.
 */

import { z } from "zod";

export const PAGESPEED_STRATEGIES = ["mobile", "desktop"] as const;
export type PageSpeedStrategy = (typeof PAGESPEED_STRATEGIES)[number];

export const PAGESPEED_METRICS = ["lcp", "cls", "tbt", "fcp"] as const;
export type PageSpeedMetric = (typeof PAGESPEED_METRICS)[number];

/**
 * The Lighthouse audits the Monitor names. Lighthouse adds and renames audits
 * between versions; one missing here is left out instead of shown untranslated.
 */
export const PAGESPEED_FIXES = [
  "bootup-time",
  "cache-insight",
  "cls-culprits-insight",
  "document-latency-insight",
  "dom-size-insight",
  "duplicated-javascript-insight",
  "font-display-insight",
  "forced-reflow-insight",
  "image-delivery-insight",
  "lcp-discovery-insight",
  "legacy-javascript-insight",
  "mainthread-work-breakdown",
  "network-dependency-tree-insight",
  "render-blocking-insight",
  "third-parties-insight",
  "total-byte-weight",
  "unsized-images",
  "unused-css-rules",
  "unused-javascript",
] as const;
export type PageSpeedFix = (typeof PAGESPEED_FIXES)[number];

const MetricValue = z.object({
  value: z.number(),
  /** Lighthouse's 0-1 score for this metric, which sets its color. */
  score: z.number(),
});

export const PageSpeedResultSchema = z.discriminatedUnion("status", [
  z.object({
    status: z.literal("failed"),
    reason: z.enum([
      /** No production domain is known for the site. */
      "no_domain",
      /** The site refuses Google's visit. */
      "blocked",
      /** Google couldn't open the page. */
      "unreachable",
      "quota",
      "error",
    ]),
  }),
  z.object({
    status: z.literal("measured"),
    /** The page measured: the site's home. */
    url: z.string(),
    measuredAt: z.string(),
    /** 0-100. */
    score: z.number(),
    metrics: z.object({
      lcp: MetricValue.nullable(),
      cls: MetricValue.nullable(),
      tbt: MetricValue.nullable(),
      fcp: MetricValue.nullable(),
    }),
    fixes: z.array(
      z.object({
        id: z.enum(PAGESPEED_FIXES),
        /** Estimated time saved, when Lighthouse gives one. */
        savingsMs: z.number().nullable(),
      }),
    ),
  }),
]);
export type PageSpeedResult = z.infer<typeof PageSpeedResultSchema>;
