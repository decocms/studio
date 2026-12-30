/**
 * The site's PageSpeed Insights scores: Google's simulated visit to the home,
 * on a phone and on a computer, with what weighs most on it. It doesn't depend
 * on deco's CDN or on Deco Analytics, so every site with a domain has one.
 */

import { type ReactNode, useState } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { LinkExternal01, RefreshCw01 } from "@untitledui/icons";
import { toast } from "sonner";
import {
  PAGESPEED_METRICS,
  PAGESPEED_STRATEGIES,
  type PageSpeedMetric,
  type PageSpeedResult,
  PageSpeedResultSchema,
  type PageSpeedStrategy,
} from "@decocms/shared/pagespeed";
import { Badge } from "@decocms/ui/components/badge.tsx";
import { Button } from "@decocms/ui/components/button.tsx";
import { IconButton } from "@decocms/ui/components/icon-button.tsx";
import { Skeleton } from "@decocms/ui/components/skeleton.tsx";
import {
  Tooltip,
  TooltipContent,
  TooltipTrigger,
} from "@decocms/ui/components/tooltip.tsx";
import { cn } from "@decocms/ui/lib/utils.ts";
import { usePreferences } from "@/hooks/use-preferences.ts";
import { usePublicConfig } from "@/hooks/use-public-config";
import { type TFunction, useT } from "@/i18n/use-t.ts";
import { fetchJson } from "@/layouts/main-panel-tabs/analytics-tab";
import { formatRelativeTime } from "@/lib/format-time";
import { KEYS } from "@/lib/query-keys";
import { useProjectContext } from "@/sdk";
import { fmtMs } from "./analytics/panels";
import type { Band } from "./analytics/vitals-model";
import { RetryButton } from "./notice-actions";

type Measured = Extract<PageSpeedResult, { status: "measured" }>;

const HOUR_MS = 3_600_000;

/** Lighthouse's cuts, the same for the page's score and each metric's. */
function scoreBand(score: number): Band {
  return score >= 90 ? "good" : score >= 50 ? "needs work" : "poor";
}

const BAND_TEXT: Record<Band, string> = {
  good: "text-success",
  "needs work": "text-warning",
  poor: "text-destructive",
};
const BAND_BG: Record<Band, string> = {
  good: "bg-success",
  "needs work": "bg-warning",
  poor: "bg-destructive",
};

function bandLabel(band: Band, t: TFunction): string {
  switch (band) {
    case "good":
      return t("monitor.analytics.panels.vitals.good");
    case "needs work":
      return t("monitor.analytics.panels.vitals.needsWork");
    case "poor":
      return t("monitor.analytics.panels.vitals.poor");
    default: {
      const never: never = band;
      return never;
    }
  }
}

function metricName(metric: PageSpeedMetric, t: TFunction): string {
  switch (metric) {
    case "lcp":
      return t("monitor.analytics.panels.vitals.lcp");
    case "cls":
      return t("monitor.analytics.panels.vitals.cls");
    case "tbt":
      return t("monitor.pageSpeed.tbt");
    case "fcp":
      return t("monitor.analytics.panels.vitals.fcp");
    default: {
      const never: never = metric;
      return never;
    }
  }
}

const CLS_FORMAT = new Intl.NumberFormat(undefined, {
  minimumFractionDigits: 2,
  maximumFractionDigits: 3,
});

async function readScore(
  base: string,
  strategy: PageSpeedStrategy,
  fresh = false,
): Promise<PageSpeedResult> {
  return PageSpeedResultSchema.parse(
    await fetchJson(
      `${base}/pagespeed?strategy=${strategy}${fresh ? "&fresh=1" : ""}`,
    ),
  );
}

function usePageSpeed(base: string, strategy: PageSpeedStrategy) {
  const query = useQuery({
    queryKey: KEYS.pageSpeed(base, strategy),
    queryFn: () => readScore(base, strategy),
    retry: false,
    staleTime: HOUR_MS,
  });
  const measured = query.data?.status === "measured" ? query.data : null;
  return {
    measured,
    failure: query.data?.status === "failed" ? query.data.reason : "error",
    // Trying again after a failure takes as long as the first time.
    measuring: query.isFetching && !measured,
    retry: () => void query.refetch(),
  } as const;
}

/** `site` is the slug the Monitor reads the project under. */
export function PageSpeed({ site }: { site: string }) {
  const { org } = useProjectContext();
  if (usePublicConfig().pageSpeedEnabled !== true) return null;
  return (
    <PageSpeedCard
      key={site}
      base={`/api/${org.slug}/monitor/${encodeURIComponent(site)}`}
    />
  );
}

function PageSpeedCard({ base }: { base: string }) {
  const t = useT();
  const [{ language }] = usePreferences();
  const client = useQueryClient();
  const [strategy, setStrategy] = useState<PageSpeedStrategy>("mobile");
  const reads = {
    mobile: usePageSpeed(base, "mobile"),
    desktop: usePageSpeed(base, "desktop"),
  };
  const again = useMutation({
    mutationFn: () =>
      Promise.all(
        PAGESPEED_STRATEGIES.map(async (s) => {
          const result = await readScore(base, s, true);
          // A failed retry must not take away the score on screen.
          if (result.status !== "measured") throw new Error(result.reason);
          client.setQueryData(KEYS.pageSpeed(base, s), result);
        }),
      ),
    onError: () => toast.error(t("monitor.pageSpeed.againFailed")),
  });

  const read = reads[strategy];
  const { measured } = read;

  return (
    <section className="surface @container flex min-w-0 shrink-0 flex-col gap-5 px-4 pt-4 pb-5">
      <div className="flex items-start justify-between gap-4">
        <div className="flex min-w-0 flex-col gap-1">
          <h3 className="text-sm font-medium text-foreground">
            {t("monitor.pageSpeed.title")}
          </h3>
          {(measured || read.measuring) && (
            <p className="text-meta break-words">
              {measured
                ? t("monitor.pageSpeed.measured", {
                    host: new URL(measured.url).hostname,
                    ago: formatRelativeTime(
                      new Date(measured.measuredAt),
                      language,
                    ),
                  })
                : t("monitor.pageSpeed.measuring")}
            </p>
          )}
        </div>
        {measured && (
          <div className="flex shrink-0 items-center gap-1">
            <IconButton
              label={t("monitor.pageSpeed.again")}
              disabled={again.isPending}
              onClick={() => again.mutate()}
            >
              <RefreshCw01 className={cn(again.isPending && "animate-spin")} />
            </IconButton>
            <IconButton label={t("monitor.pageSpeed.report")} asChild>
              <a
                href={`https://pagespeed.web.dev/analysis?${new URLSearchParams({ url: measured.url, form_factor: strategy })}`}
                target="_blank"
                rel="noreferrer"
              >
                <LinkExternal01 />
              </a>
            </IconButton>
          </div>
        )}
      </div>

      {/* By the card's own width: the sidebar and the chat narrow it, not the window. */}
      <div className="grid gap-x-8 gap-y-5 @min-[40rem]:grid-cols-[auto_minmax(0,1fr)] @5xl:grid-cols-[auto_minmax(0,1fr)_minmax(0,1fr)]">
        <div
          role="group"
          aria-label={t("monitor.pageSpeed.device")}
          className="grid grid-cols-2 gap-2"
        >
          {PAGESPEED_STRATEGIES.map((s) => (
            <DeviceScore
              key={s}
              label={
                s === "mobile"
                  ? t("monitor.pageSpeed.mobile")
                  : t("monitor.pageSpeed.desktop")
              }
              loading={reads[s].measuring}
              score={reads[s].measured?.score ?? null}
              pressed={s === strategy}
              onClick={() => setStrategy(s)}
            />
          ))}
        </div>
        {measured ? (
          <>
            <Metrics result={measured} />
            <Fixes result={measured} />
          </>
        ) : read.measuring ? (
          <>
            <Skeleton className="h-32" />
            <Skeleton className="h-32 @min-[40rem]:col-span-2 @min-[40rem]:h-16 @5xl:col-span-1 @5xl:h-32" />
          </>
        ) : (
          <div className="flex flex-col items-start justify-center gap-3 @5xl:col-span-2">
            <p className="text-sm text-muted-foreground">
              {t(`monitor.pageSpeed.failed.${read.failure}`)}
            </p>
            <RetryButton onRetry={read.retry} />
          </div>
        )}
      </div>

      {measured && <p className="text-meta">{t("monitor.pageSpeed.lab")}</p>}
    </section>
  );
}

const RING_RADIUS = 27;
const RING_LENGTH = 2 * Math.PI * RING_RADIUS;

function DeviceScore({
  label,
  loading,
  score,
  pressed,
  onClick,
}: {
  label: string;
  loading: boolean;
  score: number | null;
  pressed: boolean;
  onClick: () => void;
}) {
  const t = useT();
  const band = score === null ? null : scoreBand(score);
  return (
    <Button
      type="button"
      variant="ghost"
      aria-pressed={pressed}
      onClick={onClick}
      className={cn(
        "h-full min-w-28 flex-col gap-1.5 rounded-xl px-3 py-3 font-normal",
        pressed && "bg-accent",
      )}
    >
      <span className="relative grid size-16 place-items-center">
        <svg
          viewBox="0 0 64 64"
          className="absolute inset-0 size-full -rotate-90"
          aria-hidden
        >
          <circle
            cx="32"
            cy="32"
            r={RING_RADIUS}
            fill="none"
            strokeWidth="5"
            className={cn("stroke-foreground/10", loading && "animate-pulse")}
          />
          {score !== null && score > 0 && band && (
            <circle
              cx="32"
              cy="32"
              r={RING_RADIUS}
              fill="none"
              stroke="currentColor"
              strokeWidth="5"
              strokeLinecap="round"
              strokeDasharray={`${(score / 100) * RING_LENGTH} ${RING_LENGTH}`}
              className={BAND_TEXT[band]}
            />
          )}
        </svg>
        <span
          className="tnum text-xl text-foreground"
          aria-label={
            score === null
              ? undefined
              : t("monitor.pageSpeed.outOf100", { score })
          }
        >
          {score ?? "—"}
        </span>
      </span>
      <span className="text-sm text-foreground">{label}</span>
      {/* Keeps its line while empty, so the two devices stay aligned. */}
      <span className="text-meta min-h-4">{band && bandLabel(band, t)}</span>
    </Button>
  );
}

function Metrics({ result }: { result: Measured }) {
  const t = useT();
  return (
    <div className="grid grid-cols-2 gap-2 @min-[40rem]:order-last @min-[40rem]:col-span-2 @min-[40rem]:grid-cols-4 @5xl:order-none @5xl:col-span-1 @5xl:grid-cols-2">
      {PAGESPEED_METRICS.map((metric) => {
        const reading = result.metrics[metric];
        const band = reading && scoreBand(reading.score * 100);
        return (
          <Explained
            key={metric}
            explanation={t(`monitor.pageSpeed.explain.${metric}`)}
            className="flex min-w-0 flex-col gap-0.5 rounded-xl px-3 py-2.5 text-left shadow-edge hover:bg-accent"
          >
            <span className="text-xs font-medium text-foreground">
              {metric.toUpperCase()}
            </span>
            <span className="text-meta">{metricName(metric, t)}</span>
            <span className="tnum mt-auto flex items-center gap-1.5 text-lg text-foreground">
              {band && (
                <span
                  role="img"
                  aria-label={bandLabel(band, t)}
                  className={cn("size-1.5 rounded-full", BAND_BG[band])}
                />
              )}
              {!reading
                ? "—"
                : metric === "cls"
                  ? CLS_FORMAT.format(reading.value)
                  : fmtMs(reading.value)}
            </span>
          </Explained>
        );
      })}
    </div>
  );
}

function Fixes({ result }: { result: Measured }) {
  const t = useT();
  return (
    <div className="flex min-w-0 flex-col gap-2">
      <h4 className="text-sm text-foreground">
        {t("monitor.pageSpeed.fixes")}
      </h4>
      {result.fixes.length === 0 ? (
        <p className="text-meta">{t("monitor.pageSpeed.noFixes")}</p>
      ) : (
        <ul className="flex flex-col gap-1.5 @min-[40rem]:max-w-sm">
          {result.fixes.map(({ id, savingsMs }) => (
            <li
              key={id}
              className="flex min-h-5 items-center gap-2 text-sm text-muted-foreground"
            >
              <span
                aria-hidden
                className="size-1 shrink-0 rounded-full bg-muted-foreground"
              />
              <span className="min-w-0 flex-1">
                {t(`monitor.pageSpeed.fix.${id}`)}
              </span>
              {savingsMs !== null && <Saving ms={savingsMs} />}
            </li>
          ))}
        </ul>
      )}
    </div>
  );
}

function Saving({ ms }: { ms: number }) {
  const t = useT();
  const label = t("monitor.pageSpeed.saves", { time: fmtMs(ms) });
  return (
    <Explained
      explanation={label}
      aria-label={label}
      className="shrink-0 rounded-full"
    >
      <Badge variant="success" className="tnum">
        −{fmtMs(ms)}
      </Badge>
    </Explained>
  );
}

/** Says what its content means on hover, on focus and, without a mouse, on tap. */
function Explained({
  explanation,
  className,
  children,
  "aria-label": ariaLabel,
}: {
  explanation: string;
  className?: string;
  children: ReactNode;
  "aria-label"?: string;
}) {
  const [open, setOpen] = useState(false);
  return (
    <Tooltip open={open} onOpenChange={setOpen}>
      <TooltipTrigger
        type="button"
        aria-label={ariaLabel}
        className={cn("focus-ring", className)}
        onClick={(event) => {
          // Radix closes the tooltip on click, which is all a touch screen sends.
          event.preventDefault();
          setOpen(true);
        }}
      >
        {children}
      </TooltipTrigger>
      <TooltipContent className="max-w-64">{explanation}</TooltipContent>
    </Tooltip>
  );
}
