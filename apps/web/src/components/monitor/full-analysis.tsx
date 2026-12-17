/** The org's full analysis, one step in from the Overview: the day's brief,
 *  what asks for you and how the agents are doing. */

import { Suspense, useState, useSyncExternalStore } from "react";
import interUrl from "@decocms/ui/assets/fonts/InterVariable.woff2?url";
import { Skeleton } from "@decocms/ui/components/skeleton.tsx";
import { Spinner } from "@decocms/ui/components/spinner.tsx";
import {
  ToggleGroup,
  ToggleGroupItem,
} from "@decocms/ui/components/toggle-group.tsx";
import { cn } from "@decocms/ui/lib/utils.ts";
import { DAILY_BRIEF_VOLUME } from "@decocms/shared/daily-brief";
import { tasksNeedingMe } from "@/components/org-home/daily-pulse";
import { ForYou, Metrics } from "@/components/org-home/home-overview";
import { useOrgTasksSuspense } from "@/components/org-home/use-org-tasks";
import { useInboxFeed } from "@/hooks/use-inbox-feed";
import { useFileText, useOrgFsDownloadUrl } from "@/hooks/use-org-fs";
import { scopableProjects } from "@/hooks/use-project-scope";
import { useT } from "@/i18n/use-t.ts";
import { authClient } from "@/lib/auth-client";
import { buildProjectIndex } from "@/lib/project-index";
import { useProjectContext, useVirtualMCPs } from "@/sdk";
import { briefDocument, fitBrief } from "./brief-document";
import { leaveHeight, settleIn } from "./card-takeover";
import type { BriefScope, ShownBrief } from "./daily-brief";
import { DexCard, OverviewLink } from "./dex-card";
import type { Said } from "./sales-status";
import { useBriefDate, useDailyBriefs } from "./use-daily-briefs";

function watchTheme(onChange: () => void) {
  const observer = new MutationObserver(onChange);
  observer.observe(document.documentElement, { attributeFilter: ["class"] });
  return () => observer.disconnect();
}
const isDark = () => document.documentElement.classList.contains("dark");

/** Fits the brief on every load; a theme change loads it again. */
function attachBrief(frame: HTMLIFrameElement | null) {
  if (!frame) return;
  let stop = () => {};
  const onLoad = () => {
    stop();
    stop = fitBrief(frame);
  };
  frame.addEventListener("load", onLoad);
  return () => {
    frame.removeEventListener("load", onLoad);
    stop();
  };
}

/** The brief as part of the page: no box, no scroll of its own. */
function BriefText({ url, title }: { url: string; title: string }) {
  const t = useT();
  const { data: html, isPending } = useFileText(url);
  const dark = useSyncExternalStore(watchTheme, isDark);
  if (isPending) return <Skeleton className="h-96" />;
  if (!html) {
    return (
      <p className="text-sm text-muted-foreground">
        {t("monitor.brief.unreadable")}
      </p>
    );
  }
  return (
    <iframe
      title={title}
      srcDoc={briefDocument(html, {
        dark,
        fontUrl: new URL(interUrl, window.location.href).href,
      })}
      // An agent wrote this page. No `allow-scripts`, so nothing in it runs;
      // same-origin is only for the app to read its height and color it.
      sandbox="allow-same-origin allow-popups allow-popups-to-escape-sandbox"
      ref={attachBrief}
      className="block h-96 w-full"
    />
  );
}

function DailyBrief({ briefs }: { briefs: readonly ShownBrief[] }) {
  const t = useT();
  const briefDate = useBriefDate();
  const readUrl = useOrgFsDownloadUrl(DAILY_BRIEF_VOLUME);
  const [scope, setScope] = useState<BriefScope | null>(null);
  const brief = briefs.find((b) => b.scope === scope) ?? briefs[0];
  if (!brief) return null;

  return (
    <section className="flex min-w-0 flex-col gap-4">
      <div className="flex min-h-8 flex-wrap items-center justify-between gap-x-3 gap-y-2">
        <h2 className="flex flex-wrap items-baseline gap-x-2 text-sm font-medium text-foreground">
          {t("monitor.brief.title")}
          <span className="text-xs font-normal text-muted-foreground">
            {briefDate(brief)}
          </span>
        </h2>
        {briefs.length > 1 && (
          <ToggleGroup
            type="single"
            variant="segmented"
            size="sm"
            value={brief.scope}
            onValueChange={(next) => {
              if (next === "personal" || next === "org") setScope(next);
            }}
          >
            <ToggleGroupItem value="personal" className="px-2.5 text-xs">
              {t("monitor.brief.personal")}
            </ToggleGroupItem>
            <ToggleGroupItem value="org" className="px-2.5 text-xs">
              {t("monitor.brief.org")}
            </ToggleGroupItem>
          </ToggleGroup>
        )}
      </div>
      <BriefText
        key={brief.path}
        url={readUrl(brief.path)}
        title={t("monitor.brief.title")}
      />
    </section>
  );
}

function OrgWork() {
  const t = useT();
  const { org } = useProjectContext();
  const { data: session } = authClient.useSession();
  const all = useVirtualMCPs({ pageSize: 1000 });
  const tasks = useOrgTasksSuspense();
  const inbox = useInboxFeed();

  return (
    <>
      <section className="flex flex-col gap-2">
        <h2 className="flex h-8 items-center text-sm font-medium text-foreground">
          {t("monitor.analysis.agents")}
        </h2>
        <Metrics tasks={tasks} />
      </section>
      <ForYou
        waiting={tasksNeedingMe(tasks, session?.user?.id)}
        tasks={tasks}
        mentions={inbox.updates}
        index={buildProjectIndex(scopableProjects(all))}
        orgSlug={org.slug}
      />
    </>
  );
}

/** Reads the brief ahead, while the card is still opening. */
export function WarmAnalysis() {
  const { briefs } = useDailyBriefs();
  const readUrl = useOrgFsDownloadUrl(DAILY_BRIEF_VOLUME);
  useFileText(briefs[0] ? readUrl(briefs[0].path) : "");
  return null;
}

export function FullAnalysis({
  line,
  onBack,
}: {
  line: Said[] | "loading" | null;
  onBack: () => void;
}) {
  const t = useT();
  const { briefs, settled } = useDailyBriefs();
  const loading = (
    <div className="flex h-72 items-center justify-center">
      <Spinner className="size-5 text-muted-foreground" />
    </div>
  );
  return (
    // The Overview's own width, gutters and top, so the card stays put.
    <div className="mx-auto flex min-h-0 w-full max-w-[1200px] flex-1 flex-col px-4 pt-6 pb-6 md:px-10">
      <DexCard
        ref={leaveHeight}
        fill
        line={line}
        link={<OverviewLink onClick={onBack} />}
      >
        {/* By its own width, not the window's: the chat can sit beside it. */}
        <div ref={settleIn} className="@container flex flex-col gap-6 pt-2">
          <h1 className="text-lg font-medium text-foreground">
            {t("monitor.analysis.title")}
          </h1>
          {!settled ? (
            loading
          ) : (
            <div
              className={cn(
                "grid items-start gap-x-8 gap-y-8",
                briefs.length > 0 && "@4xl:grid-cols-[minmax(0,1fr)_20rem]",
              )}
            >
              <DailyBrief briefs={briefs} />
              <div className="flex min-w-0 flex-col gap-6">
                <Suspense fallback={loading}>
                  <OrgWork />
                </Suspense>
              </div>
            </div>
          )}
        </div>
      </DexCard>
    </div>
  );
}
