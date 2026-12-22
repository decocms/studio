/**
 * The Monitor's Alerts tab. It first answers "is everything all right right
 * now?", then puts what is open up front, with its numbers, whether it is
 * still happening and what to do, and keeps the history by day underneath.
 * Email and thresholds live in the settings panel.
 */

import { type ReactNode, useState } from "react";
import { Link, type LinkProps } from "@tanstack/react-router";
import {
  AlertCircle,
  AlertTriangle,
  ArrowRight,
  CheckCircle,
  ChevronDown,
  ChevronRight,
  Settings01,
  Stars02,
} from "@untitledui/icons";
import { toast } from "sonner";
import { Avatar } from "@decocms/ui/components/avatar.tsx";
import { Badge } from "@decocms/ui/components/badge.tsx";
import { Button } from "@decocms/ui/components/button.tsx";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuLabel,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from "@decocms/ui/components/dropdown-menu.tsx";
import { Skeleton } from "@decocms/ui/components/skeleton.tsx";
import { cn } from "@decocms/ui/lib/utils.ts";
import {
  type AlertSeverity,
  SITE_TRAFFIC_ALERT_SOURCE,
  WORKER_MEMORY_ALERT_SOURCE,
  alertSeverity,
} from "@decocms/shared/alerts";
import { taskKey } from "@decocms/shared/task-key";
import { FeedbackIllustration } from "@/components/feedback-illustration";
import {
  type Alert,
  useAckedAlerts,
  useAlertRules,
  useAlerts,
  useRecentAlerts,
} from "@/hooks/use-alerts";
import { useAskInChat } from "@/hooks/use-ask-in-chat";
import type { OrgMemberRow } from "@/components/sections-editor/conflict-author";
import { useMembersQuery } from "@/hooks/use-members";
import { usePreferences } from "@/hooks/use-preferences.ts";
import { type TFunction, type TranslationKey, useT } from "@/i18n/use-t.ts";
import { formatRelativeTime } from "@/lib/format-time";
import { type AlertFacts, belowPct, readAlert } from "./alert-text";
import { AlertsSettings } from "./alerts-settings";
import { type HistoryFilter, matchesFilter, NO_FILTER } from "./history-filter";
import { HistoryFilters } from "./history-filters";
import { type MonitorBoard, type MonitoredStore, storeTimezone } from "./board";
import { localDay } from "./parts";
import { ConnectButton } from "./locked";
import { readProblem, ReadProblemState } from "./read-problem";
import { SkeletonNotice } from "./skeleton-notice";

/** Where "Ver" lands: the store or the site's day, at the alert's hour. */
export interface AlertTarget {
  store?: string;
  date?: string;
  at?: string;
}

const HOUR_MS = 3_600_000;
const DAY_MS = 24 * HOUR_MS;
/** How long an ack waits for "Desfazer" before it is sent. */
/** History pages in a row with nothing the filters show before the next
 * page waits for a click. */
const AUTO_EMPTY_PAGES = 3;

/** Open alerts shown before "Mostrar mais". */
const OPEN_SHOWN = 3;

/** The element's nearest scrolling ancestor; null = the page itself. */
function scrollParent(el: HTMLElement): HTMLElement | null {
  for (let p = el.parentElement; p; p = p.parentElement) {
    if (/(auto|scroll)/.test(getComputedStyle(p).overflowY)) return p;
  }
  return null;
}

/**
 * A ref that calls `load` whenever the element comes within a screen of
 * view. Observed against its scrolling panel: ancestors clip it before the
 * viewport's margin would ever count.
 */
function loadNear(load: () => void) {
  return (el: HTMLElement | null) => {
    if (!el) return;
    const io = new IntersectionObserver(
      ([entry]) => {
        if (entry?.isIntersecting) load();
      },
      { root: scrollParent(el), rootMargin: "600px 0px" },
    );
    io.observe(el);
    return () => io.disconnect();
  };
}

const UNDO_MS = 6_000;
/** A deploy this long before an alert opened is worth naming beside it. */
const DEPLOY_WINDOW_MS = 3 * HOUR_MS;

// ---------------------------------------------------------------- reading

interface Reading {
  alert: Alert;
  facts: AlertFacts | null;
  severity: AlertSeverity;
  /** The store or site's name: the board's for a store, else the alert's. */
  place: string;
  /** The rule in words, with how far below when it is a drop. */
  what: string;
}

const UNIT_KEY: Partial<Record<string, TranslationKey>> = {
  orders_drop: "monitor.alerts.rules.unitOrders",
  denied_spike: "monitor.alerts.rules.unitDenials",
  cancel_spike: "monitor.alerts.rules.unitCancellations",
  checkout_failures: "monitor.alerts.rules.unitCheckoutFailures",
  card_failures: "monitor.alerts.rules.unitCardCustomers",
  visitors_drop: "monitor.alerts.rules.unitVisitors",
  pageviews_drop: "monitor.alerts.rules.unitPageviews",
  memory_overflow: "monitor.alerts.rules.unitOverflows",
  memory_overflow_critical: "monitor.alerts.rules.unitOverflows",
};

function ruleWhat(rule: string, facts: AlertFacts | null, t: TFunction) {
  const pct = facts ? String(belowPct(facts)) : "";
  switch (rule) {
    case "orders_drop":
      return facts
        ? t("monitor.alerts.what.ordersDrop", { pct })
        : t("monitor.alerts.kind.orders_drop");
    case "visitors_drop":
      return facts
        ? t("monitor.alerts.what.visitorsDrop", { pct })
        : t("monitor.alerts.kind.visitors_drop");
    case "pageviews_drop":
      return facts
        ? t("monitor.alerts.what.pageviewsDrop", { pct })
        : t("monitor.alerts.kind.pageviews_drop");
    case "denied_spike":
      return t("monitor.alerts.what.deniedSpike");
    case "cancel_spike":
      return t("monitor.alerts.what.cancelSpike");
    case "checkout_failures":
      return t("monitor.alerts.what.checkoutFailures");
    case "card_failures":
      return t("monitor.alerts.what.cardFailures");
    case "memory_overflow":
    case "memory_overflow_critical":
      return t("monitor.alerts.what.memoryOverflow");
    default:
      return rule;
  }
}

/** The rule's short name, for filters and grouped rows. */
function kindLabel(rule: string, t: TFunction) {
  switch (rule) {
    case "orders_drop":
    case "visitors_drop":
    case "pageviews_drop":
    case "denied_spike":
    case "cancel_spike":
    case "checkout_failures":
    case "card_failures":
    case "memory_overflow":
    case "memory_overflow_critical":
      return t(`monitor.alerts.kind.${rule}`);
    default:
      return rule;
  }
}

function read(
  alert: Alert,
  stores: ReadonlyMap<string, MonitoredStore>,
  t: TFunction,
): Reading {
  const facts = readAlert(alert.title, alert.body);
  return {
    alert,
    facts,
    severity: alertSeverity(alert.rule),
    place:
      stores.get(alert.subjectId)?.store.title ??
      facts?.place ??
      alert.subjectId,
    what: ruleWhat(alert.rule, facts, t),
  };
}

/** Rules that alert on too many, read as "N in an hour, normal is M". */
const SPIKES = new Set(["denied_spike", "cancel_spike", "checkout_failures"]);

/** Rules that count against the requests served, read as "N in M requests". */
const COUNTS = new Set(["memory_overflow", "memory_overflow_critical"]);

/** The numbers, in words: "0 pedidos de 28 esperados, das 17:00 às 18:00". */
function numbersLine(r: Reading, t: TFunction, language: string) {
  if (!r.facts) return null;
  const n = new Intl.NumberFormat(language);
  const unit = UNIT_KEY[r.alert.rule];
  const spike = SPIKES.has(r.alert.rule);
  const count = COUNTS.has(r.alert.rule);
  return t(
    count
      ? r.facts.to
        ? "monitor.alerts.numbersCountWindow"
        : "monitor.alerts.numbersCount"
      : spike
        ? r.facts.to
          ? "monitor.alerts.numbersSpikeWindow"
          : "monitor.alerts.numbersSpike"
        : r.facts.to
          ? "monitor.alerts.numbersWindow"
          : "monitor.alerts.numbers",
    {
      observed: n.format(r.facts.observed),
      expected: n.format(r.facts.expected),
      unit: unit ? t(unit) : "",
      from: r.facts.from,
      to: r.facts.to ?? "",
    },
  );
}

/**
 * The local day a site alert (traffic or memory) is about: its link's `date`,
 * or, for an alert opened before links carried one, the day its hour started here.
 */
function siteDay(a: Alert): string {
  const linked = a.link
    ? new URLSearchParams(a.link.split("?")[1] ?? "").get("date")
    : null;
  return linked && /^\d{4}-\d{2}-\d{2}$/.test(linked)
    ? linked
    : localDay(new Date(a.createdAt));
}

/** Where the alert's moment is: the store's chart at the hour, or the site's day. */
export function targetOf(
  a: Alert,
  stores: ReadonlyMap<string, MonitoredStore>,
): AlertTarget | null {
  const store = stores.get(a.subjectId);
  if (store) {
    const at = a.link
      ? new URLSearchParams(a.link.split("?")[1] ?? "").get("at")
      : null;
    const when = new Date(at ?? a.createdAt);
    const date = when.toLocaleDateString("en-CA", {
      timeZone: storeTimezone(store.store),
    });
    return at ? { store: a.subjectId, date, at } : { store: a.subjectId, date };
  }
  if (
    a.source === SITE_TRAFFIC_ALERT_SOURCE ||
    a.source === WORKER_MEMORY_ALERT_SOURCE
  ) {
    return { date: siteDay(a) };
  }
  return null;
}

// ---------------------------------------------------------------- live state

type Live = "ongoing" | "recovered" | null;

/** Whether the store's same rule still alerts right now. Sites have no live read. */
function liveState(
  a: Alert,
  stores: ReadonlyMap<string, MonitoredStore>,
): Live {
  const rule = stores
    .get(a.subjectId)
    ?.store.rules.find((r) => r.rule === a.rule);
  if (!rule) return null;
  if (rule.status === "alert" || rule.status === "warning") return "ongoing";
  if (rule.status === "ok") return "recovered";
  return null;
}

// ---------------------------------------------------------------- pieces

const SEVERITY: Record<
  AlertSeverity,
  { icon: typeof AlertCircle; badge: "destructive" | "warning" }
> = {
  critical: {
    icon: AlertCircle,
    badge: "destructive",
  },
  warning: {
    icon: AlertTriangle,
    badge: "warning",
  },
};

function SeverityBadge({ severity }: { severity: AlertSeverity }) {
  const t = useT();
  const s = SEVERITY[severity];
  const Icon = s.icon;
  return (
    <Badge variant={s.badge} className="gap-1">
      <Icon size={12} />
      {t(`monitor.alerts.severity.${severity}`)}
    </Badge>
  );
}

function LiveBadge({ live }: { live: Live }) {
  const t = useT();
  if (live === "ongoing") {
    return (
      <Badge variant="destructive" className="gap-1.5">
        <span className="relative flex size-1.5">
          <span className="absolute inline-flex size-full animate-ping rounded-full bg-destructive opacity-60" />
          <span className="relative inline-flex size-1.5 rounded-full bg-destructive" />
        </span>
        {t("monitor.alerts.live.ongoing")}
      </Badge>
    );
  }
  if (live === "recovered") {
    return (
      <Badge variant="success" className="gap-1">
        <CheckCircle size={12} />
        {t("monitor.alerts.live.recovered")}
      </Badge>
    );
  }
  return null;
}

/**
 * Today's orders hour by hour against the same day last week, with the
 * alert's hour marked. Only for a store whose day is on the board.
 */
function HourSpark({
  today,
  reference,
  hour,
}: {
  today: readonly (number | null)[];
  reference: readonly number[];
  hour: number;
}) {
  const t = useT();
  const W = 168;
  const H = 44;
  const max = Math.max(1, ...reference, ...today.map((v) => v ?? 0));
  const x = (i: number) => (i / 23) * W;
  const y = (v: number) => H - 2 - (v / max) * (H - 4);
  const line = (vals: readonly (number | null)[]) =>
    vals
      .map((v, i) => (v === null ? null : `${x(i)},${y(v)}`))
      .filter(Boolean)
      .join(" ");
  return (
    <figure className="flex flex-col gap-1">
      <svg
        width={W}
        height={H}
        viewBox={`0 0 ${W} ${H}`}
        role="img"
        aria-label={t("monitor.alerts.spark.label")}
      >
        <rect
          x={x(hour) - 3}
          y={0}
          width={W / 23 + 6}
          height={H}
          rx={3}
          className="fill-destructive/10"
        />
        <polyline
          points={line(reference)}
          fill="none"
          strokeWidth={1.5}
          strokeDasharray="3 3"
          className="stroke-muted-foreground/60"
        />
        <polyline
          points={line(today)}
          fill="none"
          strokeWidth={2}
          strokeLinejoin="round"
          className="stroke-foreground"
        />
      </svg>
      <figcaption className="text-meta flex gap-3">
        <span className="flex items-center gap-1">
          <span className="h-0.5 w-3 rounded bg-foreground" />
          {t("monitor.alerts.spark.today")}
        </span>
        <span className="flex items-center gap-1">
          <span className="h-0 w-3 border-t border-dashed border-muted-foreground" />
          {t("monitor.alerts.spark.lastWeek")}
        </span>
      </figcaption>
    </figure>
  );
}

/** "Ciente" with a reason, one tap each. */
function AckMenu({ onAck }: { onAck: (note?: string) => void }) {
  const t = useT();
  const reasons: TranslationKey[] = [
    "monitor.alerts.ack.falseAlarm",
    "monitor.alerts.ack.solved",
    "monitor.alerts.ack.expected",
  ];
  return (
    <DropdownMenu>
      <DropdownMenuTrigger asChild>
        <Button variant="outline" size="sm" className="gap-1">
          {t("monitor.signal.ack")}
          <ChevronDown size={14} />
        </Button>
      </DropdownMenuTrigger>
      <DropdownMenuContent align="end" className="w-56">
        <DropdownMenuItem onSelect={() => onAck()}>
          {t("monitor.alerts.ack.seen")}
        </DropdownMenuItem>
        <DropdownMenuSeparator />
        <DropdownMenuLabel className="text-meta font-normal">
          {t("monitor.alerts.ack.why")}
        </DropdownMenuLabel>
        {reasons.map((key) => (
          <DropdownMenuItem key={key} onSelect={() => onAck(t(key))}>
            {t(key)}
          </DropdownMenuItem>
        ))}
      </DropdownMenuContent>
    </DropdownMenu>
  );
}

/** Long acked notes start at two lines. */
function Detail({ text }: { text: string }) {
  const t = useT();
  const [expanded, setExpanded] = useState(false);
  const long = text.length > 160;
  return (
    <span className="flex flex-col items-start gap-0.5">
      <span
        className={cn(
          "text-sm text-muted-foreground [overflow-wrap:anywhere]",
          long && !expanded && "line-clamp-2",
        )}
      >
        {text}
      </span>
      {long && (
        <button
          type="button"
          onClick={() => setExpanded(!expanded)}
          className="focus-ring rounded text-xs font-medium text-foreground underline-offset-2 hover:underline"
        >
          {expanded
            ? t("monitor.alerts.showLess")
            : t("monitor.alerts.showAll")}
        </button>
      )}
    </span>
  );
}

// ---------------------------------------------------------------- summary

/** A duration in the largest whole unit: "< 1 min", "12 min", "3 h", "2 d". */
function shortDuration(ms: number, t: TFunction) {
  const min = Math.round(ms / 60_000);
  if (min < 1) return t("monitor.alerts.kpi.lessThanMinute");
  if (min < 60) return t("monitor.alerts.kpi.minutes", { n: String(min) });
  const h = Math.round(min / 60);
  if (h < 48) return t("monitor.alerts.kpi.hours", { n: String(h) });
  return t("monitor.alerts.kpi.days", { n: String(Math.round(h / 24)) });
}

function median(values: number[]) {
  if (values.length === 0) return null;
  const sorted = [...values].sort((x, y) => x - y);
  const mid = Math.floor(sorted.length / 2);
  return sorted.length % 2
    ? sorted[mid]!
    : (sorted[mid - 1]! + sorted[mid]!) / 2;
}

function Kpi({
  label,
  value,
  note,
  tone = "muted",
}: {
  label: string;
  value: ReactNode;
  note: ReactNode;
  tone?: "muted" | "good" | "bad";
}) {
  return (
    <div className="surface flex min-w-0 flex-col gap-2 p-4">
      <span className="text-meta">{label}</span>
      <span className="tnum truncate text-2xl font-medium text-foreground sm:text-3xl">
        {value}
      </span>
      {/* Two spans: merged into one class list, the tone would drop text-meta. */}
      <span className="text-meta">
        <span
          className={cn(
            tone === "good" && "text-success",
            tone === "bad" && "text-destructive",
          )}
        >
          {note}
        </span>
      </span>
    </div>
  );
}

function Summary({
  loading,
  open,
  critical,
  readings,
  now,
  stores,
  rules,
  checkedAt,
  blind,
  onSettings,
}: {
  loading: boolean;
  open: number;
  critical: number;
  /** The latest alerts, open and acked, already read. */
  readings: Reading[];
  now: number;
  stores: number;
  rules: number;
  checkedAt: string | null;
  /** Some source can't raise alerts, so none open isn't all clear. */
  blind: boolean;
  onSettings: () => void;
}) {
  const t = useT();
  const [{ language }] = usePreferences();
  const at = (r: Reading) => new Date(r.alert.createdAt).getTime();
  const week = readings.filter((r) => at(r) >= now - 7 * DAY_MS).length;
  const before = readings.filter(
    (r) => at(r) < now - 7 * DAY_MS && at(r) >= now - 14 * DAY_MS,
  ).length;
  const month = readings.filter((r) => at(r) >= now - 30 * DAY_MS);
  const toAck = median(
    month
      .filter((r) => r.alert.ackedAt)
      .map((r) => new Date(r.alert.ackedAt!).getTime() - at(r)),
  );
  const byPlace = new Map<string, number>();
  for (const r of month) byPlace.set(r.place, (byPlace.get(r.place) ?? 0) + 1);
  const top = [...byPlace.entries()].sort((x, y) => y[1] - x[1])[0];
  const diff = week - before;

  const facts = [
    t("monitor.alerts.status.stores", { count: String(stores) }),
    t("monitor.alerts.status.rules", { count: String(rules) }),
    checkedAt
      ? t("monitor.alerts.status.checked", {
          ago: formatRelativeTime(new Date(checkedAt), language),
        })
      : null,
  ].filter(Boolean);

  return (
    <section className="flex flex-col gap-3">
      <div className="flex flex-wrap items-end justify-between gap-3">
        <div className="flex min-w-0 flex-col gap-0.5">
          <h2 className="text-sm font-medium text-foreground">
            {t("monitor.alerts.kpi.title")}
          </h2>
          <p className="text-meta">{facts.join(" · ")}</p>
        </div>
        <button
          type="button"
          onClick={onSettings}
          className="surface focus-ring flex w-full items-center gap-3 px-3 py-2.5 text-left transition-colors hover:bg-accent/40 sm:w-auto"
        >
          <span className="flex size-8 shrink-0 items-center justify-center rounded-full bg-muted text-foreground">
            <Settings01 size={16} />
          </span>
          <span className="flex min-w-0 flex-1 flex-col">
            <span className="text-sm font-medium text-foreground">
              {t("monitor.alerts.settings.open")}
            </span>
            <span className="text-meta">
              {t("monitor.alerts.settings.what")}
            </span>
          </span>
          <ChevronRight size={16} className="shrink-0 text-muted-foreground" />
        </button>
      </div>
      {loading ? (
        <div className="grid grid-cols-2 gap-3 lg:grid-cols-4">
          {[0, 1, 2, 3].map((i) => (
            <Skeleton key={i} className="h-[108px]" />
          ))}
        </div>
      ) : (
        <div className="grid grid-cols-2 gap-3 lg:grid-cols-4">
          <Kpi
            label={t("monitor.alerts.kpi.openNow")}
            value={open}
            tone={critical > 0 ? "bad" : open > 0 || blind ? "muted" : "good"}
            note={
              critical > 0
                ? t(
                    critical === 1
                      ? "monitor.alerts.kpi.criticalOne"
                      : "monitor.alerts.kpi.criticalMany",
                    { count: String(critical) },
                  )
                : open > 0
                  ? t("monitor.alerts.kpi.noneCritical")
                  : blind
                    ? t("monitor.alerts.status.blind")
                    : t("monitor.alerts.status.calm")
            }
          />
          <Kpi
            label={t("monitor.alerts.kpi.week")}
            value={week}
            // More alerts than the week before is the bad direction.
            tone={diff > 0 ? "bad" : diff < 0 ? "good" : "muted"}
            note={
              diff === 0
                ? t("monitor.alerts.kpi.sameAsBefore")
                : t("monitor.alerts.kpi.vsBefore", {
                    diff: `${diff > 0 ? "+" : "−"}${Math.abs(diff)}`,
                  })
            }
          />
          <Kpi
            label={t("monitor.alerts.kpi.toAck")}
            value={toAck === null ? "—" : shortDuration(toAck, t)}
            note={t("monitor.alerts.kpi.toAckNote")}
          />
          <Kpi
            label={t("monitor.alerts.kpi.top")}
            value={
              top ? (
                <span className="text-lg sm:text-xl" title={top[0]}>
                  {top[0]}
                </span>
              ) : (
                "—"
              )
            }
            note={
              top
                ? t(
                    top[1] === 1
                      ? "monitor.alerts.kpi.topNoteOne"
                      : "monitor.alerts.kpi.topNote",
                    { count: String(top[1]) },
                  )
                : t("monitor.alerts.kpi.topNone")
            }
          />
        </div>
      )}
    </section>
  );
}

// ---------------------------------------------------------------- open alert

function OpenAlertCard({
  r,
  board,
  stores,
  others,
  onOpen,
  onAck,
}: {
  r: Reading;
  board: MonitorBoard;
  stores: ReadonlyMap<string, MonitoredStore>;
  /** Other open alerts at the same hour, for "also at". */
  others: Reading[];
  onOpen: (() => void) | null;
  onAck: (note?: string) => void;
}) {
  const t = useT();
  const [{ language }] = usePreferences();
  const ask = useAskInChat();
  const { alert, facts } = r;
  const live = liveState(alert, stores);
  const opened = new Date(alert.createdAt);
  const n = new Intl.NumberFormat(language);

  // The store's day, when the alert is about that day and the board has it.
  const store = stores.get(alert.subjectId);
  const day = store?.day;
  const sameDay =
    day && store
      ? opened.toLocaleDateString("en-CA", {
          timeZone: storeTimezone(store.store),
        }) === day.date
      : false;
  const hour = facts ? Number(facts.from.slice(0, 2)) : null;

  const deploy = (board.deployHistory ?? [])
    .filter((d) => {
      const at = new Date(d.at).getTime();
      return (
        at <= opened.getTime() && opened.getTime() - at <= DEPLOY_WINDOW_MS
      );
    })
    .at(-1);

  const investigate = () =>
    ask(
      t("monitor.alerts.investigatePrompt", {
        what: r.what,
        place: r.place,
        numbers: numbersLine(r, t, language) ?? alert.body,
        when: opened.toLocaleString(language),
      }),
    );

  return (
    <article className="surface flex flex-col gap-4 p-4 sm:p-5">
      <header className="flex items-start gap-2">
        <div className="flex min-w-0 flex-1 flex-wrap items-center gap-2 pt-1">
          <SeverityBadge severity={r.severity} />
          <LiveBadge live={live} />
          <span className="text-meta">
            <time
              dateTime={opened.toISOString()}
              title={opened.toLocaleString(language)}
            >
              {t("monitor.alerts.opened", {
                ago: formatRelativeTime(opened, language),
              })}
            </time>
          </span>
        </div>
        <span className="shrink-0">
          <AckMenu onAck={onAck} />
        </span>
      </header>

      <div className="flex flex-wrap items-start gap-6">
        <div className="flex min-w-0 flex-1 items-start">
          <div className="flex min-w-0 flex-col gap-1">
            <span className="text-meta">{r.place}</span>
            <h3 className="text-base font-medium text-foreground">{r.what}</h3>
            {facts ? (
              <p className="flex flex-wrap items-baseline gap-x-2">
                <span className="font-mono text-3xl font-medium tabular-nums text-foreground">
                  {n.format(facts.observed)}
                </span>
                <span className="text-sm text-muted-foreground">
                  {t(
                    COUNTS.has(alert.rule)
                      ? "monitor.alerts.ofRequests"
                      : SPIKES.has(alert.rule)
                        ? "monitor.alerts.ofNormal"
                        : "monitor.alerts.ofExpected",
                    {
                      expected: n.format(facts.expected),
                      unit: UNIT_KEY[alert.rule]
                        ? t(UNIT_KEY[alert.rule]!)
                        : "",
                    },
                  )}
                  {facts.to
                    ? ` · ${t("monitor.alerts.window", { from: facts.from, to: facts.to })}`
                    : ""}
                </span>
              </p>
            ) : (
              <>
                <p className="text-sm text-foreground">{alert.title}</p>
                {alert.body && (
                  <p className="text-sm text-muted-foreground">{alert.body}</p>
                )}
              </>
            )}
          </div>
        </div>
        {sameDay && day && hour !== null && (
          <HourSpark
            today={day.orders.today}
            reference={day.orders.w1}
            hour={hour}
          />
        )}
      </div>

      {(deploy || others.length > 0) && (
        <ul className="flex flex-col gap-1 rounded-xl bg-muted/50 px-4 py-3 text-sm">
          {deploy && (
            <li className="text-foreground">
              {t("monitor.alerts.context.deploy", {
                time: new Date(deploy.at).toLocaleTimeString(language, {
                  hour: "2-digit",
                  minute: "2-digit",
                }),
                project: deploy.projectTitle,
                message: deploy.message.split("\n")[0] ?? "",
              })}
            </li>
          )}
          {others.length > 0 && (
            <li className="text-foreground">
              {t("monitor.alerts.context.also", {
                places: others.map((o) => o.place).join(", "),
              })}
            </li>
          )}
        </ul>
      )}

      <footer className="flex flex-wrap items-center gap-2">
        {onOpen && (
          <Button size="sm" className="gap-1" onClick={onOpen}>
            {t("monitor.alerts.seeChart")}
            <ArrowRight size={14} />
          </Button>
        )}
        <Button
          variant="outline"
          size="sm"
          className="gap-1.5"
          onClick={investigate}
        >
          <Stars02 size={14} />
          {t("monitor.alerts.investigate")}
        </Button>
      </footer>
    </article>
  );
}

// ---------------------------------------------------------------- history

interface Incident {
  key: string;
  readings: Reading[];
}

/** Alerts of one kind opened within the same hour are one incident. */
function incidents(readings: Reading[]): Incident[] {
  const out: Incident[] = [];
  const byKey = new Map<string, Incident>();
  for (const r of readings) {
    const hour = Math.floor(new Date(r.alert.createdAt).getTime() / HOUR_MS);
    const key = `${r.alert.rule}|${hour}`;
    const found = byKey.get(key);
    if (found) found.readings.push(r);
    else {
      const inc = { key, readings: [r] };
      byKey.set(key, inc);
      out.push(inc);
    }
  }
  return out;
}

function dayLabel(iso: string, language: string, t: TFunction) {
  const d = new Date(iso);
  const start = new Date();
  start.setHours(0, 0, 0, 0);
  const diff = Math.floor((start.getTime() - d.getTime()) / DAY_MS) + 1;
  if (d.getTime() >= start.getTime()) return t("monitor.alerts.day.today");
  if (diff <= 1) return t("monitor.alerts.day.yesterday");
  return d.toLocaleDateString(language, {
    weekday: "long",
    day: "numeric",
    month: "long",
  });
}

/** The acknowledger's photo, else their initials. */
function MemberAvatar({ userId, name }: { userId: string; name: string }) {
  const members: readonly OrgMemberRow[] =
    useMembersQuery().data?.data?.members ?? [];
  const member = members.find((m) => m.userId === userId);
  return (
    <Avatar
      url={member?.user?.image ?? undefined}
      fallback={member?.user?.name ?? name}
      shape="circle"
      size="2xs"
      className="size-5"
    />
  );
}

/** Marks where the name sits in the translated sentence. */
const NAME_SLOT = "\u0000";

function AckedLine({ a }: { a: Alert }) {
  const t = useT();
  const [{ language }] = usePreferences();
  const at = new Date(a.ackedAt!);
  const ago = formatRelativeTime(at, language);
  const stamp = {
    dateTime: at.toISOString(),
    title: at.toLocaleString(language),
  };
  if (!a.ackedByName) {
    return <time {...stamp}>{t("monitor.alerts.acked", { ago })}</time>;
  }
  const [before, after = ""] = t("monitor.alerts.ackedBy", {
    ago,
    name: NAME_SLOT,
  }).split(NAME_SLOT);
  return (
    <time {...stamp} className="inline-flex flex-wrap items-center gap-x-1.5">
      {before?.trimEnd()}
      <span className="inline-flex items-center gap-1.5 text-foreground">
        {a.ackedBy && <MemberAvatar userId={a.ackedBy} name={a.ackedByName} />}
        {a.ackedByName}
      </span>
      {after.trimStart()}
    </time>
  );
}

function HistoryRow({
  inc,
  orgSlug,
  targetFor,
}: {
  inc: Incident;
  orgSlug: string;
  targetFor: (a: Alert) => (() => void) | null;
}) {
  const t = useT();
  const [{ language }] = usePreferences();
  const [open, setOpen] = useState(false);
  const first = inc.readings[0]!;
  const many = inc.readings.length > 1;
  const a = first.alert;
  const key = a.taskKeySeq === null ? null : taskKey(orgSlug, a.taskKeySeq);
  const time = new Date(a.createdAt).toLocaleTimeString(language, {
    hour: "2-digit",
    minute: "2-digit",
  });
  const go = many ? null : targetFor(a);
  const tookMs = a.ackedAt
    ? new Date(a.ackedAt).getTime() - new Date(a.createdAt).getTime()
    : null;
  return (
    <li className="surface flex flex-col">
      <div className="flex flex-col gap-3 p-4 sm:p-5">
        <div className="flex flex-wrap items-center gap-2">
          <SeverityBadge severity={first.severity} />
          <span className="text-meta min-w-0 truncate">
            {many
              ? t("monitor.alerts.placesCount", {
                  count: String(inc.readings.length),
                })
              : first.place}
          </span>
          <span className="text-meta tnum ml-auto">{time}</span>
        </div>
        <div className="flex flex-col gap-1">
          <span className="text-sm font-medium text-foreground">
            {many
              ? t("monitor.alerts.incident", {
                  kind: kindLabel(a.rule, t),
                  count: String(inc.readings.length),
                })
              : first.what}
          </span>
          {!many && numbersLine(first, t, language) && (
            <span className="text-meta">{numbersLine(first, t, language)}</span>
          )}
          {many && (
            <span className="text-meta">
              {inc.readings.map((r) => r.place).join(", ")}
            </span>
          )}
        </div>
        {a.ackNote && (
          <div className="flex flex-col gap-1 rounded-lg bg-muted/60 px-3 py-2.5">
            <span className="text-meta">
              {a.ackedByName
                ? t("monitor.alerts.noteBy", { name: a.ackedByName })
                : t("monitor.alerts.note")}
            </span>
            <Detail text={a.ackNote} />
          </div>
        )}
        <div className="flex flex-wrap items-center gap-x-3 gap-y-2 border-t border-border/70 pt-3">
          <span className="text-meta flex min-w-0 flex-wrap items-center gap-x-2">
            <CheckCircle size={14} className="shrink-0 text-success" />
            <AckedLine a={a} />
            {tookMs !== null && tookMs >= 0 && (
              <span>
                ·{" "}
                {t("monitor.alerts.tookToAck", {
                  time: shortDuration(tookMs, t),
                })}
              </span>
            )}
            {key && (
              <Link
                to="/$org/t/$taskKey"
                params={{ org: orgSlug, taskKey: key }}
                className="font-medium text-foreground underline-offset-2 hover:underline"
              >
                {key}
              </Link>
            )}
          </span>
          <span className="ml-auto">
            {many ? (
              <Button
                variant="ghost"
                size="sm"
                aria-expanded={open}
                onClick={() => setOpen(!open)}
                className="gap-1"
              >
                {open
                  ? t("monitor.alerts.showLess")
                  : t("monitor.alerts.showEach")}
                <ChevronRight
                  size={14}
                  className={cn("transition-transform", open && "rotate-90")}
                />
              </Button>
            ) : (
              go && (
                <Button
                  variant="ghost"
                  size="sm"
                  className="gap-1"
                  onClick={go}
                >
                  {t("monitor.alerts.see")}
                  <ArrowRight size={14} />
                </Button>
              )
            )}
          </span>
        </div>
      </div>
      {many && open && (
        <ul className="mx-4 mb-4 flex flex-col divide-y divide-border/60 rounded-xl bg-muted/40 sm:mx-5">
          {inc.readings.map((r) => {
            const target = targetFor(r.alert);
            return (
              <li
                key={r.alert.id}
                className="flex items-center gap-3 px-4 py-2.5"
              >
                <span className="flex min-w-0 flex-1 flex-col">
                  <span className="text-sm text-foreground">
                    {r.place} · {r.what}
                  </span>
                  {numbersLine(r, t, language) && (
                    <span className="text-meta">
                      {numbersLine(r, t, language)}
                    </span>
                  )}
                </span>
                {target && (
                  <Button
                    variant="ghost"
                    size="sm"
                    className="gap-1"
                    onClick={target}
                  >
                    {t("monitor.alerts.see")}
                    <ArrowRight size={14} />
                  </Button>
                )}
              </li>
            );
          })}
        </ul>
      )}
    </li>
  );
}

function Empty({ children }: { children: ReactNode }) {
  return (
    <div className="surface px-5 py-4 text-sm text-muted-foreground">
      {children}
    </div>
  );
}

function AlertsFrame({ children }: { children: ReactNode }) {
  return (
    <div className="mx-auto flex w-full max-w-[1200px] flex-col px-4 pt-6 pb-10 md:px-10">
      {children}
    </div>
  );
}

// ---------------------------------------------------------------- view

export function AlertsView({
  orgSlug,
  board,
  nothingMonitored,
  scoped,
  onConnect,
  onOpen,
}: {
  orgSlug: string;
  board: MonitorBoard;
  /** No store or site is connected, so no rule has anything to watch. */
  nothingMonitored: boolean;
  /** A project's tab: alerts about stores outside it are left out. */
  scoped: boolean;
  /** Opens the Overview, where the sources are connected. */
  onConnect: () => void;
  onOpen: (target: AlertTarget) => void;
}) {
  const t = useT();
  const openQuery = useAlerts(orgSlug);
  const [filter, setFilter] = useState<HistoryFilter>(NO_FILTER);
  const ackedQuery = useAckedAlerts(orgSlug, filter.range);
  const rules = useAlertRules(orgSlug);
  const recent = useRecentAlerts(orgSlug);
  const [settings, setSettings] = useState(false);
  const [allOpen, setAllOpen] = useState(false);
  // Acks waiting out their "Desfazer", by alert id.
  const [pending, setPending] = useState<ReadonlySet<string>>(new Set());
  const [now] = useState(() => Date.now());

  const stores = new Map(board.stores.map((s) => [s.store.connectionId, s]));
  const inScope = (alerts: Alert[]) =>
    scoped ? alerts.filter((a) => stores.has(a.subjectId)) : alerts;
  const order = { critical: 0, warning: 1 } as const;
  const open = inScope(openQuery.alerts)
    .filter((a) => !pending.has(a.id))
    .map((a) => read(a, stores, t))
    .sort(
      (x, y) =>
        order[x.severity] - order[y.severity] ||
        y.alert.createdAt.localeCompare(x.alert.createdAt),
    );
  const acked = inScope(ackedQuery.alerts).map((a) => read(a, stores, t));
  const shows = (r: Reading) =>
    matchesFilter(filter, {
      place: r.place,
      rule: r.alert.rule,
      severity: r.severity,
      createdAt: r.alert.createdAt,
    });
  // Filters other than the period run here, so a rare match could mean
  // paging the whole history; past a few pages with nothing to show, the
  // next page waits for a click.
  const emptyPages = ackedQuery.pages
    .toReversed()
    .findIndex((page) => inScope(page).some((a) => shows(read(a, stores, t))));
  const autoLoad =
    (emptyPages === -1 ? ackedQuery.pages.length : emptyPages) <
    AUTO_EMPTY_PAGES;
  const critical = open.filter((r) => r.severity === "critical").length;

  // Each rule's alerts over the last 30 days, for the thresholds.
  const recentInScope = inScope(recent.alerts);
  const fired: Partial<Record<string, number>> = {};
  for (const a of recentInScope) fired[a.rule] = (fired[a.rule] ?? 0) + 1;

  const targetFor = (a: Alert) => {
    const target = targetOf(a, stores);
    return target ? () => onOpen(target) : null;
  };

  const unpend = (id: string) =>
    setPending((prev) => {
      const next = new Set(prev);
      next.delete(id);
      return next;
    });

  // The toast owns the wait, so an ack still goes out if the tab is left.
  const ackLater = (r: Reading, note?: string) => {
    const id = r.alert.id;
    let undone = false;
    const failed = () => {
      unpend(id);
      toast.error(t("monitor.alerts.ack.failed", { what: r.what }));
    };
    setPending((prev) => new Set(prev).add(id));
    toast(t("monitor.alerts.ack.done", { what: r.what }), {
      duration: UNDO_MS,
      action: {
        label: t("monitor.alerts.ack.undo"),
        onClick: () => {
          undone = true;
          unpend(id);
        },
      },
      // Stays pending once sent: the cache drops it, and a failed ack is the
      // only way it comes back.
      onAutoClose: () => {
        if (undone) return;
        undone = true;
        openQuery.ack(id, note, failed);
      },
      onDismiss: () => {
        if (undone) return;
        undone = true;
        openQuery.ack(id, note, failed);
      },
    });
  };

  // History: filtered, by day, alerts of one kind in one hour together.
  const placeOptions = [...new Set(acked.map((r) => r.place))].sort();
  const kindOptions = [...new Set(acked.map((r) => r.alert.rule))];
  const shown = acked.filter(shows);
  const [{ language }] = usePreferences();
  const days: { label: string; incidents: Incident[] }[] = [];
  for (const r of shown) {
    const label = dayLabel(r.alert.createdAt, language, t);
    const last = days.at(-1);
    if (last && last.label === label) last.incidents.push(...incidents([r]));
    else days.push({ label, incidents: incidents([r]) });
  }
  // Merge incidents within each day after bucketing.
  for (const d of days) {
    d.incidents = incidents(d.incidents.flatMap((i) => i.readings));
  }

  const problem = openQuery.error ? readProblem(openQuery.error) : null;
  // A failed refresh keeps the rows already read; losing access doesn't.
  const outdated = problem === "failed" && openQuery.loaded;

  // An unread list would read as "no alerts": say it couldn't be read instead.
  if (openQuery.error && !outdated) {
    return (
      <AlertsFrame>
        {problem === "failed" ? (
          <SkeletonNotice
            shape="page"
            illustration={<FeedbackIllustration kind="alertsUnread" />}
            title={t("monitor.alerts.unread.title")}
            description={t("monitor.alerts.unread.description")}
            action={
              <Button variant="outline" size="sm" onClick={openQuery.retry}>
                {t("monitor.read.retry")}
              </Button>
            }
          />
        ) : (
          <ReadProblemState
            error={openQuery.error}
            icon={<AlertCircle className="size-5" />}
            shape="page"
            failedTitle={t("monitor.alerts.unread.title")}
          />
        )}
      </AlertsFrame>
    );
  }
  // Nothing connected reads as healthy too; say there is nothing to watch yet.
  // A period picked in the history may match nothing, so it doesn't count.
  if (
    nothingMonitored &&
    !openQuery.loading &&
    !ackedQuery.loading &&
    filter.range === null &&
    openQuery.alerts.length === 0 &&
    acked.length === 0
  ) {
    return (
      <AlertsFrame>
        <SkeletonNotice
          shape="page"
          illustration={<FeedbackIllustration kind="nothingMonitored" />}
          title={t("monitor.alerts.nothing.title")}
          description={t("monitor.alerts.nothing.description")}
          action={
            <Button size="sm" onClick={onConnect}>
              {t("monitor.alerts.nothing.action")}
            </Button>
          }
        />
      </AlertsFrame>
    );
  }

  return (
    <div className="mx-auto flex w-full max-w-[1200px] flex-col gap-8 px-4 pt-6 pb-10 md:px-10">
      <Summary
        loading={openQuery.loading || recent.loading}
        open={open.length}
        critical={critical}
        readings={recentInScope.map((a) => read(a, stores, t))}
        now={now}
        stores={board.stores.length}
        rules={rules.rules.length}
        checkedAt={board.checkedAt}
        blind={blindSpots(board).length > 0}
        onSettings={() => setSettings(true)}
      />

      <section className="flex flex-col gap-3">
        <h2 className="text-sm font-medium text-foreground">
          {t("monitor.alerts.open")}
          {open.length > 0 && (
            <span className="ml-1.5 text-muted-foreground tabular-nums">
              {open.length}
            </span>
          )}
        </h2>
        {outdated && (
          <div
            role="status"
            className="surface flex flex-wrap items-center gap-x-4 gap-y-3 px-5 py-4"
          >
            <span className="flex min-w-0 flex-1 basis-60 flex-col gap-0.5">
              <span className="text-sm font-medium text-foreground">
                {t("monitor.alerts.outdated.title")}
              </span>
              <span className="text-meta">
                {t("monitor.alerts.outdated.description")}
              </span>
            </span>
            <Button variant="outline" size="sm" onClick={openQuery.retry}>
              {t("monitor.read.retry")}
            </Button>
          </div>
        )}
        {openQuery.loading ? (
          <Skeleton className="h-40" />
        ) : open.length === 0 ? (
          <QuietOrBlind board={board} />
        ) : (
          <div className="flex flex-col gap-3">
            {(allOpen ? open : open.slice(0, OPEN_SHOWN)).map((r) => {
              const hour = Math.floor(
                new Date(r.alert.createdAt).getTime() / HOUR_MS,
              );
              const others = open.filter(
                (o) =>
                  o !== r &&
                  Math.floor(
                    new Date(o.alert.createdAt).getTime() / HOUR_MS,
                  ) === hour,
              );
              return (
                <OpenAlertCard
                  key={r.alert.id}
                  r={r}
                  board={board}
                  stores={stores}
                  others={others}
                  onOpen={targetFor(r.alert)}
                  onAck={(note) => ackLater(r, note)}
                />
              );
            })}
            {open.length > OPEN_SHOWN && (
              <Button
                variant="outline"
                size="sm"
                className="self-start"
                aria-expanded={allOpen}
                onClick={() => setAllOpen(!allOpen)}
              >
                {allOpen
                  ? t("monitor.alerts.showLess")
                  : t("monitor.alerts.openMore", {
                      count: String(open.length - OPEN_SHOWN),
                    })}
              </Button>
            )}
          </div>
        )}
      </section>

      <section className="flex flex-col gap-3">
        <div className="flex flex-wrap items-center gap-2">
          <h2 className="mr-auto text-sm font-medium text-foreground">
            {t("monitor.alerts.history")}
          </h2>
          <HistoryFilters
            value={filter}
            onChange={setFilter}
            placeOptions={placeOptions}
            kindOptions={kindOptions}
            kindLabel={(k) => kindLabel(k, t)}
            language={language}
          />
        </div>
        {ackedQuery.loading ? (
          <Skeleton className="h-24" />
        ) : days.length === 0 && !(ackedQuery.hasMore && autoLoad) ? (
          <div className="flex flex-col items-start gap-2">
            <Empty>
              {acked.length === 0
                ? t("monitor.alerts.ackedEmpty")
                : ackedQuery.hasMore
                  ? t("monitor.alerts.filter.noneRecent")
                  : t("monitor.alerts.filter.none")}
            </Empty>
            {ackedQuery.hasMore && (
              <Button
                variant="ghost"
                size="sm"
                disabled={ackedQuery.loadingMore}
                onClick={ackedQuery.loadMore}
              >
                {t("monitor.alerts.loadOlder")}
              </Button>
            )}
          </div>
        ) : (
          <div className="flex flex-col gap-5">
            {days.map((d) => (
              <div key={d.label} className="flex flex-col gap-2">
                <h3 className="text-meta font-medium first-letter:uppercase">
                  {d.label}
                </h3>
                <ul className="flex flex-col gap-3">
                  {d.incidents.map((inc) => (
                    <HistoryRow
                      key={inc.key}
                      inc={inc}
                      orgSlug={orgSlug}
                      targetFor={targetFor}
                    />
                  ))}
                </ul>
              </div>
            ))}
            {ackedQuery.hasMore ? (
              // Near the end the next page loads by itself, until pages stop
              // bringing rows the filters show; the button is the fallback
              // (and what a keyboard reaches).
              <div
                ref={autoLoad ? loadNear(ackedQuery.loadMore) : undefined}
                className="flex flex-col gap-3"
              >
                {ackedQuery.loadingMore ? (
                  <Skeleton className="h-24" />
                ) : (
                  <Button
                    variant="ghost"
                    size="sm"
                    className="self-start"
                    onClick={ackedQuery.loadMore}
                  >
                    {t("monitor.alerts.loadMore")}
                  </Button>
                )}
              </div>
            ) : (
              acked.length > 0 && (
                <p className="text-meta text-center">
                  {t("monitor.alerts.historyEnd")}
                </p>
              )
            )}
          </div>
        )}
      </section>

      <AlertsSettings
        orgSlug={orgSlug}
        fired={fired}
        open={settings}
        onOpenChange={setSettings}
      />
    </div>
  );
}

/** Orders connect in their own dialog; the link is never followed. */
const ORDERS_FALLBACK: LinkProps = {};

type BlindSpot = "orders" | "traffic";

/** The alert sources that can't raise an alert now. */
function blindSpots(board: MonitorBoard): BlindSpot[] {
  const spots: BlindSpot[] = [];
  if (board.stores.length === 0) spots.push("orders");
  if (!board.kpis.some((k) => k.id === "audience")) spots.push("traffic");
  return spots;
}

/**
 * No open alert reads as calm only when every alert source is read. A source
 * that isn't connected can't raise one, so say which, and connect it from
 * right here.
 */
function QuietOrBlind({ board }: { board: MonitorBoard }) {
  const t = useT();
  const ask = useAskInChat();
  const spots = blindSpots(board);
  if (spots.length === 0) {
    return (
      <div className="surface flex items-center gap-3 px-5 py-4">
        <CheckCircle size={18} className="shrink-0 text-success" />
        <span className="text-sm text-muted-foreground">
          {t("monitor.alerts.openEmptyCalm")}
        </span>
      </div>
    );
  }
  return (
    <div className="surface flex flex-col gap-4 px-5 py-4">
      <div className="flex items-center gap-3">
        <AlertCircle size={18} className="shrink-0 text-warning" />
        <span className="text-sm font-medium text-foreground">
          {t("monitor.alerts.blind.title")}
        </span>
      </div>
      <div className="flex flex-col gap-4 sm:pl-7">
        {spots.map((spot) => (
          <div key={spot} className="flex flex-col gap-2">
            <span className="text-sm text-muted-foreground">
              {spot === "orders"
                ? t("monitor.alerts.blind.orders")
                : t("monitor.alerts.blind.traffic")}
            </span>
            {spot === "orders" && (
              <div className="flex flex-wrap gap-2">
                <ConnectButton
                  label={t("monitor.alerts.blind.connectVtex")}
                  link={ORDERS_FALLBACK}
                  source="orders"
                  platform="vtex"
                  quiet
                />
                <ConnectButton
                  label={t("monitor.alerts.blind.connectShopify")}
                  link={ORDERS_FALLBACK}
                  source="orders"
                  platform="shopify"
                  quiet
                />
              </div>
            )}
            {spot === "traffic" && (
              <Button
                size="sm"
                variant="outline"
                className="self-start"
                onClick={() => ask(t("monitor.alerts.blind.analyticsPrompt"))}
              >
                {t("monitor.alerts.blind.analytics")}
              </Button>
            )}
          </div>
        ))}
      </div>
    </div>
  );
}
