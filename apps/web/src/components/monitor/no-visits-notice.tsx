import { Button } from "@decocms/ui/components/button.tsx";
import { FeedbackIllustration } from "@/components/feedback-illustration";
import { useAskInChat } from "@/hooks/use-ask-in-chat";
import { useT } from "@/i18n/use-t.ts";
import { NoticeSteps, SkeletonNotice } from "./skeleton-notice";

/**
 * A site registered for analytics that counted no visit in the range: zeros
 * would read as an empty store, when the counter is almost always missing from
 * the site's code or the site lives on another domain.
 */
export function NoVisitsNotice({
  site,
  onConfigure,
}: {
  site: string;
  /** Opens the site's analytics settings, where its domains are. */
  onConfigure?: () => void;
}) {
  const t = useT();
  const ask = useAskInChat();
  return (
    <SkeletonNotice
      shape="performance"
      wide
      illustration={
        <FeedbackIllustration kind="noVisits" className="max-w-none" />
      }
      title={t("monitor.noVisits.title")}
      description={t("monitor.noVisits.description")}
      action={
        <div className="flex w-full flex-col gap-3">
          <NoticeSteps
            steps={[
              t("monitor.noVisits.step1"),
              t("monitor.noVisits.step2"),
              t("monitor.noVisits.step3"),
            ]}
          />
          <div className="flex flex-wrap justify-center gap-2">
            <Button
              size="sm"
              onClick={() => ask(t("monitor.noVisits.prompt", { site }))}
            >
              {t("monitor.noVisits.install")}
            </Button>
            {onConfigure && (
              <Button size="sm" variant="outline" onClick={onConfigure}>
                {t("monitor.noVisits.configure")}
              </Button>
            )}
          </div>
        </div>
      }
    />
  );
}
