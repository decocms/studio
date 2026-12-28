/** The Monitor's tabs: Overview, Alerts, Performance, Logs, Analytics and Heatmap. */

import type { ReactNode } from "react";
import { useQuery } from "@tanstack/react-query";
import { storedExternalRegistration } from "@decocms/shared/deco-analytics";
import {
  isValidSiteSlug,
  resolveAgentSiteSlug,
  resolveAnalyticsSiteSlug,
} from "@decocms/shared/site-slug";
import { FeedbackIllustration } from "@/components/feedback-illustration";
import { Page } from "@/components/page";
import { Panel } from "@/components/panel";
import { useControlPlaneViews } from "@/hooks/use-organization-settings";
import { usePublicConfig } from "@/hooks/use-public-config";
import { type TFunction, type TranslationKey, useT } from "@/i18n/use-t.ts";
import { Plus } from "@untitledui/icons";
import { Button } from "@decocms/ui/components/button.tsx";
import { Skeleton } from "@decocms/ui/components/skeleton.tsx";
import { openNewProjectDialog } from "@/components/projects/new-project-store";
import { fetchJson } from "@/layouts/main-panel-tabs/cdn-tab";
import { KEYS } from "@/lib/query-keys";
import {
  isStudioPackAgent,
  useProjectContext,
  useVirtualMCPsNonBlockingRead,
} from "@/sdk";
import { type AnalyticsTarget, AudienceScreen } from "./audience-view";
import { HeatmapScreen } from "./deco-stack";
import { PerformanceScreen } from "./performance-view";
import { AnalyticsGuide, AnalyticsPreview, Locked } from "./locked";
import type { SiteProject } from "./org-insights";
import { connectLink } from "./parts";
import { ContactDecoButton, NoSite } from "./notice-actions";
import { SkeletonNotice } from "./skeleton-notice";

export type MonitorView =
  | "metrics"
  | "alerts"
  | "performance"
  | "logs"
  | "deploys"
  | "experiments"
  | "audience"
  | "heatmap";
export const MONITOR_VIEWS: readonly MonitorView[] = [
  "metrics",
  "alerts",
  "performance",
  "logs",
  "deploys",
  "experiments",
  "audience",
  "heatmap",
];

function viewLabel(view: MonitorView, t: TFunction): string {
  switch (view) {
    case "metrics":
      return t("monitor.view.metrics");
    case "alerts":
      return t("monitor.view.alerts");
    case "performance":
      return t("monitor.view.performance");
    case "logs":
      return t("monitor.view.logs");
    case "deploys":
      return t("monitor.view.deploys");
    case "experiments":
      return t("monitor.view.experiments");
    case "audience":
      return t("monitor.view.audience");
    case "heatmap":
      return t("monitor.view.heatmap");
    default: {
      const unhandled: never = view;
      return unhandled;
    }
  }
}

/** In the panel's toolbar, where the task board puts Feed / Board / List. */
export function MonitorTabs({
  view,
  onView,
}: {
  view: MonitorView;
  onView: (view: MonitorView) => void;
}) {
  const t = useT();
  const tabs = (
    <Page.Tabs>
      {MONITOR_VIEWS.map((v) => (
        <Page.Tab key={v} active={view === v} onClick={() => onView(v)}>
          {viewLabel(v, t)}
        </Page.Tab>
      ))}
    </Page.Tabs>
  );
  return (
    <Panel.Toolbar.Left.Portal fallback={tabs}>
      {tabs}
    </Panel.Toolbar.Left.Portal>
  );
}

/**
 * The org's own projects with a site, not Studio's built-in managers. A site is
 * one the org owns in `org_sites`, or one deco doesn't host that the project
 * registered for analytics. The slug falls back to the project's title, so
 * without the ownership check every project (a VTEX app, a dashboard agent)
 * read as a site whose every read is a 404.
 */
export function useSiteProjects(): SiteProject[] {
  return useSiteProjectsRead().projects;
}

/** The sites, plus whether both reads behind them settled. */
function useSiteProjectsRead(): {
  projects: SiteProject[];
  settled: boolean;
} {
  const { org } = useProjectContext();
  const agents = useVirtualMCPsNonBlockingRead();
  const candidates = agents.items.flatMap((p) => {
    // The Deco Score Agent is built in, not a site, even when it's bound to the
    // store's repository.
    const builtIn =
      isStudioPackAgent(p.id) || p.metadata?.type === "commerce-discovery";
    const site = builtIn ? null : resolveAgentSiteSlug(p);
    const analyticsSite = resolveAnalyticsSiteSlug(p);
    return site &&
      analyticsSite &&
      isValidSiteSlug(site) &&
      isValidSiteSlug(analyticsSite)
      ? [
          {
            project: {
              id: p.id,
              title: p.title,
              icon: p.icon,
              site,
              analyticsSite,
              repository: p.metadata?.repository ?? null,
            },
            external: storedExternalRegistration(p.metadata) !== null,
          },
        ]
      : [];
  });
  const slugs = [
    ...new Set(
      candidates.flatMap(({ project }) => [
        project.site,
        project.analyticsSite,
      ]),
    ),
  ]
    .sort()
    .join(",");
  const { data: owned, isError: ownedFailed } = useQuery({
    queryKey: KEYS.monitorOwnedSites(org.slug, slugs),
    queryFn: async () => {
      const body = (await fetchJson(
        `/api/${org.slug}/monitor/sites?slugs=${encodeURIComponent(slugs)}`,
      )) as { owned?: string[] };
      return new Set(body.owned ?? []);
    },
    enabled: slugs.length > 0,
    staleTime: 5 * 60_000,
  });
  const projects = candidates.flatMap(({ project, external }) =>
    external || (owned?.has(project.site) && owned.has(project.analyticsSite))
      ? [project]
      : [],
  );
  const settled =
    agents.settled &&
    (slugs.length === 0 || owned !== undefined || ownedFailed);
  return { projects, settled };
}

/** Why a Monitor screen is off: the org isn't let in, or this Studio has no warehouse. */
export type MonitorOff = "org" | "deployment";

/**
 * The org gate comes first: an org without Monitor gets nothing from a wired
 * warehouse. Only screens that read the warehouse pass `needsWarehouse`.
 */
export function useMonitorOff(needsWarehouse = false): MonitorOff | null {
  const views = useControlPlaneViews();
  const config = usePublicConfig();
  if (!views.monitor) return "org";
  if (
    needsWarehouse &&
    config.monitorEnabled !== true &&
    config.auth.localMode !== true
  ) {
    return "deployment";
  }
  return null;
}

/** The tabs read from a site, each with its own empty card. */
type SiteScreen = "performance" | "logs" | "analytics" | "heatmap";

const SITE_SCREEN_TITLE = {
  performance: "monitor.locked.performance.title",
  logs: "monitor.locked.logs.title",
  analytics: "monitor.locked.analytics.title",
  heatmap: "monitor.locked.heatmap.title",
} as const satisfies Record<SiteScreen, TranslationKey>;

const ADD_SITE_DESCRIPTION = {
  performance: "monitor.locked.performance.description",
  logs: "monitor.locked.logs.description",
  experiments: "monitor.locked.experiments.description",
} as const satisfies Record<string, TranslationKey>;

/** Performance, Logs and Experiments need a deco site: with none yet, add one. */
export function AddSiteGuide({
  screen,
}: {
  screen: keyof typeof ADD_SITE_DESCRIPTION;
}) {
  const t = useT();
  return (
    <div className="flex flex-col gap-4">
      <p className="text-sm text-muted-foreground">
        {t(ADD_SITE_DESCRIPTION[screen])}
      </p>
      <Button
        size="sm"
        className="gap-1 self-center shadow-sm"
        onClick={() => openNewProjectDialog("monitor")}
      >
        <Plus size={14} />
        {t("monitor.analyticsGuide.add")}
      </Button>
    </div>
  );
}

/** One project's screen, or every site project's across the org; the connect card when none. */
export function ProjectScreen({
  screen,
  scopeId,
  off,
  children,
}: {
  /** The tab, for its own capybara, title and way in. */
  screen: SiteScreen;
  scopeId: string | null;
  /** Why this screen is off, or null when it's on. */
  off: MonitorOff | null;
  children: ReactNode;
}) {
  const t = useT();
  const { org } = useProjectContext();
  const { projects, settled } = useSiteProjectsRead();
  // Off for this org or deployment: no install would turn it on, so no install card.
  if (off) {
    return (
      <div className="px-4 pt-6 pb-10 md:px-10">
        <SkeletonNotice
          shape="page"
          illustration={<FeedbackIllustration kind="monitoringNotConfigured" />}
          title={
            off === "org"
              ? t("monitor.off.org.title")
              : t("monitor.read.notConfigured.title")
          }
          description={
            off === "org"
              ? t("monitor.off.org.description")
              : t("monitor.read.notConfigured.description")
          }
          action={off === "org" ? <ContactDecoButton /> : undefined}
        />
      </div>
    );
  }
  // Before the projects load, "no site" would flash its sample numbers.
  if (!scopeId && !settled) {
    return (
      <div className="flex flex-col gap-4 px-4 pt-6 pb-10 md:px-10">
        <Skeleton className="h-8 w-40" />
        <Skeleton className="h-28" />
        <Skeleton className="h-64" />
      </div>
    );
  }
  if (!scopeId && projects.length === 0) {
    return (
      <div className="px-4 pt-6 pb-10 md:px-10">
        <Locked
          illustration={screen}
          title={t(SITE_SCREEN_TITLE[screen])}
          guide={
            screen === "analytics" || screen === "heatmap" ? (
              <AnalyticsGuide />
            ) : (
              <AddSiteGuide screen={screen} />
            )
          }
          link={connectLink(org.slug, scopeId)}
        >
          <AnalyticsPreview />
        </Locked>
      </div>
    );
  }
  if (!scopeId) return children;
  return (
    <div key={scopeId} className="flex h-full min-h-0 flex-col">
      {children}
    </div>
  );
}

/** A project route on an agent without a site: nothing to read, and no other project to pick. */
/** Requests, cache and errors: the CDN on v7 sites, the site's own telemetry on v8. */
export function PerformanceView({
  scopeId,
  onProject,
}: {
  scopeId: string | null;
  onProject: (projectId: string) => void;
}) {
  const off = useMonitorOff(true);
  const projects = useSiteProjects();
  return (
    <ProjectScreen screen="performance" scopeId={scopeId} off={off}>
      <PerformanceScreen
        projects={projects}
        scopeId={scopeId}
        onProject={onProject}
      />
    </ProjectScreen>
  );
}

/** Where visitors click and scroll, one project's page at a time. */
export function MonitorHeatmap({
  scopeId,
  onProject,
}: {
  scopeId: string | null;
  onProject: (projectId: string) => void;
}) {
  const off = useMonitorOff();
  const projects = useSiteProjects();
  const project = projects.find((p) => p.id === scopeId);
  return (
    <ProjectScreen screen="heatmap" scopeId={scopeId} off={off}>
      {scopeId && !project ? (
        <div className="mx-auto w-full max-w-[1200px] px-4 pt-6 pb-10 md:px-10">
          <NoSite projectId={scopeId} />
        </div>
      ) : (
        <HeatmapScreen
          project={project}
          projects={projects}
          onProject={onProject}
        />
      )}
    </ProjectScreen>
  );
}

/** Who visits, from Deco Analytics or OneDollarStats, one shape for both. */
export function AudienceView({
  scopeId,
  onOpen,
}: {
  scopeId: string | null;
  onOpen: (next: AnalyticsTarget) => void;
}) {
  const off = useMonitorOff();
  const projects = useSiteProjects();
  return (
    <ProjectScreen screen="analytics" scopeId={scopeId} off={off}>
      <AudienceScreen projects={projects} scopeId={scopeId} onOpen={onOpen} />
    </ProjectScreen>
  );
}
