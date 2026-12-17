/** The org's full analysis, one step in from the Overview: the day's brief,
 *  what asks for you and how the agents are doing. */

import { Suspense, useState } from "react";
import { Button } from "@decocms/ui/components/button.tsx";
import { Spinner } from "@decocms/ui/components/spinner.tsx";
import {
  ToggleGroup,
  ToggleGroupItem,
} from "@decocms/ui/components/toggle-group.tsx";
import { ArrowLeft, Maximize01 } from "@untitledui/icons";
import { DAILY_BRIEF_VOLUME } from "@decocms/shared/daily-brief";
import { IconButton } from "@decocms/ui/components/icon-button.tsx";
import { FilePreview } from "@/components/file-preview";
import { tasksNeedingMe } from "@/components/org-home/daily-pulse";
import { ForYou, Metrics } from "@/components/org-home/home-overview";
import { useOrgTasksSuspense } from "@/components/org-home/use-org-tasks";
import { useInboxFeed } from "@/hooks/use-inbox-feed";
import { useOrgFsDownloadUrl } from "@/hooks/use-org-fs";
import { scopableProjects } from "@/hooks/use-project-scope";
import { useT } from "@/i18n/use-t.ts";
import { LibraryPreviewDialog } from "@/layouts/library/preview-dialog";
import { authClient } from "@/lib/auth-client";
import { buildProjectIndex } from "@/lib/project-index";
import { useProjectContext, useVirtualMCPs } from "@/sdk";
import type { BriefScope } from "./daily-brief";
import { useBriefDate, useDailyBriefs } from "./use-daily-briefs";

function DailyBrief() {
  const t = useT();
  const briefs = useDailyBriefs();
  const briefDate = useBriefDate();
  const readUrl = useOrgFsDownloadUrl(DAILY_BRIEF_VOLUME);
  const [scope, setScope] = useState<BriefScope | null>(null);
  const [fullscreen, setFullscreen] = useState(false);
  const brief = briefs.find((b) => b.scope === scope) ?? briefs[0];
  if (!brief) return null;

  return (
    <section className="surface flex flex-col overflow-hidden">
      <div className="flex min-h-12 flex-wrap items-center justify-between gap-x-3 gap-y-2 border-b border-border px-4 py-2">
        <h2 className="flex min-w-0 flex-col text-sm font-medium text-foreground sm:flex-row sm:items-baseline sm:gap-2">
          {t("monitor.brief.title")}
          <span className="text-xs font-normal text-muted-foreground">
            {briefDate(brief)}
          </span>
        </h2>
        <div className="flex shrink-0 items-center gap-2">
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
          <IconButton
            label={t("monitor.brief.fullscreen")}
            onClick={() => setFullscreen(true)}
          >
            <Maximize01 size={14} />
          </IconButton>
        </div>
      </div>
      <div className="h-[32rem]">
        <FilePreview
          file={{
            key: brief.path,
            filename: brief.filename,
            size: brief.size,
            downloadUrl: readUrl(brief.path),
          }}
        />
      </div>
      {fullscreen && (
        <LibraryPreviewDialog
          previewPath={`${DAILY_BRIEF_VOLUME}/${brief.path}`}
          onClose={() => setFullscreen(false)}
          showSeeInLibrary
        />
      )}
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
      <ForYou
        waiting={tasksNeedingMe(tasks, session?.user?.id)}
        tasks={tasks}
        mentions={inbox.updates}
        index={buildProjectIndex(scopableProjects(all))}
        orgSlug={org.slug}
      />
      <section className="flex flex-col gap-2">
        <h2 className="flex h-8 items-center text-sm font-medium text-foreground">
          {t("monitor.analysis.agents")}
        </h2>
        <Metrics tasks={tasks} />
      </section>
    </>
  );
}

export function FullAnalysis({ onBack }: { onBack: () => void }) {
  const t = useT();
  return (
    <div className="mx-auto flex w-full max-w-[1200px] flex-col gap-6 px-4 pt-6 pb-10 md:px-10">
      <div className="flex items-center gap-2">
        <Button
          variant="ghost"
          size="icon-sm"
          aria-label={t("monitor.analysis.back")}
          onClick={onBack}
        >
          <ArrowLeft size={16} />
        </Button>
        <h1 className="text-lg font-medium text-foreground">
          {t("monitor.analysis.title")}
        </h1>
      </div>
      <DailyBrief />
      <Suspense
        fallback={
          <div className="flex h-72 items-center justify-center">
            <Spinner className="size-5 text-muted-foreground" />
          </div>
        }
      >
        <OrgWork />
      </Suspense>
    </div>
  );
}
