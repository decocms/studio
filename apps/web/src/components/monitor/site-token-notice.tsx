import { Link } from "@tanstack/react-router";
import { Button } from "@decocms/ui/components/button.tsx";
import { FeedbackIllustration } from "@/components/feedback-illustration";
import { useT } from "@/i18n/use-t.ts";
import { useProjectContext } from "@/sdk";
import {
  NoticeSteps,
  type SkeletonShape,
  SkeletonNotice,
} from "./skeleton-notice";

/**
 * A v8 site that has sent nothing: without a site token it can't, so zeros
 * would read as a quiet site. Says what's missing and how to set it up.
 */
export function SiteTokenNotice({
  shape,
  projectId,
}: {
  shape: SkeletonShape;
  projectId: string;
}) {
  const t = useT();
  const { org } = useProjectContext();
  const steps = [
    t("monitor.siteToken.step1"),
    t("monitor.siteToken.step2"),
    t("monitor.siteToken.step3"),
  ];
  return (
    <SkeletonNotice
      shape={shape}
      wide
      illustration={
        <FeedbackIllustration kind="noSiteToken" className="max-w-none" />
      }
      title={t("monitor.siteToken.title")}
      description={t("monitor.siteToken.description")}
      action={
        <div className="flex w-full flex-col gap-3">
          <NoticeSteps steps={steps} />
          <Button asChild size="sm" className="self-center">
            <Link
              to="/$org/projects/$agentId/settings"
              params={{ org: org.slug, agentId: projectId }}
              search={{ section: "site" }}
            >
              {t("monitor.siteToken.open")}
            </Link>
          </Button>
        </div>
      }
    />
  );
}
