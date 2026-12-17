import {
  briefDay,
  DAILY_BRIEF_VOLUME,
  ORG_BRIEF_DIR,
  personalBriefDir,
} from "@decocms/shared/daily-brief";
import { useOrgFsList } from "@/hooks/use-org-fs";
import { usePreferences } from "@/hooks/use-preferences";
import { useT } from "@/i18n/use-t.ts";
import { authClient } from "@/lib/auth-client";
import { briefsToShow, type ShownBrief } from "./daily-brief";

/** The latest briefs, HTML files an automation writes to the org filesystem.
 *  Empty until one exists. */
export function useDailyBriefs(): ShownBrief[] {
  const { data: session } = authClient.useSession();
  const userId = session?.user?.id;
  const org = useOrgFsList(DAILY_BRIEF_VOLUME, ORG_BRIEF_DIR);
  const personal = useOrgFsList(
    DAILY_BRIEF_VOLUME,
    personalBriefDir(userId ?? ""),
    { enabled: !!userId },
  );
  return briefsToShow({
    userId,
    personal: personal.data ?? [],
    org: org.data ?? [],
    today: briefDay(new Date()),
  });
}

/** "Today · Thursday, December 17". */
export function useBriefDate(): (brief: ShownBrief) => string {
  const t = useT();
  const [preferences] = usePreferences();
  return ({ ageDays, day }) => {
    const age =
      ageDays === 0
        ? t("monitor.brief.today")
        : ageDays === 1
          ? t("monitor.brief.yesterday")
          : t("monitor.brief.daysAgo", { count: ageDays });
    /** Noon UTC keeps the calendar day in every time zone. */
    const date = new Date(`${day}T12:00:00Z`).toLocaleDateString(
      preferences.language,
      { weekday: "long", day: "numeric", month: "long", timeZone: "UTC" },
    );
    return `${age} · ${date}`;
  };
}
