/** The day's brief, one line that opens it: an HTML file an automation writes
 *  to the org filesystem. Renders nothing until one exists. */

import { useState } from "react";
import { Button } from "@decocms/ui/components/button.tsx";
import { File02 } from "@untitledui/icons";
import {
  briefDay,
  DAILY_BRIEF_VOLUME,
  ORG_BRIEF_DIR,
  personalBriefDir,
} from "@decocms/shared/daily-brief";
import { usePreferences } from "@/hooks/use-preferences";
import { useOrgFsList } from "@/hooks/use-org-fs";
import { useT, type TFunction } from "@/i18n/use-t.ts";
import { LibraryPreviewDialog } from "@/layouts/library/preview-dialog";
import { authClient } from "@/lib/auth-client";
import { briefsToShow, type ShownBrief } from "./daily-brief";

function ageLabel(t: TFunction, ageDays: number): string {
  if (ageDays === 0) return t("monitor.brief.today");
  if (ageDays === 1) return t("monitor.brief.yesterday");
  return t("monitor.brief.daysAgo", { count: ageDays });
}

function dayLabel(locale: string, day: string): string {
  /** Noon UTC keeps the calendar day in every time zone. */
  return new Date(`${day}T12:00:00Z`).toLocaleDateString(locale, {
    weekday: "long",
    day: "numeric",
    month: "long",
    timeZone: "UTC",
  });
}

export function DailyBriefRow() {
  const t = useT();
  const [preferences] = usePreferences();
  const { data: session } = authClient.useSession();
  const userId = session?.user?.id;
  const org = useOrgFsList(DAILY_BRIEF_VOLUME, ORG_BRIEF_DIR);
  const personal = useOrgFsList(
    DAILY_BRIEF_VOLUME,
    personalBriefDir(userId ?? ""),
    { enabled: !!userId },
  );
  const [openPath, setOpenPath] = useState<string | null>(null);

  const briefs = briefsToShow({
    userId,
    personal: personal.data ?? [],
    org: org.data ?? [],
    today: briefDay(new Date()),
  });
  const [latest] = briefs;
  if (!latest) return null;

  const openLabel = (brief: ShownBrief) => {
    if (briefs.length === 1) return t("monitor.brief.open");
    return brief.scope === "personal"
      ? t("monitor.brief.personal")
      : t("monitor.brief.org");
  };

  return (
    <section className="surface flex flex-wrap items-center gap-x-3 gap-y-2 px-4 py-3">
      <File02 size={16} className="shrink-0 text-muted-foreground" />
      <h2 className="flex min-w-0 flex-1 basis-40 flex-col text-sm font-medium text-foreground sm:flex-row sm:items-baseline sm:gap-2">
        {t("monitor.brief.title")}
        <span className="truncate text-xs font-normal text-muted-foreground">
          {ageLabel(t, latest.ageDays)} ·{" "}
          {dayLabel(preferences.language, latest.day)}
        </span>
      </h2>
      <div className="flex shrink-0 items-center gap-2">
        {briefs.map((brief) => (
          <Button
            key={brief.scope}
            variant="outline"
            size="sm"
            onClick={() => setOpenPath(brief.path)}
          >
            {openLabel(brief)}
          </Button>
        ))}
      </div>
      {openPath && (
        <LibraryPreviewDialog
          previewPath={`${DAILY_BRIEF_VOLUME}/${openPath}`}
          onClose={() => setOpenPath(null)}
          showSeeInLibrary
        />
      )}
    </section>
  );
}
