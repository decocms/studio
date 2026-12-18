import { cn } from "@decocms/ui/lib/utils.ts";
import {
  EXPERIMENT_STATUS_DOT,
  experimentStatusLabel,
} from "@/components/experiments/experiment-status-pill";
import { useT } from "@/i18n/use-t.ts";
import type { ScheduleStatus, VariantSchedule } from "./variant-schedule";

const DOT_CLASS: Record<ScheduleStatus, string> = {
  live: "bg-success",
  upcoming: "bg-warning",
  ended: "bg-muted-foreground",
  overridden: "",
};

/** Covered by a running variant above: it shows no status of its own. */
const isOverridden = (schedule: VariantSchedule): boolean =>
  schedule.kind === "dated" && schedule.status === "overridden";

/** A test's dot is the Experiments app's, so the two read the same. */
const dotClass = (schedule: VariantSchedule): string =>
  schedule.kind === "experiment"
    ? EXPERIMENT_STATUS_DOT[schedule.status]
    : DOT_CLASS[schedule.status];

/** Whether the variant shows to visitors now (some or all of them). */
const isLive = (schedule: VariantSchedule): boolean =>
  schedule.kind === "experiment"
    ? schedule.status !== "off"
    : schedule.status === "live";

export function ScheduleStatusDot({ schedule }: { schedule: VariantSchedule }) {
  if (isOverridden(schedule)) return null;
  return (
    <span
      aria-hidden
      className={cn(
        "inline-block size-1.5 shrink-0 rounded-full",
        dotClass(schedule),
      )}
    />
  );
}

/** A variant's status label; null for one covered by a variant above. */
export function useScheduleStatusLabel(): (
  schedule: VariantSchedule,
) => string | null {
  const t = useT();
  return (schedule) => {
    if (schedule.kind === "experiment") {
      return experimentStatusLabel(t, schedule.status);
    }
    return schedule.status === "live"
      ? t("sectionsEditor.variantSchedule.live")
      : schedule.status === "upcoming"
        ? t("sectionsEditor.variantSchedule.upcoming")
        : schedule.status === "overridden"
          ? null
          : t("sectionsEditor.variantSchedule.ended");
  };
}

/**
 * A scheduled variant's name as the editor shows it: a campaign by its name;
 * a test with "A/B test:" before it, since its name alone (often a code like
 * `pdp_similar_products`) doesn't say it is one. Null for a date rule, whose
 * own label already is its dates.
 */
export function useScheduleTitle(): (
  schedule: VariantSchedule,
) => string | null {
  const t = useT();
  return (schedule) =>
    schedule.kind === "experiment"
      ? t("sectionsEditor.formatMatcher.experimentNamed", {
          name: schedule.name,
        })
      : schedule.name;
}

/**
 * What follows the status: a campaign's whole dates, or a running test's
 * share. A date rule's own label already is its dates; "Off" and "Everyone"
 * already say the share.
 */
function scheduleDetail(
  schedule: VariantSchedule,
  t: ReturnType<typeof useT>,
): string | null {
  if (schedule.kind === "experiment") {
    return schedule.status === "running"
      ? t("sectionsEditor.variantSchedule.shareOfVisitors", {
          share: String(schedule.share),
        })
      : null;
  }
  return schedule.name !== null ? schedule.dates : null;
}

/**
 * A dated variant's or A/B test's second line: its status and, for a
 * campaign, its whole dates, unclipped; for a running test, its share.
 */
export function VariantScheduleDetails({
  schedule,
  className,
}: {
  schedule: VariantSchedule;
  className?: string;
}) {
  const t = useT();
  const statusLabel = useScheduleStatusLabel();
  const detail = scheduleDetail(schedule, t);
  if (isOverridden(schedule)) {
    // No status: only a campaign's dates, as a plain second line.
    return detail ? (
      <span
        className={cn(
          "min-w-0 break-words text-xs leading-4 font-normal text-muted-foreground",
          className,
        )}
      >
        {detail}
      </span>
    ) : null;
  }
  return (
    <span
      className={cn(
        "flex items-start gap-1.5 text-xs font-normal text-muted-foreground",
        className,
      )}
    >
      {/* As tall as the first line, so the dot sits on its middle. */}
      <span className="flex h-4 shrink-0 items-center">
        <ScheduleStatusDot schedule={schedule} />
      </span>
      <span className="min-w-0 break-words leading-4">
        <span className={cn(isLive(schedule) && "font-medium text-success")}>
          {statusLabel(schedule)}
        </span>
        {detail && <> · {detail}</>}
      </span>
    </span>
  );
}
