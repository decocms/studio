/** Why a site's Monitor read failed, said in words instead of the raw API error. */

import type { ReactNode } from "react";
import { EmptyState } from "@decocms/ui/components/empty-state.tsx";
import { FeedbackIllustration } from "@/components/feedback-illustration";
import { useT, type TFunction } from "@/i18n/use-t.ts";
import { isNotConfigured } from "@/layouts/main-panel-tabs/analytics-tab";
import { ContactDecoButton, LinkSiteButton } from "./notice-actions";
import { type SkeletonShape, SkeletonNotice } from "./skeleton-notice";

export type ReadProblem = "plan" | "no-site" | "not-configured" | "failed";

/**
 * The site routes answer 404 for a slug the org doesn't own and 403 for a plan
 * without monitoring (`requireOwnedSite`); neither is an outage.
 */
export function readProblem(error: Error): ReadProblem {
  const status =
    "status" in error && typeof error.status === "number" ? error.status : null;
  if (status === 403) return "plan";
  if (status === 404) return "no-site";
  if (isNotConfigured(error)) return "not-configured";
  return "failed";
}

/** A few words for a table cell. */
export function readProblemShort(problem: ReadProblem, t: TFunction): string {
  switch (problem) {
    case "plan":
      return t("monitor.read.plan.short");
    case "no-site":
      return t("monitor.read.noSite.short");
    case "not-configured":
      return t("monitor.read.notConfigured.title");
    case "failed":
      return t("monitor.read.failed.short");
    default: {
      const unhandled: never = problem;
      return unhandled;
    }
  }
}

/** The whole-screen state; only a real failure shows the error itself. */
export function ReadProblemState({
  error,
  icon,
  shape,
  failedTitle,
  onRetry,
  projectId,
}: {
  error: Error;
  icon: ReactNode;
  /** The screen under the message. */
  shape: SkeletonShape;
  /** The screen's own "couldn't load" title. */
  failedTitle: string;
  /** Read again; offered only for a real failure, the one a retry can fix. */
  onRetry?: () => void;
  /** The project read, when there is one: a missing site is linked in its settings. */
  projectId?: string;
}) {
  const t = useT();
  const problem = readProblem(error);
  switch (problem) {
    case "plan":
      return (
        <SkeletonNotice
          shape={shape}
          illustration={<FeedbackIllustration kind="monitoringNotInPlan" />}
          title={t("monitor.read.plan.title")}
          description={t("monitor.read.plan.description")}
          action={<ContactDecoButton />}
        />
      );
    case "no-site":
      return (
        <SkeletonNotice
          shape={shape}
          illustration={<FeedbackIllustration kind="noSite" />}
          title={t("mainPanelTabs.cdnTab.noSiteTitle")}
          description={t("monitor.read.noSite.description")}
          action={
            projectId ? <LinkSiteButton projectId={projectId} /> : undefined
          }
        />
      );
    case "not-configured":
      return (
        <SkeletonNotice
          shape={shape}
          illustration={<FeedbackIllustration kind="monitoringNotConfigured" />}
          title={t("monitor.read.notConfigured.title")}
          description={t("monitor.read.notConfigured.description")}
        />
      );
    case "failed":
      return (
        <EmptyState
          icon={icon}
          tone="error"
          title={failedTitle}
          description={t("monitor.read.failed.description")}
          buttonProps={
            onRetry
              ? {
                  variant: "outline",
                  children: t("monitor.read.retry"),
                  onClick: onRetry,
                }
              : undefined
          }
        />
      );
    default: {
      const unhandled: never = problem;
      return unhandled;
    }
  }
}
