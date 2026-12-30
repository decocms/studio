/**
 * The Monitor's Performance tab for a v7 site: how the CDN served it, from the
 * stats-lake warehouse (`/api/:org/monitor/:site/cdn/data`). Drawn with the
 * Monitor's own cards and charts; the standalone Monitor app keeps its fuller
 * screen with filters and bandwidth ratios. A site deco doesn't host has no
 * CDN here, so it gets only the Web Vitals its Deco Analytics tag measures.
 * PageSpeed scores follow the headline numbers, or open the tab when a site has none.
 */

import { type ReactNode, useState } from "react";
import { useQueries, useQuery } from "@tanstack/react-query";
import { Globe01 } from "@untitledui/icons";
import {
  Area,
  AreaChart,
  CartesianGrid,
  ComposedChart,
  Line,
  XAxis,
  YAxis,
} from "recharts";
import {
  ChartContainer,
  ChartTooltip,
  ChartTooltipContent,
} from "@decocms/ui/components/chart.tsx";
import { Checkbox } from "@decocms/ui/components/checkbox.tsx";
import { EmptyState } from "@decocms/ui/components/empty-state.tsx";
import { Skeleton } from "@decocms/ui/components/skeleton.tsx";
import { FeedbackIllustration } from "@/components/feedback-illustration";
import { Page } from "@/components/page";
import { storedExternalRegistration } from "@decocms/shared/deco-analytics";
import {
  isValidSiteSlug,
  resolveAgentSiteSlug,
  resolveAnalyticsSiteSlug,
} from "@decocms/shared/site-slug";
import {
  blocksV8Project,
  useBlocksV8Project,
} from "@/hooks/use-blocks-v8-project";
import { useT, type TFunction } from "@/i18n/use-t.ts";
import {
  type BreakdownRow,
  type CdnSummary,
  cacheColor,
  formatBytes,
  formatCountry,
  formatNumber,
  statusColor,
  statusName,
  type TimelinePoint,
} from "@/layouts/main-panel-tabs/cdn-tab";
import {
  fetchJson,
  isNotConfigured,
} from "@/layouts/main-panel-tabs/analytics-tab";
import { relativeChange } from "@/layouts/main-panel-tabs/monitor-v8";
import {
  SiteTelemetryMonitor,
  useSiteSendsTelemetry,
} from "@/layouts/main-panel-tabs/monitor-v8-tab";
import { AXIS_TICK, MetricCard } from "@/layouts/task-board/analytics-sections";
import { KEYS } from "@/lib/query-keys";
import {
  useProjectContext,
  useVirtualMCP,
  useVirtualMCPsNonBlockingRead,
} from "@/sdk";
import { weightedMean } from "./aggregate";
import { RankedList } from "./analytics/panels";
import { type SectionRange, sectionRangeLabel } from "./audience-view";
import { SegmentChips } from "./analytics/segment-bar";
import { useAnalyticsStatus } from "./deco-analytics";
import { DecoStack } from "./deco-stack";
import { TopbarSelect } from "./topbar-select";
import type { SiteProject } from "./org-insights";
import { PageSpeed } from "./pagespeed";
import { Spread, Trend } from "./parts";
import {
  ReadProblemState,
  readProblem,
  readProblemShort,
} from "./read-problem";
import {
  ContactDecoButton,
  LinkSiteButton,
  RetryButton,
} from "./notice-actions";
import { SiteTokenNotice } from "./site-token-notice";
import { SkeletonNotice } from "./skeleton-notice";
import { ViewSwitch } from "./view-switch";

const RANGES = ["today", "yesterday", "7d", "30d", "90d"] as const;
type Range = (typeof RANGES)[number];
const RANGE_DAYS: Record<Range, number> = {
  today: 1,
  yesterday: 1,
  "7d": 7,
  "30d": 30,
  "90d": 90,
};
const COLOR_REQUESTS = "var(--chart-1)";

function rangeLabel(range: Range, t: TFunction): string {
  switch (range) {
    case "today":
      return t("mainPanelTabs.cdnTab.today");
    case "yesterday":
      return t("mainPanelTabs.cdnTab.yesterday");
    case "7d":
      return t("mainPanelTabs.cdnTab.last7d");
    case "30d":
      return t("mainPanelTabs.cdnTab.last30d");
    case "90d":
      return t("mainPanelTabs.cdnTab.last90d");
    default: {
      const unhandled: never = range;
      return unhandled;
    }
  }
}

const isoDay = (ms: number) => new Date(ms).toISOString().slice(0, 10);

/**
 * The equal-length window right before a multi-day range, in the warehouse's
 * UTC days. Null for today (a partial day against a whole one misleads) and
 * yesterday (one day against the day before is mostly weekday noise).
 */
function previousWindow(range: Range): { since: string; until: string } | null {
  const days = RANGE_DAYS[range];
  if (days === 1) return null;
  const today = Date.parse(`${isoDay(Date.now())}T00:00:00Z`);
  const day = 86_400_000;
  return {
    since: isoDay(today - (2 * days - 1) * day),
    until: isoDay(today - days * day),
  };
}

function cdnQuery<T>(base: string, view: string, range: string, extra = "") {
  return {
    queryKey: KEYS.cdnData(base, `cdn:${view}${extra}`, range),
    queryFn: async () => {
      const body = (await fetchJson(
        `${base}/cdn/data?view=${view}&range=${range}${extra}`,
      )) as { available?: boolean; error?: string; data?: T };
      // An unwired warehouse is a setup problem, not a site without traffic.
      if (body.available === false) throw new Error(body.error);
      return (body.data ?? null) as T | null;
    },
    retry: false,
    staleTime: 30_000,
  };
}

function useCdnView<T>(
  base: string,
  view: string,
  range: string,
  extra = "",
  enabled = true,
) {
  return useQuery({ ...cdnQuery<T>(base, view, range, extra), enabled });
}

function RangeAction({
  value,
  onChange,
}: {
  value: Range;
  onChange: (range: Range) => void;
}) {
  const t = useT();
  return (
    <Page.Actions>
      <TopbarSelect
        label={t("monitor.audience.range")}
        period
        value={value}
        options={RANGES.map((range) => ({
          value: range,
          label: rangeLabel(range, t),
        }))}
        onChange={onChange}
      />
    </Page.Actions>
  );
}

function tick(bucket: string): string {
  return bucket.length > 10 ? bucket.slice(11, 16) : bucket.slice(5);
}

/** Requests and bytes per pageview: what a page costs to serve. */
const perPageview = (s: CdnSummary | null) =>
  s && s.pageviews > 0
    ? {
        requests: s.total_requests / s.pageviews,
        bytesPer10k: s.total_bandwidth_bytes / (s.pageviews / 10_000),
      }
    : null;

function Cards({
  summary,
  previous,
}: {
  summary: CdnSummary;
  previous: CdnSummary | null;
}) {
  const t = useT();
  const now = perPageview(summary);
  const before = perPageview(previous);
  const cards: {
    title: string;
    value: string;
    current?: number;
    prior?: number;
    better?: "up" | "down" | "none";
    caption?: ReactNode;
  }[] = [
    {
      title: t("mainPanelTabs.cdnTab.requests"),
      value: formatNumber(summary.total_requests),
      current: summary.total_requests,
      prior: previous?.total_requests,
      better: "none",
    },
    {
      title: t("mainPanelTabs.cdnTab.pageviews"),
      value: formatNumber(summary.pageviews),
      current: summary.pageviews,
      prior: previous?.pageviews,
      better: "up",
    },
    {
      title: t("mainPanelTabs.cdnTab.bandwidth"),
      value: formatBytes(summary.total_bandwidth_bytes),
      current: summary.total_bandwidth_bytes,
      prior: previous?.total_bandwidth_bytes,
      better: "none",
    },
    {
      title: t("mainPanelTabs.cdnTab.cacheHit"),
      value: formatRatio(summary.cache_hit_ratio),
      current: summary.cache_hit_ratio,
      prior: previous?.cache_hit_ratio,
      better: "up",
    },
    {
      title: t("mainPanelTabs.cdnTab.requestsPerPageview"),
      value: now ? ONE_DECIMAL.format(now.requests) : "—",
      current: now?.requests,
      prior: before?.requests,
      better: "down",
    },
    {
      title: t("mainPanelTabs.cdnTab.bandwidthPer10k"),
      value: now ? formatBytes(now.bytesPer10k) : "—",
      current: now?.bytesPer10k,
      prior: before?.bytesPer10k,
      better: "down",
    },
    {
      title: t("mainPanelTabs.cdnTab.avgLatency"),
      value: formatMs(summary.avg_latency_ms),
      current: summary.avg_latency_ms || undefined,
      prior: previous?.avg_latency_ms || undefined,
      better: "down",
    },
    {
      title: t("mainPanelTabs.cdnTab.errors5xx"),
      value: formatNumber(summary.status_5xx_count),
      caption: (
        <span className="text-meta">
          {t("monitor.performance.errorShare", {
            share: shareOf(summary.status_5xx_count, summary.total_requests),
          })}
        </span>
      ),
    },
  ];
  return (
    <div className="grid grid-cols-2 gap-4 lg:grid-cols-4">
      {cards.map((card) => (
        <MetricCard
          key={card.title}
          title={card.title}
          value={card.value}
          caption={
            card.caption ?? (
              <Trend
                change={
                  card.current !== undefined && card.prior !== undefined
                    ? relativeChange(card.current, card.prior)
                    : null
                }
                better={card.better ?? "none"}
                reference=""
              />
            )
          }
        />
      ))}
    </div>
  );
}

const USAGE = ["requests", "pageviews", "bandwidth_bytes"] as const;
type Usage = (typeof USAGE)[number];
type UsageView = "all" | Usage;
const USAGE_VIEWS: readonly UsageView[] = ["all", ...USAGE];

const USAGE_COLORS: Record<Usage, string> = {
  requests: COLOR_REQUESTS,
  pageviews: "var(--chart-2)",
  bandwidth_bytes: "var(--chart-4)",
};

function usageLabel(view: UsageView, t: TFunction): string {
  switch (view) {
    case "all":
      return t("monitor.performance.allUsage");
    case "requests":
      return t("mainPanelTabs.cdnTab.requests");
    case "pageviews":
      return t("mainPanelTabs.cdnTab.pageviews");
    case "bandwidth_bytes":
      return t("mainPanelTabs.cdnTab.bandwidth");
    default: {
      const unhandled: never = view;
      return unhandled;
    }
  }
}

const compact = new Intl.NumberFormat(undefined, { notation: "compact" });
const formatUsage = (metric: Usage, v: number) =>
  metric === "bandwidth_bytes" ? formatBytes(v) : compact.format(v);
const isUsage = (key: unknown): key is Usage => USAGE.some((m) => m === key);

/**
 * Requests, pageviews and bandwidth over the range: all three together, with
 * bandwidth on its own axis, or one at a time on its own scale, where
 * pageviews read as more than a flat line under millions of requests.
 */
function UsageChart({ points }: { points: TimelinePoint[] }) {
  const t = useT();
  const [view, setView] = useState<UsageView>("all");
  const shown: readonly Usage[] = view === "all" ? USAGE : [view];
  const axisOf = (m: Usage) =>
    view === "all" && m === "bandwidth_bytes" ? "bytes" : "main";
  const yAxis = (id: "main" | "bytes", side: "left" | "right") => (
    <YAxis
      yAxisId={id}
      orientation={side}
      axisLine={false}
      tickLine={false}
      tick={AXIS_TICK}
      width={56}
      tickCount={4}
      allowDecimals={false}
      tickFormatter={(v: number) =>
        formatUsage(
          id === "bytes" ? "bandwidth_bytes" : (shown[0] ?? "requests"),
          v,
        )
      }
    />
  );
  return (
    <MetricCard
      title={t("mainPanelTabs.cdnTab.usageOverTime")}
      aside={
        <ViewSwitch label={t("mainPanelTabs.cdnTab.usageOverTime")}>
          {USAGE_VIEWS.map((m) => (
            <ViewSwitch.Item
              key={m}
              pressed={m === view}
              onClick={() => setView(m)}
            >
              {m !== "all" && (
                <span
                  className="size-2 rounded-full"
                  style={{ background: USAGE_COLORS[m] }}
                />
              )}
              {usageLabel(m, t)}
            </ViewSwitch.Item>
          ))}
        </ViewSwitch>
      }
    >
      <ChartContainer
        config={Object.fromEntries(
          shown.map((m) => [
            m,
            { label: usageLabel(m, t), color: USAGE_COLORS[m] },
          ]),
        )}
        className="h-[220px] w-full"
      >
        <ComposedChart data={points} margin={{ left: 0, right: 0, top: 4 }}>
          <CartesianGrid
            strokeDasharray="4 4"
            stroke="var(--border)"
            strokeOpacity={0.5}
            vertical={false}
          />
          <XAxis
            dataKey="bucket"
            axisLine={false}
            tickLine={false}
            tick={AXIS_TICK}
            tickMargin={8}
            minTickGap={32}
            tickFormatter={tick}
          />
          {view === "all" ? (
            <>
              {yAxis("main", "left")}
              {yAxis("bytes", "right")}
            </>
          ) : (
            yAxis("main", "right")
          )}
          <ChartTooltip
            content={
              <ChartTooltipContent
                formatter={(value, name) =>
                  isUsage(name) && (
                    <span className="flex w-full items-center justify-between gap-3">
                      <span className="text-muted-foreground">
                        {usageLabel(name, t)}
                      </span>
                      <span className="tnum text-foreground">
                        {formatUsage(name, Number(value))}
                      </span>
                    </span>
                  )
                }
              />
            }
          />
          {shown.map((m) =>
            m === "requests" || view !== "all" ? (
              <Area
                key={m}
                yAxisId={axisOf(m)}
                dataKey={m}
                type="monotone"
                fill={USAGE_COLORS[m]}
                fillOpacity={0.15}
                stroke={USAGE_COLORS[m]}
                strokeWidth={1.5}
                isAnimationActive={false}
              />
            ) : (
              <Line
                key={m}
                yAxisId={axisOf(m)}
                dataKey={m}
                type="monotone"
                stroke={USAGE_COLORS[m]}
                strokeWidth={1.5}
                dot={false}
                isAnimationActive={false}
              />
            ),
          )}
        </ComposedChart>
      </ChartContainer>
    </MetricCard>
  );
}

/** One v7 site's CDN performance, inside the Monitor. */
function CdnPerformance({
  projectId,
  base,
  analyticsSite,
  offCdnNotice,
  pageSpeed,
  after,
}: {
  /** The project whose site this is, when there is one. */
  projectId?: string;
  base: string;
  /** Shown in place of the off-CDN screen when the cause is known to be another. */
  offCdnNotice?: ReactNode;
  /** The site in Deco Analytics, whose Web Vitals still show off deco's CDN. */
  analyticsSite?: string;
  /** Drawn under the headline numbers, or first when there are none. */
  pageSpeed?: ReactNode;
  /** Drawn under the CDN, read over the same period. */
  after?: (range: Range) => ReactNode;
}) {
  const t = useT();
  const [range, setRange] = useState<Range>("7d");
  const prev = previousWindow(range);
  const summary = useCdnView<CdnSummary>(base, "summary", range);
  const previous = useCdnView<CdnSummary>(
    base,
    "summary",
    "custom",
    prev ? `&since=${prev.since}&until=${prev.until}` : "",
    prev !== null,
  );
  const timeline = useCdnView<TimelinePoint[]>(base, "timeline", range);
  const [measure, setMeasure] = useState<"requests" | "bandwidth">("requests");
  const [ignoreQuery, setIgnoreQuery] = useState(true);
  const paths = useCdnView<BreakdownRow[]>(
    base,
    "top-paths",
    range,
    ignoreQuery ? "&groupByPath=1" : "",
  );
  const statuses = useCdnView<BreakdownRow[]>(base, "status-codes", range);
  const cache = useCdnView<BreakdownRow[]>(base, "cache-status", range);
  const countries = useCdnView<BreakdownRow[]>(base, "top-countries", range);
  const action = <RangeAction value={range} onChange={setRange} />;

  if (summary.error) {
    return (
      <>
        {action}
        <ReadProblemState
          error={summary.error}
          icon={<Globe01 className="size-5" />}
          shape="performance"
          failedTitle={t("mainPanelTabs.cdnTab.errorTitle")}
          projectId={projectId}
          onRetry={() => void summary.refetch()}
        />
        {pageSpeed}
      </>
    );
  }
  // Off deco's CDN there is nothing to count, and connecting one is deco's cost, so only the vitals show.
  const offCdn =
    summary.data === null ||
    (summary.data !== undefined &&
      summary.data.total_requests === 0 &&
      !timeline.data?.some((p) => p.requests > 0));
  if (offCdn) {
    if (offCdnNotice) {
      return (
        <>
          {pageSpeed}
          {offCdnNotice}
        </>
      );
    }
    return (
      <>
        {action}
        {pageSpeed}
        <OffCdn analyticsSite={analyticsSite}>{after?.(range)}</OffCdn>
      </>
    );
  }

  const panel = (
    query: { isLoading: boolean; data: BreakdownRow[] | null | undefined },
    title: string,
    options: {
      label?: (key: string) => string;
      dot?: (key: string) => string;
      aside?: ReactNode;
    } = {},
  ) =>
    query.isLoading ? (
      <Skeleton className="h-64" />
    ) : (
      <RankedList
        title={title}
        aside={options.aside}
        rows={(query.data ?? [])
          .map((r) => ({
            k: r.key,
            n:
              measure === "requests"
                ? r.total_requests
                : r.total_bandwidth_bytes,
          }))
          .sort((x, y) => y.n - x.n)}
        label={options.label}
        dot={options.dot}
        format={measure === "requests" ? formatNumber : formatBytes}
        limit={10}
        expandable
      />
    );

  return (
    <>
      {action}
      {summary.isLoading || !summary.data ? (
        <div className="grid grid-cols-2 gap-4 lg:grid-cols-4">
          {[0, 1, 2, 3].map((i) => (
            <Skeleton key={i} className="h-28" />
          ))}
        </div>
      ) : (
        <div className="flex flex-col gap-2">
          <Cards
            summary={summary.data}
            previous={prev ? (previous.data ?? null) : null}
          />
        </div>
      )}
      {pageSpeed}
      {timeline.isLoading ? (
        <Skeleton className="h-64" />
      ) : (
        (timeline.data?.length ?? 0) > 1 && (
          <UsageChart points={timeline.data ?? []} />
        )
      )}
      <div className="flex items-center gap-2">
        <span className="text-meta">{t("mainPanelTabs.cdnTab.measureBy")}</span>
        <ViewSwitch label={t("mainPanelTabs.cdnTab.measureBy")}>
          <ViewSwitch.Item
            pressed={measure === "requests"}
            onClick={() => setMeasure("requests")}
          >
            {t("mainPanelTabs.cdnTab.requests")}
          </ViewSwitch.Item>
          <ViewSwitch.Item
            pressed={measure === "bandwidth"}
            onClick={() => setMeasure("bandwidth")}
          >
            {t("mainPanelTabs.cdnTab.bandwidth")}
          </ViewSwitch.Item>
        </ViewSwitch>
      </div>
      <div className="grid gap-4 md:grid-cols-2">
        {panel(cache, t("mainPanelTabs.cdnTab.cacheStatus"), {
          dot: cacheColor,
        })}
        {panel(statuses, t("mainPanelTabs.cdnTab.statusCodes"), {
          label: statusName,
          dot: statusColor,
        })}
        {panel(paths, t("mainPanelTabs.cdnTab.topPaths"), {
          aside: (
            <label className="text-meta flex cursor-pointer items-center gap-1.5">
              <Checkbox
                checked={ignoreQuery}
                onCheckedChange={(v) => setIgnoreQuery(v === true)}
              />
              {t("mainPanelTabs.cdnTab.ignoreQueryString")}
            </label>
          ),
        })}
        {panel(countries, t("mainPanelTabs.cdnTab.topCountries"), {
          label: formatCountry,
        })}
      </div>
      {after?.(range)}
    </>
  );
}

/**
 * Deco Analytics reads rolling windows, not days: the CDN's day or days read
 * as the window that holds them.
 */
const DECO_RANGE: Record<Range, SectionRange> = {
  today: "24h",
  yesterday: "24h",
  "7d": "7d",
  "30d": "30d",
  "90d": "30d",
};

/**
 * A site's performance inside the Monitor: the CDN for a v7 site, the site's
 * own telemetry for a Blocks v8 one (its own screen, as the Monitor app shows it).
 * A v8 project whose site sends no telemetry but reads Deco Analytics (one not
 * served by a Blocks v8 runtime) keeps the CDN view with its Deco Analytics
 * panels. A site deco doesn't host (registered with Deco Analytics by domain)
 * gets only its Web Vitals.
 */
function SitePerformance({
  projectId,
  project,
}: {
  projectId: string;
  project: SiteProject | undefined;
}) {
  const t = useT();
  const { org } = useProjectContext();
  const entity = useVirtualMCP(projectId);
  const v8 = useBlocksV8Project(projectId);
  if (storedExternalRegistration(entity?.metadata)) {
    return <ExternalSitePerformance site={resolveAnalyticsSiteSlug(entity)} />;
  }
  if (v8) {
    // A v8 site reports under the site its token was issued for.
    const v8Site = resolveAgentSiteSlug(entity);
    if (!v8Site) {
      return (
        <Frame>
          <SkeletonNotice
            shape="performance"
            illustration={<FeedbackIllustration kind="noSite" />}
            title={t("mainPanelTabs.cdnTab.noSiteTitle")}
            description={t("mainPanelTabs.monitorV8.noSiteBody")}
            action={<LinkSiteButton projectId={projectId} />}
          />
        </Frame>
      );
    }
    const base = `/api/${org.slug}/monitor/${encodeURIComponent(v8Site)}`;
    const telemetry = (
      <SiteTelemetryMonitor
        key={v8Site}
        base={base}
        site={v8Site}
        embedded
        afterTiles={<PageSpeed site={v8Site} />}
      />
    );
    if (!project) return telemetry;
    return (
      <TelemetryOrCdn
        key={v8Site}
        base={base}
        telemetry={telemetry}
        cdn={
          <CdnSitePerformance
            projectId={projectId}
            project={project}
            noTelemetry
          />
        }
      />
    );
  }
  return <CdnSitePerformance projectId={projectId} project={project} />;
}

/** Deco Analytics windows, so the period names the data it reads. */
const VITALS_RANGES = [
  "24h",
  "7d",
  "30d",
] as const satisfies readonly SectionRange[];

function ExternalSitePerformance({ site }: { site: string | null }) {
  const valid = site !== null && isValidSiteSlug(site);
  return valid ? (
    <ExternalVitals site={site} />
  ) : (
    <Frame>
      <ExternalEmpty />
    </Frame>
  );
}

function ExternalEmpty() {
  return <OffCdnNotice />;
}

/** Nothing reaches deco's CDN, so nothing is counted; say so over the screen's shape. */
function OffCdnNotice() {
  const t = useT();
  return (
    <SkeletonNotice
      shape="performance"
      illustration={<FeedbackIllustration kind="offCdn" />}
      title={t("monitor.performance.offCdnNotice.title")}
      description={t("monitor.performance.offCdnNotice.description")}
      action={<ContactDecoButton />}
    />
  );
}

/**
 * Off deco's CDN the only numbers left are the Web Vitals from Deco Analytics.
 * A site registered there keeps them under a one-line note; any other would
 * get a blank screen, so it gets the notice instead.
 */
function OffCdn({
  analyticsSite,
  children,
}: {
  analyticsSite?: string;
  children: ReactNode;
}) {
  const t = useT();
  const { org } = useProjectContext();
  const status = useAnalyticsStatus(
    org.slug,
    { analyticsSite: analyticsSite ?? "" },
    analyticsSite !== undefined,
  );
  if (analyticsSite !== undefined && status.isLoading) {
    return <Skeleton className="h-64" />;
  }
  if (status.data?.registered !== true) return <OffCdnNotice />;
  return (
    <>
      <p className="text-meta">{t("monitor.performance.offCdn")}</p>
      {children}
    </>
  );
}

function ExternalVitals({ site }: { site: string }) {
  const t = useT();
  const { org } = useProjectContext();
  const [range, setRange] = useState<SectionRange>("7d");
  const project = { analyticsSite: site };
  const status = useAnalyticsStatus(org.slug, project);

  let body: ReactNode;
  if (status.isLoading) {
    body = <Skeleton className="h-64" />;
  } else if (status.error) {
    body = isNotConfigured(status.error) ? (
      <EmptyState
        icon={<Globe01 className="size-5" />}
        title={t("mainPanelTabs.analyticsTab.backendNotConfiguredTitle")}
        description={t(
          "mainPanelTabs.analyticsTab.backendNotConfiguredDescription",
        )}
      />
    ) : (
      <EmptyState
        icon={<Globe01 className="size-5" />}
        title={t("mainPanelTabs.analyticsTab.statusError")}
      >
        <RetryButton onRetry={() => void status.refetch()} />
      </EmptyState>
    );
  } else if (!status.data?.registered) {
    body = <ExternalEmpty />;
  } else {
    body = (
      <>
        <SegmentChips />
        <DecoStack project={project} section="vitals" range={range} />
      </>
    );
  }

  return (
    <Frame>
      <Page.Actions>
        <TopbarSelect
          label={t("monitor.audience.range")}
          period
          value={range}
          options={VITALS_RANGES.map((r) => ({
            value: r,
            label: sectionRangeLabel(r, t),
          }))}
          onChange={setRange}
        />
      </Page.Actions>
      <PageSpeed site={site} />
      <p className="text-meta">{t("monitor.performance.offCdn")}</p>
      {body}
    </Frame>
  );
}

/** The v8 screen once the site has sent telemetry; the CDN view if it never did. */
function TelemetryOrCdn({
  base,
  telemetry,
  cdn,
}: {
  base: string;
  telemetry: ReactNode;
  cdn: ReactNode;
}) {
  const sends = useSiteSendsTelemetry(base);
  if (sends === undefined) {
    return (
      <Frame>
        <Skeleton className="h-24 w-full rounded-xl" />
        <Skeleton className="h-72 w-full rounded-xl" />
      </Frame>
    );
  }
  return <>{sends ? telemetry : cdn}</>;
}

function CdnSitePerformance({
  projectId,
  project,
  noTelemetry = false,
}: {
  projectId: string;
  project: SiteProject | undefined;
  /** A v8 site that sent nothing: off the CDN too, it is missing its token. */
  noTelemetry?: boolean;
}) {
  const t = useT();
  const { org } = useProjectContext();
  const entity = useVirtualMCP(projectId);
  const site = resolveAnalyticsSiteSlug(entity);
  if (!site) {
    return (
      <Frame>
        <SkeletonNotice
          shape="performance"
          illustration={<FeedbackIllustration kind="noSite" />}
          title={t("mainPanelTabs.cdnTab.noSiteTitle")}
          description={t("mainPanelTabs.cdnTab.noSiteBody")}
          action={<LinkSiteButton projectId={projectId} />}
        />
      </Frame>
    );
  }
  return (
    <Frame>
      <CdnPerformance
        key={site}
        pageSpeed={<PageSpeed site={site} />}
        projectId={projectId}
        base={`/api/${org.slug}/monitor/${encodeURIComponent(site)}`}
        analyticsSite={project?.analyticsSite}
        offCdnNotice={
          noTelemetry ? (
            <SiteTokenNotice shape="performance" projectId={projectId} />
          ) : undefined
        }
        after={(range) =>
          project && (
            <>
              <SegmentChips />
              <DecoStack
                project={project}
                section="vitals"
                range={DECO_RANGE[range]}
              />
            </>
          )
        }
      />
    </Frame>
  );
}

function Frame({ children }: { children: ReactNode }) {
  return (
    <div className="flex h-full min-h-0 flex-col overflow-auto">
      <div className="mx-auto flex w-full max-w-[1200px] flex-col gap-4 px-4 pt-6 pb-10 md:px-10">
        {children}
      </div>
    </div>
  );
}

const SITE_COLORS = [
  "var(--chart-1)",
  "var(--chart-2)",
  "var(--chart-3)",
  "var(--chart-4)",
  "var(--chart-5)",
];

// The warehouse averages only requests that reported an upstream latency, so 0
// means none did (a site whose serving path doesn't report it), not 0 ms.
const formatMs = (ms: number | null) =>
  ms && ms > 0 ? `${Math.round(ms)} ms` : "—";
const ONE_DECIMAL = new Intl.NumberFormat(undefined, {
  minimumFractionDigits: 1,
  maximumFractionDigits: 1,
});
const formatRatio = (pct: number) => `${ONE_DECIMAL.format(pct)}%`;

/** Requests over time, one stacked band per site. */
function StackedRequests({
  sites,
}: {
  sites: { project: SiteProject; points: TimelinePoint[] }[];
}) {
  const t = useT();
  const buckets = new Map<string, Record<string, number | string>>();
  for (const { project, points } of sites) {
    for (const p of points) {
      const row = buckets.get(p.bucket) ?? { bucket: p.bucket };
      row[project.id] = (Number(row[project.id]) || 0) + p.requests;
      buckets.set(p.bucket, row);
    }
  }
  const data = [...buckets.values()].sort((a, b) =>
    String(a.bucket).localeCompare(String(b.bucket)),
  );
  const color = (i: number) => SITE_COLORS[i % SITE_COLORS.length];
  return (
    <MetricCard title={t("monitor.performance.overTime")}>
      <div className="flex flex-col gap-3">
        <ul className="flex flex-wrap gap-x-5 gap-y-1">
          {sites.map(({ project }, i) => (
            <li key={project.id} className="flex items-center gap-2 text-sm">
              <span
                className="size-2 rounded-full"
                style={{ backgroundColor: color(i) }}
              />
              {project.title}
            </li>
          ))}
        </ul>
        <ChartContainer
          config={Object.fromEntries(
            sites.map(({ project }, i) => [
              project.id,
              { label: project.title, color: color(i) },
            ]),
          )}
          className="h-[170px] w-full"
        >
          <AreaChart data={data} margin={{ left: 0, right: 0, top: 4 }}>
            <CartesianGrid
              strokeDasharray="4 4"
              stroke="var(--border)"
              strokeOpacity={0.5}
              vertical={false}
            />
            <XAxis
              dataKey="bucket"
              axisLine={false}
              tickLine={false}
              tick={AXIS_TICK}
              tickMargin={8}
              minTickGap={32}
              tickFormatter={tick}
            />
            <YAxis
              orientation="right"
              axisLine={false}
              tickLine={false}
              tick={AXIS_TICK}
              width={44}
              tickCount={4}
              allowDecimals={false}
              tickFormatter={(v: number) =>
                new Intl.NumberFormat(undefined, {
                  notation: "compact",
                }).format(v)
              }
            />
            <ChartTooltip content={<ChartTooltipContent />} />
            {sites.map(({ project }, i) => (
              <Area
                key={project.id}
                dataKey={project.id}
                stackId="sites"
                type="monotone"
                fill={color(i)}
                fillOpacity={0.2}
                stroke={color(i)}
                strokeWidth={1.5}
                isAnimationActive={false}
              />
            ))}
          </AreaChart>
        </ChartContainer>
      </div>
    </MetricCard>
  );
}

/**
 * Every project's CDN at once. Requests and 5xx errors add up; the cache hit
 * rate and latency are averages, weighted by each site's requests, with the
 * sites' own values under them. A row opens that project.
 */
function OrgPerformance({
  projects,
  onProject,
}: {
  projects: readonly SiteProject[];
  onProject: (projectId: string) => void;
}) {
  const t = useT();
  const { org } = useProjectContext();
  const [range, setRange] = useState<Range>("7d");
  const prev = previousWindow(range);
  const { items: entities, settled: known } = useVirtualMCPsNonBlockingRead();
  // A Blocks v8 site's traffic is its own telemetry, read in the project, not the CDN's.
  const v8 = projects.map((p) =>
    blocksV8Project(entities.find((e) => e.id === p.id)),
  );
  // Until the projects load, none reads as v8: reading the CDN then would show
  // numbers that vanish once they do.
  const onCdn = known ? projects.filter((_, i) => !v8[i]) : [];
  const base = (p: SiteProject) =>
    `/api/${org.slug}/monitor/${encodeURIComponent(p.analyticsSite)}`;
  const summaries = useQueries({
    queries: onCdn.map((p) => cdnQuery<CdnSummary>(base(p), "summary", range)),
  });
  const previous = useQueries({
    queries: onCdn.map((p) => ({
      ...cdnQuery<CdnSummary>(
        base(p),
        "summary",
        "custom",
        prev ? `&since=${prev.since}&until=${prev.until}` : "",
      ),
      enabled: prev !== null,
    })),
  });
  const timelines = useQueries({
    queries: onCdn.map((p) =>
      cdnQuery<TimelinePoint[]>(base(p), "timeline", range),
    ),
  });
  const action = <RangeAction value={range} onChange={setRange} />;
  const loading = !known || summaries.some((q) => q.isLoading);

  const all = projects
    .map((project, i) => {
      const at = onCdn.indexOf(project);
      return {
        project,
        v8: v8[i],
        loading: !!summaries[at]?.isLoading,
        error: summaries[at]?.error ?? null,
        summary: summaries[at]?.data ?? null,
        previous: previous[at]?.data ?? null,
      };
    })
    .sort(
      (a, b) =>
        (b.summary?.total_requests ?? -1) - (a.summary?.total_requests ?? -1),
    );
  // A project whose CDN read failed stays listed with the reason, and the
  // totals leave it out; the whole screen is the error only when every read failed.
  const unread = all.filter((r) => r.error);
  const serving = all.filter(
    (r) => !r.error && (r.summary?.total_requests ?? 0) > 0,
  );
  const unreadNote = unread.length > 0 && (
    <p className="text-meta">
      {t("monitor.performance.org.unread", {
        count: unread.length,
        projects: unread.map((r) => r.project.title).join(", "),
      })}
    </p>
  );

  // No CDN traffic is expected from them, so "no traffic" would read as missing data.
  const allV8 = all.length > 0 && all.every((r) => r.v8);
  if (!loading && serving.length === 0) {
    const failed = unread.length === all.length ? unread[0]?.error : null;
    return (
      <>
        {action}
        {failed ? (
          <ReadProblemState
            error={failed}
            icon={<Globe01 className="size-5" />}
            shape="performance"
            failedTitle={t("mainPanelTabs.cdnTab.errorTitle")}
          />
        ) : (
          <>
            {unreadNote}
            <EmptyState
              icon={<Globe01 className="size-5" />}
              title={
                allV8
                  ? t("monitor.performance.org.v8Title")
                  : t("monitor.performance.org.emptyTitle")
              }
              description={
                allV8
                  ? t("monitor.performance.org.v8Desc")
                  : t("monitor.performance.org.emptyDesc")
              }
            />
          </>
        )}
      </>
    );
  }

  const sum = (pick: (s: CdnSummary) => number, from: "summary" | "previous") =>
    serving.reduce((n, r) => n + (r[from] ? pick(r[from]) : 0), 0);
  const comparable = prev !== null && serving.every((r) => r.previous);
  const requests = sum((s) => s.total_requests, "summary");
  const errors = sum((s) => s.status_5xx_count, "summary");
  const weighted = (pick: (s: CdnSummary) => number) =>
    serving.map((r) => ({
      title: r.project.title,
      value: r.summary ? pick(r.summary) : 0,
      weight: r.summary?.total_requests ?? 0,
    }));
  const cache = weighted((s) => s.cache_hit_ratio);
  const latency = weighted((s) => s.avg_latency_ms).filter((v) => v.value > 0);
  const sites = onCdn.flatMap((project, i) => {
    const points = timelines[i]?.data;
    return points && points.some((p) => p.requests > 0)
      ? [{ project, points }]
      : [];
  });

  // Nothing read yet: the project list would turn into the empty state once
  // the reads come back without traffic, so it waits with the numbers.
  if (loading && serving.length === 0) {
    return (
      <>
        {action}
        <div className="grid grid-cols-2 gap-4 lg:grid-cols-4">
          {[0, 1, 2, 3].map((i) => (
            <Skeleton key={i} className="h-28" />
          ))}
        </div>
        <Skeleton className="h-64" />
      </>
    );
  }

  return (
    <>
      {action}
      <div className="flex flex-col gap-2">
        <div className="grid grid-cols-2 gap-4 lg:grid-cols-4">
          <MetricCard
            title={t("mainPanelTabs.cdnTab.requests")}
            value={formatNumber(requests)}
            caption={
              comparable && (
                <Trend
                  change={relativeChange(
                    requests,
                    sum((s) => s.total_requests, "previous"),
                  )}
                  better="none"
                  reference=""
                />
              )
            }
          />
          <MetricCard
            title={t("mainPanelTabs.cdnTab.cacheHit")}
            value={formatRatio(weightedMean(cache) ?? 0)}
            caption={
              <Spread
                values={cache}
                format={formatRatio}
                lowerIsBetter={false}
              />
            }
          />
          <MetricCard
            title={t("mainPanelTabs.cdnTab.avgLatency")}
            value={formatMs(weightedMean(latency))}
            caption={
              <Spread values={latency} format={formatMs} lowerIsBetter />
            }
          />
          <MetricCard
            title={t("mainPanelTabs.cdnTab.errors5xx")}
            value={formatNumber(errors)}
            caption={
              <span className="text-meta">
                {t("monitor.performance.errorShare", {
                  share: shareOf(errors, requests),
                })}
              </span>
            }
          />
        </div>
      </div>
      {unreadNote}
      {sites.length > 0 && <StackedRequests sites={sites} />}
      <section className="surface shrink-0 overflow-hidden">
        <table className="w-full text-sm">
          <thead className="text-meta border-b border-border text-left">
            <tr>
              <th className="px-4 py-2 font-normal">
                {t("monitor.projectFilter.label")}
              </th>
              <th className="px-4 py-2 text-right font-normal">
                {t("mainPanelTabs.cdnTab.requests")}
              </th>
              <th className="px-4 py-2 text-right font-normal">
                {t("mainPanelTabs.cdnTab.cacheHit")}
              </th>
              <th className="px-4 py-2 text-right font-normal">
                {t("mainPanelTabs.cdnTab.avgLatency")}
              </th>
              <th className="px-4 py-2 text-right font-normal">
                {t("mainPanelTabs.cdnTab.errors5xx")}
              </th>
            </tr>
          </thead>
          <tbody>
            {all.map((row) => {
              const s = row.summary;
              const live = s && s.total_requests > 0;
              return (
                <tr
                  key={row.project.id}
                  tabIndex={0}
                  onClick={() => onProject(row.project.id)}
                  onKeyDown={(e) => {
                    if (e.key === "Enter" || e.key === " ") {
                      e.preventDefault();
                      onProject(row.project.id);
                    }
                  }}
                  className="cursor-pointer border-b border-border last:border-0 hover:bg-muted/50"
                >
                  <td className="px-4 py-2.5 text-foreground">
                    {row.project.title}
                  </td>
                  {row.loading ? (
                    <td colSpan={4} className="px-4 py-2.5">
                      <Skeleton className="ml-auto h-5 w-48" />
                    </td>
                  ) : row.error ? (
                    <td
                      colSpan={4}
                      className="text-meta px-4 py-2.5 text-right"
                      title={row.error.message}
                    >
                      {readProblemShort(readProblem(row.error), t)}
                    </td>
                  ) : live ? (
                    <>
                      <td className="tnum px-4 py-2.5 text-right">
                        <span className="inline-flex items-center gap-2">
                          {formatNumber(s.total_requests)}
                          {row.previous && (
                            <Trend
                              change={relativeChange(
                                s.total_requests,
                                row.previous.total_requests,
                              )}
                              better="none"
                              reference=""
                            />
                          )}
                        </span>
                      </td>
                      <td className="tnum px-4 py-2.5 text-right">
                        {formatRatio(s.cache_hit_ratio)}
                      </td>
                      <td className="tnum px-4 py-2.5 text-right">
                        {formatMs(s.avg_latency_ms)}
                      </td>
                      <td className="tnum px-4 py-2.5 text-right">
                        {shareOf(s.status_5xx_count, s.total_requests)}
                      </td>
                    </>
                  ) : (
                    <td
                      colSpan={4}
                      className="text-meta px-4 py-2.5 text-right"
                    >
                      {row.v8
                        ? t("monitor.performance.org.blocks8")
                        : t("monitor.performance.org.noCdn")}
                    </td>
                  )}
                </tr>
              );
            })}
          </tbody>
        </table>
      </section>
    </>
  );
}

function shareOf(part: number, whole: number): string {
  if (whole <= 0) return "—";
  const pct = (part / whole) * 100;
  return pct > 0 && pct < 0.1
    ? `<${ONE_DECIMAL.format(0.1)}%`
    : `${ONE_DECIMAL.format(pct)}%`;
}

/**
 * The Performance tab: one project in full (CDN on v7, telemetry on v8, Web
 * Vitals for a site deco doesn't host), or every project at once.
 */
export function PerformanceScreen({
  projects,
  scopeId,
  onProject,
}: {
  projects: readonly SiteProject[];
  scopeId: string | null;
  onProject: (projectId: string) => void;
}) {
  if (scopeId) {
    return (
      <SitePerformance
        key={scopeId}
        projectId={scopeId}
        project={projects.find((p) => p.id === scopeId)}
      />
    );
  }
  return (
    <Frame>
      <OrgPerformance projects={projects} onProject={onProject} />
    </Frame>
  );
}
