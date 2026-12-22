/**
 * The Alerts tab's settings, out of the way of the alerts themselves: which
 * alerts reach the user by email, and the thresholds each rule alerts at.
 */

import { useState } from "react";
import { Button } from "@decocms/ui/components/button.tsx";
import {
  InputGroup,
  InputGroupAddon,
  InputGroupInput,
} from "@decocms/ui/components/input.tsx";
import {
  Sheet,
  SheetContent,
  SheetDescription,
  SheetHeader,
  SheetTitle,
} from "@decocms/ui/components/sheet.tsx";
import { Skeleton } from "@decocms/ui/components/skeleton.tsx";
import { Switch } from "@decocms/ui/components/switch.tsx";
import {
  memorySaveOrder,
  memoryThresholdsInOrder,
} from "@decocms/shared/alerts";
import { ruleLabel } from "@/components/order-monitor/order-monitor-day";
import {
  type AlertRule,
  useAlertEmails,
  useAlertRules,
} from "@/hooks/use-alerts";
import { type TFunction, useT } from "@/i18n/use-t.ts";

/** Rules whose threshold is a share of expected; spikes are multiples, counts absolute. */
const isDrop = (rule: AlertRule["rule"]) =>
  rule === "orders_drop" ||
  rule === "card_failures" ||
  rule === "visitors_drop" ||
  rule === "pageviews_drop";

/** Memory rules whose threshold is an absolute overflow count. */
const isCount = (rule: AlertRule["rule"]) =>
  rule === "memory_overflow" || rule === "memory_overflow_critical";

function ruleMeta(rule: AlertRule["rule"], t: TFunction) {
  switch (rule) {
    case "orders_drop":
      return {
        label: ruleLabel(rule, t),
        help: t("monitor.alerts.rules.dropHelp"),
        unit: t("monitor.alerts.rules.unitOrders"),
      };
    case "denied_spike":
      return {
        label: ruleLabel(rule, t),
        help: t("monitor.alerts.rules.spikeHelp"),
        unit: t("monitor.alerts.rules.unitDenials"),
      };
    case "cancel_spike":
      return {
        label: ruleLabel(rule, t),
        help: t("monitor.alerts.rules.spikeHelp"),
        unit: t("monitor.alerts.rules.unitCancellations"),
      };
    case "checkout_failures":
      return {
        label: ruleLabel(rule, t),
        help: t("monitor.alerts.rules.spikeHelp"),
        unit: t("monitor.alerts.rules.unitCheckoutFailures"),
      };
    case "card_failures":
      return {
        label: ruleLabel(rule, t),
        help: t("monitor.alerts.rules.cardFailuresHelp"),
        unit: t("monitor.alerts.rules.unitCardCustomers"),
      };
    case "visitors_drop":
      return {
        label: t("monitor.alerts.rules.visitors"),
        help: t("monitor.alerts.rules.visitorsHelp"),
        unit: t("monitor.alerts.rules.unitVisitors"),
      };
    case "pageviews_drop":
      return {
        label: t("monitor.alerts.rules.pageviews"),
        help: t("monitor.alerts.rules.pageviewsHelp"),
        unit: t("monitor.alerts.rules.unitPageviews"),
      };
    case "memory_overflow":
      return {
        label: t("monitor.alerts.rules.memoryOverflow"),
        help: t("monitor.alerts.rules.memoryHelp"),
        unit: t("monitor.alerts.rules.unitRequests"),
      };
    case "memory_overflow_critical":
      return {
        label: t("monitor.alerts.rules.memoryOverflowCritical"),
        help: t("monitor.alerts.rules.memoryHelp"),
        unit: t("monitor.alerts.rules.unitRequests"),
      };
    default: {
      const unhandled: never = rule;
      return unhandled;
    }
  }
}

type Draft = Record<
  AlertRule["rule"],
  { threshold: string; minVolume: string }
>;

const draftOf = (rules: AlertRule[]) =>
  Object.fromEntries(
    rules.map((r) => [
      r.rule,
      { threshold: String(r.threshold), minVolume: String(r.minVolume) },
    ]),
  ) as Draft;

/** A draft value as the tool takes it, or null when it isn't one. */
function parsed(rule: AlertRule, d: Draft[AlertRule["rule"]]) {
  const threshold = Number(d.threshold);
  const minVolume = Number(d.minVolume);
  const ok =
    d.threshold !== "" &&
    d.minVolume !== "" &&
    Number.isFinite(threshold) &&
    Number.isFinite(minVolume) &&
    minVolume >= 0 &&
    (isDrop(rule.rule)
      ? threshold >= 1 && threshold <= 99
      : isCount(rule.rule)
        ? threshold >= 1
        : threshold > 1);
  return ok ? { threshold, minVolume } : null;
}

/**
 * Whether the draft keeps the memory warning below the critical. A rule left
 * blank or invalid is judged by its own field; one the list leaves out (the
 * memory monitor is off) has nothing to check.
 */
export function memoryDraftInOrder(
  rules: AlertRule[],
  draft: Partial<Draft>,
): boolean {
  const thresholdOf = (
    name: "memory_overflow" | "memory_overflow_critical",
  ) => {
    const rule = rules.find((r) => r.rule === name);
    const d = draft[name];
    if (!rule || !d) return null;
    return parsed(rule, d)?.threshold ?? null;
  };
  const warning = thresholdOf("memory_overflow");
  const critical = thresholdOf("memory_overflow_critical");
  if (warning === null || critical === null) return true;
  return memoryThresholdsInOrder({
    memory_overflow: warning,
    memory_overflow_critical: critical,
  });
}

/**
 * Saves the changes one at a time, memory rules in an order where each save
 * keeps the warning below the saved critical (the server checks each save
 * against the other rule as saved).
 */
export function saveInOrder<
  C extends { rule: AlertRule["rule"]; threshold: number },
>(
  changes: C[],
  rules: AlertRule[],
  save: (change: C) => Promise<unknown>,
): Promise<void> {
  const savedOf = (name: "memory_overflow" | "memory_overflow_critical") =>
    rules.find((r) => r.rule === name)?.threshold ?? 0;
  const ordered = memorySaveOrder(changes, {
    memory_overflow: savedOf("memory_overflow"),
    memory_overflow_critical: savedOf("memory_overflow_critical"),
  });
  return ordered.reduce<Promise<void>>(
    (prev, c) => prev.then(() => save(c)).then(() => undefined),
    Promise.resolve(),
  );
}

function RulesForm({
  rules,
  fired,
  saving,
  onSave,
}: {
  rules: AlertRule[];
  /** How many times each rule alerted lately, to weigh a change against. */
  fired: Partial<Record<string, number>>;
  saving: boolean;
  onSave: (
    changes: {
      rule: AlertRule["rule"];
      threshold: number;
      minVolume: number;
    }[],
  ) => void;
}) {
  const t = useT();
  const [draft, setDraft] = useState(() => draftOf(rules));
  const rows = rules.map((rule) => {
    const d = draft[rule.rule];
    const next = parsed(rule, d);
    return {
      rule,
      d,
      next,
      dirty:
        !next ||
        next.threshold !== rule.threshold ||
        next.minVolume !== rule.minVolume,
    };
  });
  const memoryInOrder = memoryDraftInOrder(rules, draft);
  const valid = rows.every((r) => r.next) && memoryInOrder;
  const changes = rows.flatMap((r) =>
    r.dirty && r.next ? [{ rule: r.rule.rule, ...r.next }] : [],
  );
  const atDefaults = rules.every(
    (r) =>
      r.threshold === r.defaults.threshold &&
      r.minVolume === r.defaults.minVolume,
  );
  const set = (
    rule: AlertRule["rule"],
    field: "threshold" | "minVolume",
    value: string,
  ) => setDraft({ ...draft, [rule]: { ...draft[rule], [field]: value } });
  const field = (
    rule: AlertRule,
    key: "threshold" | "minVolume",
    unit: string,
    invalid: boolean,
  ) => {
    const input = (
      <InputGroupInput
        type="number"
        inputMode="decimal"
        min={0}
        aria-invalid={invalid}
        aria-label={`${ruleMeta(rule.rule, t).label}: ${unit}`}
        value={draft[rule.rule][key]}
        onChange={(e) => set(rule.rule, key, e.target.value)}
        className="tabular-nums"
      />
    );
    return key === "threshold" ? (
      <InputGroup size="sm" className="w-full">
        {input}
        <InputGroupAddon className="text-xs">{unit}</InputGroupAddon>
      </InputGroup>
    ) : (
      <span className="flex items-center gap-2">
        <InputGroup size="sm" className="w-20 shrink-0">
          {input}
        </InputGroup>
        <span className="truncate text-sm text-muted-foreground">{unit}</span>
      </span>
    );
  };

  return (
    <div className="surface overflow-hidden">
      {/* Phones stack each rule over its two fields; wider, a three-column table. */}
      <div className="grid grid-cols-[minmax(0,1fr)_minmax(0,1.4fr)] items-center gap-x-3 gap-y-0 sm:gap-x-4 sm:grid-cols-[minmax(0,1fr)_7rem_15rem]">
        <span className="text-meta hidden px-5 pt-3 pb-2 sm:block">
          {t("monitor.alerts.rules.colRule")}
        </span>
        <span className="text-meta hidden pt-3 pb-2 sm:block">
          {t("monitor.alerts.rules.colThreshold")}
        </span>
        <span className="text-meta hidden pt-3 pr-5 pb-2 sm:block">
          {t("monitor.alerts.rules.colMinimum")}
        </span>
        {rows.map(({ rule, d }) => {
          const meta = ruleMeta(rule.rule, t);
          const thresholdUnit = isDrop(rule.rule)
            ? "%"
            : isCount(rule.rule)
              ? t("monitor.alerts.rules.unitOverflows")
              : "×";
          const bad =
            parsed(rule, d) === null || (isCount(rule.rule) && !memoryInOrder);
          return (
            <div key={rule.rule} className="contents">
              <span className="col-span-2 flex min-w-0 flex-col gap-0.5 border-t border-border/70 px-4 pt-3 pb-2 sm:col-span-1 sm:px-5 sm:pb-3">
                <span className="text-sm font-medium text-foreground">
                  {meta.label}
                </span>
                <span className="text-meta">{meta.help}</span>
                <span className="text-meta text-foreground/80">
                  {(fired[rule.rule] ?? 0) === 1
                    ? t("monitor.alerts.rules.firedOne")
                    : t("monitor.alerts.rules.fired", {
                        count: String(fired[rule.rule] ?? 0),
                      })}
                </span>
              </span>
              <span className="flex h-full flex-col items-start justify-end gap-1 sm:justify-start pb-3 pl-4 sm:flex-row sm:items-center sm:border-t sm:border-border/70 sm:py-3 sm:pl-0">
                <span className="text-meta sm:hidden">
                  {t("monitor.alerts.rules.colThreshold")}
                </span>
                {field(rule, "threshold", thresholdUnit, bad)}
              </span>
              <span className="flex h-full min-w-0 flex-col items-start justify-end gap-1 sm:justify-start pr-4 pb-3 sm:flex-row sm:items-center sm:border-t sm:border-border/70 sm:py-3 sm:pr-5">
                <span className="text-meta sm:hidden">
                  {t("monitor.alerts.rules.colMinimum")}
                </span>
                {field(
                  rule,
                  "minVolume",
                  meta.unit,
                  d.minVolume === "" || Number(d.minVolume) < 0,
                )}
              </span>
            </div>
          );
        })}
      </div>
      <div className="flex flex-wrap items-center justify-end gap-2 border-t border-border/70 px-4 py-3 sm:px-5">
        <span className="text-meta mr-auto basis-full sm:basis-auto">
          {memoryInOrder ? (
            t("monitor.alerts.rules.note")
          ) : (
            <span role="alert" className="text-destructive">
              {t("monitor.alerts.rules.memoryOrder")}
            </span>
          )}
        </span>
        {!atDefaults && (
          <Button
            variant="ghost"
            size="sm"
            disabled={saving}
            onClick={() =>
              onSave(rules.map((r) => ({ rule: r.rule, ...r.defaults })))
            }
          >
            {t("monitor.alerts.rules.reset")}
          </Button>
        )}
        <Button
          size="sm"
          disabled={changes.length === 0 || !valid || saving}
          onClick={() => onSave(changes)}
        >
          {t("monitor.alerts.rules.save")}
        </Button>
      </div>
    </div>
  );
}

/** A store or site whose alerts the user can pick. */
function EmailSettings({ orgSlug }: { orgSlug: string }) {
  const t = useT();
  const emails = useAlertEmails(orgSlug);
  if (emails.notInPlan) {
    return (
      <div className="surface px-5 py-4 text-sm text-muted-foreground">
        {t("monitor.alerts.email.notInPlan")}
      </div>
    );
  }
  if (emails.failed) {
    return (
      <div className="surface flex items-center gap-4 px-5 py-4">
        <span className="flex-1 text-sm text-muted-foreground">
          {t("monitor.alerts.email.failed")}
        </span>
        <Button variant="outline" size="sm" onClick={emails.retry}>
          {t("monitor.alerts.email.retry")}
        </Button>
      </div>
    );
  }
  const s = emails.settings;
  if (!s) return <Skeleton className="h-[72px]" />;
  // An older server answers on/off only: the finer choices wait for it.
  const fine = s.onlyCritical !== undefined;
  return (
    <div className="surface flex flex-col divide-y divide-border/70">
      <label className="flex cursor-pointer items-center gap-4 px-5 py-4">
        <span className="flex min-w-0 flex-1 flex-col gap-0.5">
          <span className="text-sm font-medium text-foreground">
            {t("monitor.alerts.email.title")}
          </span>
          <span className="text-meta">{t("monitor.alerts.email.hint")}</span>
        </span>
        <Switch
          checked={s.subscribed}
          disabled={emails.saving}
          onCheckedChange={(subscribed) => emails.set({ subscribed })}
        />
      </label>
      {s.subscribed && (
        <div className="flex flex-col gap-4 px-5 py-4">
          {!fine && (
            <p className="text-meta">{t("monitor.alerts.email.olderServer")}</p>
          )}
          <label className="flex cursor-pointer items-center gap-4">
            <span className="flex min-w-0 flex-1 flex-col gap-0.5">
              <span className="text-sm text-foreground">
                {t("monitor.alerts.email.onlyCritical")}
              </span>
              <span className="text-meta">
                {t("monitor.alerts.email.onlyCriticalHint")}
              </span>
            </span>
            <Switch
              checked={s.onlyCritical ?? false}
              disabled={!fine || emails.saving}
              onCheckedChange={(onlyCritical) => emails.set({ onlyCritical })}
            />
          </label>
        </div>
      )}
    </div>
  );
}

export function AlertsSettings({
  orgSlug,
  fired,
  open,
  onOpenChange,
}: {
  orgSlug: string;
  fired: Partial<Record<string, number>>;
  open: boolean;
  onOpenChange: (open: boolean) => void;
}) {
  const t = useT();
  const rules = useAlertRules(orgSlug);
  return (
    <Sheet open={open} onOpenChange={onOpenChange}>
      <SheetContent
        className="flex w-full flex-col gap-0 overflow-y-auto p-0 sm:max-w-2xl"
        // A threshold focused on open is one keystroke from a change.
        onOpenAutoFocus={(e) => e.preventDefault()}
      >
        <SheetHeader className="border-b border-border px-4 pt-6 pb-5 sm:px-6">
          <SheetTitle>{t("monitor.alerts.settings.title")}</SheetTitle>
          <SheetDescription>
            {t("monitor.alerts.settings.hint")}
          </SheetDescription>
        </SheetHeader>
        <div className="flex flex-col gap-8 px-4 py-6 sm:px-6">
          <section className="flex flex-col gap-3">
            <h3 className="text-sm font-medium text-foreground">
              {t("monitor.alerts.settings.email")}
            </h3>
            <EmailSettings orgSlug={orgSlug} />
          </section>
          <section className="flex flex-col gap-3">
            <div className="flex flex-col gap-0.5">
              <h3 className="text-sm font-medium text-foreground">
                {t("monitor.alerts.rules.title")}
              </h3>
              <p className="text-meta">{t("monitor.alerts.rules.folded")}</p>
            </div>
            {rules.loading ? (
              <Skeleton className="h-40" />
            ) : (
              <RulesForm
                // Saved values reset the draft.
                key={rules.rules
                  .map((r) => `${r.rule}:${r.threshold}:${r.minVolume}`)
                  .join("|")}
                rules={rules.rules}
                fired={fired}
                saving={rules.saving}
                onSave={(changes) =>
                  void saveInOrder(changes, rules.rules, rules.save)
                }
              />
            )}
          </section>
        </div>
      </SheetContent>
    </Sheet>
  );
}
