import { cn } from "@decocms/ui/lib/utils.ts";
import { useT } from "@/i18n/use-t.ts";
import type { ScheduleStatus, VariantSchedule } from "./variant-schedule";

const DOT_CLASS: Record<ScheduleStatus, string> = {
  live: "bg-success",
  upcoming: "bg-warning",
  ended: "bg-muted-foreground",
};

export function ScheduleStatusDot({ status }: { status: ScheduleStatus }) {
  return (
    <span
      aria-hidden
      className={cn(
        "inline-block size-1.5 shrink-0 rounded-full",
        DOT_CLASS[status],
      )}
    />
  );
}

export function useScheduleStatusLabel(): (status: ScheduleStatus) => string {
  const t = useT();
  return (status) =>
    status === "live"
      ? t("sectionsEditor.variantSchedule.live")
      : status === "upcoming"
        ? t("sectionsEditor.variantSchedule.upcoming")
        : t("sectionsEditor.variantSchedule.ended");
}

/** A dated variant's second line: its status and its whole dates, unclipped. */
export function VariantScheduleDetails({
  schedule,
  className,
}: {
  schedule: VariantSchedule;
  className?: string;
}) {
  const statusLabel = useScheduleStatusLabel();
  return (
    <span
      className={cn(
        "flex items-start gap-1.5 text-xs font-normal text-muted-foreground",
        className,
      )}
    >
      <span className="mt-1.5">
        <ScheduleStatusDot status={schedule.status} />
      </span>
      <span className="min-w-0 break-words">
        <span
          className={cn(
            schedule.status === "live" && "font-medium text-success",
          )}
        >
          {statusLabel(schedule.status)}
        </span>
        {schedule.dates && <> · {schedule.dates}</>}
      </span>
    </span>
  );
}
