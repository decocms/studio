import { Link } from "@tanstack/react-router";
import { ArrowUpRight, RefreshCw01, Settings01 } from "@untitledui/icons";
import { Button } from "@decocms/ui/components/button.tsx";
import { FeedbackIllustration } from "@/components/feedback-illustration";
import { usePreferences } from "@/hooks/use-preferences.ts";
import { useT } from "@/i18n/use-t.ts";
import { buildScheduleMeetingUrl } from "@/routes/reports-onboarding/schedule-meeting";
import { useProjectContext } from "@/sdk";
import { SkeletonNotice } from "./skeleton-notice";

/** Opens the project's site settings, where its deco site is linked. */
export function LinkSiteButton({ projectId }: { projectId: string }) {
  const t = useT();
  const { org } = useProjectContext();
  return (
    <Button asChild variant="outline" size="sm">
      <Link
        to="/$org/projects/$agentId/settings"
        params={{ org: org.slug, agentId: projectId }}
        search={{ section: "site" }}
      >
        <Settings01 size={14} />
        {t("monitor.notice.linkSite")}
      </Link>
    </Button>
  );
}

/** For what only deco can turn on: the same booking page the rest of Studio uses. */
export function ContactDecoButton() {
  const t = useT();
  const [preferences] = usePreferences();
  return (
    <Button asChild variant="outline" size="sm">
      <a
        href={buildScheduleMeetingUrl({ locale: preferences.language })}
        target="_blank"
        rel="noreferrer"
      >
        {t("monitor.notice.contactDeco")}
        <ArrowUpRight size={14} />
      </a>
    </Button>
  );
}

export function RetryButton({ onRetry }: { onRetry: () => void }) {
  const t = useT();
  return (
    <Button variant="outline" size="sm" onClick={onRetry}>
      <RefreshCw01 size={14} />
      {t("monitor.read.retry")}
    </Button>
  );
}

/** A project with no deco site linked: nothing to read until it gets one. */
export function NoSite({ projectId }: { projectId: string }) {
  const t = useT();
  return (
    <SkeletonNotice
      shape="page"
      illustration={<FeedbackIllustration kind="noSite" />}
      title={t("mainPanelTabs.cdnTab.noSiteTitle")}
      description={t("monitor.read.noSite.description")}
      action={<LinkSiteButton projectId={projectId} />}
    />
  );
}
