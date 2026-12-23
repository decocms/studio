/**
 * The deploys themselves, two weeks of them: one lane per project. Deploys of
 * the same day share one dot with their count, a rollout a diamond, so
 * neighbours never pile into overlapping marks. Hover a dot for what shipped,
 * who shipped it and when; click it for the day's whole list.
 */

import { useState } from "react";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle,
} from "@decocms/ui/components/dialog.tsx";
import {
  Tooltip,
  TooltipContent,
  TooltipTrigger,
} from "@decocms/ui/components/tooltip.tsx";
import { cn } from "@decocms/ui/lib/utils.ts";
import { useT } from "@/i18n/use-t.ts";
import { usePreferences } from "@/hooks/use-preferences.ts";
import { MetricCard } from "@/layouts/task-board/analytics-sections";
import type { Deploy } from "./board";

const DAY_MS = 86_400_000;
const DAYS = 14;
// One mark per day, in the middle of the day's column, stays clear of the next one.
const BUCKET_MS = DAY_MS;
const TIP_ROWS = 3;

const startOfDay = (ms: number) => {
  const d = new Date(ms);
  d.setHours(0, 0, 0, 0);
  return d.getTime();
};

interface Group {
  key: string;
  kind: Deploy["kind"];
  /** Where its mark sits inside the day's column. */
  at: number;
  deploys: Deploy[];
}

/** The lane's deploys, one group per day and kind, newest first inside. */
function groupDeploys(deploys: readonly Deploy[], start: number) {
  const groups = new Map<string, Group>();
  for (const deploy of deploys) {
    const bucket = Math.floor((Date.parse(deploy.at) - start) / BUCKET_MS);
    const key = `${deploy.kind}:${bucket}`;
    const group = groups.get(key) ?? {
      key,
      kind: deploy.kind,
      // A rollout sits beside the day's deploys, not on top of them.
      at:
        start +
        bucket * BUCKET_MS +
        BUCKET_MS * (deploy.kind === "rollout" ? 0.8 : 0.5),
      deploys: [],
    };
    group.deploys.push(deploy);
    groups.set(key, group);
  }
  for (const group of groups.values()) {
    group.deploys.sort((a, b) => Date.parse(b.at) - Date.parse(a.at));
  }
  return [...groups.values()];
}

const dayOf = (group: Group, weekday: "short" | "long", language: string) =>
  new Date(group.at).toLocaleDateString(language, {
    weekday,
    day: "numeric",
    month: "short",
  });

const timeOf = (deploy: Deploy, language: string) =>
  new Date(deploy.at).toLocaleTimeString(language, {
    hour: "2-digit",
    minute: "2-digit",
  });

function useGroupName() {
  const t = useT();
  return (group: Group) => {
    const count = group.deploys.length;
    if (group.kind === "rollout") {
      return count > 1
        ? t("monitor.deploys.rollouts", { count })
        : t("monitor.chart.rollout");
    }
    return count > 1
      ? t("monitor.deploys.group", { count })
      : t("monitor.chart.deploy");
  };
}

function Tip({ group, showProject }: { group: Group; showProject: boolean }) {
  const t = useT();
  const [{ language }] = usePreferences();
  const name = useGroupName();
  const shown = group.deploys.slice(0, TIP_ROWS);
  const rest = group.deploys.length - shown.length;
  return (
    <div className="flex max-w-72 flex-col gap-2">
      <span className="text-xs text-muted-foreground">
        {name(group)} · {dayOf(group, "short", language)}
      </span>
      {shown.map((deploy) => (
        <div key={deploy.id} className="flex flex-col gap-0.5">
          <span className="line-clamp-2 text-sm font-medium">
            {deploy.message}
          </span>
          <span className="text-xs text-muted-foreground">
            {timeOf(deploy, language)} · {deploy.author}
            {showProject && ` · ${deploy.projectTitle}`}
          </span>
        </div>
      ))}
      {rest > 0 && (
        <span className="text-xs text-muted-foreground">
          {t("monitor.deploys.more", { count: rest })}
        </span>
      )}
      <span className="text-xs text-muted-foreground">
        {t("monitor.deploys.openDay")}
      </span>
    </div>
  );
}

/** Every deploy of the dot's day, newest first. */
function DayDialog({
  group,
  lane,
  showProject,
  onClose,
}: {
  group: Group;
  lane: string;
  showProject: boolean;
  onClose: () => void;
}) {
  const t = useT();
  const [{ language }] = usePreferences();
  const name = useGroupName();
  return (
    <Dialog open onOpenChange={(open) => !open && onClose()}>
      <DialogContent className="sm:max-w-lg">
        <DialogHeader>
          <DialogTitle>
            {name(group)} · {dayOf(group, "long", language)}
          </DialogTitle>
          <DialogDescription>
            {showProject ? lane : t("monitor.deploys.caption")}
          </DialogDescription>
        </DialogHeader>
        <ul className="-mx-6 max-h-[60vh] divide-y divide-border overflow-y-auto border-y border-border">
          {group.deploys.map((deploy) => (
            <li key={deploy.id} className="flex gap-4 px-6 py-3">
              <span className="w-12 shrink-0 pt-px text-sm text-muted-foreground tabular-nums">
                {timeOf(deploy, language)}
              </span>
              <div className="flex min-w-0 flex-col gap-0.5">
                <span className="text-sm font-medium break-words text-foreground">
                  {deploy.message}
                </span>
                <span className="text-meta">{deploy.author}</span>
              </div>
            </li>
          ))}
        </ul>
      </DialogContent>
    </Dialog>
  );
}

export function DeployTimeline({
  deploys,
  showProject,
}: {
  deploys: readonly Deploy[];
  /** One lane per project at org scope; a single lane inside one. */
  showProject: boolean;
}) {
  const t = useT();
  const [{ language }] = usePreferences();
  const [open, setOpen] = useState<{ group: Group; lane: string } | null>(null);
  // The window ends at first render; a re-render must not slide it.
  const [end] = useState(() => Date.now());
  const start = startOfDay(end) - (DAYS - 1) * DAY_MS;
  const span = end - start;
  const x = (ms: number) => `${((ms - start) / span) * 100}%`;
  const inRange = deploys.filter((d) => Date.parse(d.at) >= start);
  const lanes = showProject
    ? [...new Set(inRange.map((d) => d.projectTitle))]
    : [""];
  const days = Array.from({ length: DAYS }, (_, i) => start + i * DAY_MS);
  const grid = (
    <>
      {days.map((day) => {
        const weekend = [0, 6].includes(new Date(day).getDay());
        return (
          <span
            key={day}
            aria-hidden
            className={cn(
              "absolute inset-y-0 border-l border-dashed border-border/60",
              weekend && "bg-muted/40",
            )}
            style={{ left: x(day), width: `${(DAY_MS / span) * 100}%` }}
          />
        );
      })}
    </>
  );

  return (
    <MetricCard
      title={t("monitor.deploys.history")}
      value={inRange.length}
      aside={
        <ul className="flex flex-wrap justify-end gap-x-3 gap-y-1">
          <li className="text-meta flex items-center gap-1.5">
            <span className="size-2 rounded-full bg-chart-1" />
            {t("monitor.chart.deploy")}
          </li>
          <li className="text-meta flex items-center gap-1.5">
            <span className="size-2 rotate-45 rounded-[1px] bg-foreground" />
            {t("monitor.chart.rollout")}
          </li>
        </ul>
      }
    >
      {/* Two weeks don't fit a narrow card: the days scroll, the project stays.
          On a phone each day keeps room for a two-digit count, and the project's
          box reaches the card's edge so no mark shows beside it. */}
      <div className="-mx-4 overflow-x-auto">
        <div className="flex min-w-[520px] flex-col pr-4 max-sm:min-w-[760px]">
          {lanes.map((lane) => (
            <div
              key={lane}
              className="flex h-10 items-center border-b border-border/50 pl-4"
            >
              {showProject && (
                <span className="sticky left-0 z-10 -ml-4 flex h-full w-40 shrink-0 items-center truncate bg-card pr-3 pl-4 text-sm text-muted-foreground">
                  {lane}
                </span>
              )}
              <div className="relative h-full flex-1">
                {grid}
                {groupDeploys(
                  inRange.filter(
                    (d) => !showProject || d.projectTitle === lane,
                  ),
                  start,
                ).map((group) => {
                  const count = group.deploys.length;
                  return (
                    <Tooltip key={group.key}>
                      <TooltipTrigger asChild>
                        <button
                          type="button"
                          aria-label={
                            count > 1
                              ? t("monitor.deploys.group", { count })
                              : group.deploys[0]?.message
                          }
                          className={cn(
                            "focus-ring absolute top-1/2 flex cursor-pointer -translate-x-1/2 -translate-y-1/2 items-center justify-center border-2 border-background transition-transform hover:scale-125",
                            group.kind === "rollout"
                              ? "size-3 rotate-45 rounded-[2px] bg-foreground"
                              : count > 1
                                ? "h-4 min-w-4 rounded-full bg-chart-1 px-1 text-[10px] leading-none font-medium text-background tabular-nums"
                                : "size-3 rounded-full bg-chart-1",
                          )}
                          style={{ left: x(group.at) }}
                          onClick={() => setOpen({ group, lane })}
                        >
                          {group.kind !== "rollout" && count > 1 ? count : null}
                        </button>
                      </TooltipTrigger>
                      <TooltipContent>
                        <Tip group={group} showProject={showProject} />
                      </TooltipContent>
                    </Tooltip>
                  );
                })}
              </div>
            </div>
          ))}
          <div className="flex h-6 items-end pl-4">
            {showProject && (
              <span className="sticky left-0 z-10 -ml-4 h-full w-40 shrink-0 bg-card" />
            )}
            <div className="relative h-full flex-1">
              {days.map((day, i) =>
                i % 2 === 0 || days.length <= 7 ? (
                  <span
                    key={day}
                    className="text-meta absolute bottom-0 -translate-x-1/2 whitespace-nowrap"
                    style={{ left: x(day + DAY_MS / 2) }}
                  >
                    {new Date(day).toLocaleDateString(language, {
                      day: "numeric",
                      month: "numeric",
                    })}
                  </span>
                ) : null,
              )}
            </div>
          </div>
        </div>
      </div>
      {open && (
        <DayDialog
          group={open.group}
          lane={open.lane}
          showProject={showProject}
          onClose={() => setOpen(null)}
        />
      )}
    </MetricCard>
  );
}
