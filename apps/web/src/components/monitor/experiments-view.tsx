/**
 * The Experiments tab: one project's experiments in its own screen, or every
 * project's in one list. A Blocks v8 project's tests are read-only here (what
 * is live); they are edited in its Experiments app. The tests Studio ran for
 * it before are listed below them.
 */

import { useState } from "react";
import { Link, useNavigate } from "@tanstack/react-router";
import { ArrowUpRight } from "@untitledui/icons";
import { storedExternalRegistration } from "@decocms/shared/deco-analytics";
import { useQueries, useQuery } from "@tanstack/react-query";
import { resolveAgentSiteSlug } from "@decocms/shared/site-slug";
import { Button } from "@decocms/ui/components/button.tsx";
import { Card } from "@decocms/ui/components/card.tsx";
import { Skeleton } from "@decocms/ui/components/skeleton.tsx";
import { ProjectExperimentsLive } from "@/components/experiments/experiments-live";
import { useOpenTestSearch } from "@/components/experiments/use-open-test-search";
import { FeedbackIllustration } from "@/components/feedback-illustration";
import { ProjectIcon } from "@/components/project-icon";
import { useControlPlaneViews } from "@/hooks/use-organization-settings";
import { usePreferences } from "@/hooks/use-preferences.ts";
import {
  type Experiment,
  experimentsQuery,
  useDeleteExperiment,
  useUpdateExperiment,
} from "@/hooks/use-experiments";
import {
  blocksV8Project,
  useBlocksV8Project,
} from "@/hooks/use-blocks-v8-project";
import { useT } from "@/i18n/use-t.ts";
import {
  ExperimentConfirmDialog,
  ExperimentRow,
  ExperimentsTab,
} from "@/layouts/main-panel-tabs/experiments-tab";
import { experimentsTabVisible } from "@/layouts/main-panel-tabs/experiments-tab-choice";
import { useStudioTools } from "@/lib/studio-tools";
import { buildScheduleMeetingUrl } from "@/routes/reports-onboarding/schedule-meeting";
import {
  useProjectContext,
  useVirtualMCP,
  useVirtualMCPsNonBlocking,
} from "@/sdk";
import { Locked } from "./locked";
import { AddSiteGuide, useSiteProjects } from "./monitor-views";
import type { SiteProject } from "./org-insights";
import { connectLink, projectLink } from "./parts";
import { SkeletonNotice } from "./skeleton-notice";

/** The faded list behind the connect card. */
function ListPreview() {
  return (
    <div className="surface flex flex-col divide-y divide-border">
      {[0, 1, 2].map((i) => (
        <div key={i} className="flex flex-col gap-2 px-5 py-4">
          <div className="h-4 w-1/3 rounded bg-muted" />
          <div className="h-3 w-1/2 rounded bg-muted" />
        </div>
      ))}
    </div>
  );
}

function ProjectName({ project }: { project: SiteProject }) {
  return (
    <span className="flex min-w-0 items-center gap-1.5">
      <ProjectIcon icon={project.icon} name={project.title} />
      <span className="truncate">{project.title}</span>
    </span>
  );
}

/** Running first, then whatever moved last. */
function byRunningThenRecent(
  a: { experiment: Experiment },
  b: { experiment: Experiment },
): number {
  const running =
    Number(b.experiment.status === "running") -
    Number(a.experiment.status === "running");
  return (
    running ||
    Date.parse(b.experiment.updatedAt) - Date.parse(a.experiment.updatedAt)
  );
}

/** A draft never ran, unless it was running before and was set back. */
function hasRun(experiment: Experiment): boolean {
  return experiment.status !== "draft" || experiment.startedAt !== null;
}

/** Each project's "Blocks v8 site" switch, in the projects' order. */
function useProjectsV8(projects: readonly SiteProject[]): boolean[] {
  const entities = useVirtualMCPsNonBlocking();
  return projects.map((p) =>
    blocksV8Project(entities.find((e) => e.id === p.id)),
  );
}

/** Books a call with deco, the one way to get tests where they can't run yet. */
function TalkToDecoButton() {
  const t = useT();
  const [preferences] = usePreferences();
  return (
    <Button asChild variant="default" size="sm">
      <a
        href={buildScheduleMeetingUrl({ locale: preferences.language })}
        target="_blank"
        rel="noreferrer"
      >
        {t("monitor.experiments.external.cta")}
        <ArrowUpRight size={14} />
      </a>
    </Button>
  );
}

/**
 * A site that runs outside deco has no tests to show: they run on deco's CMS.
 * Instead of an empty list, an invitation to bring the site over.
 */
function ExperimentsOutsideDeco({ whole }: { whole: "site" | "org" }) {
  const t = useT();
  return (
    <SkeletonNotice
      shape="page"
      illustration={<FeedbackIllustration kind="experimentsOutsideDeco" />}
      title={t("monitor.experiments.external.title")}
      description={
        whole === "org"
          ? t("monitor.experiments.external.orgDescription")
          : t("monitor.experiments.external.description")
      }
      action={<TalkToDecoButton />}
    />
  );
}

/** Whether each project's site runs outside deco, in the projects' order. */
function useProjectsExternal(projects: readonly SiteProject[]): boolean[] {
  const entities = useVirtualMCPsNonBlocking();
  return projects.map(
    (p) =>
      storedExternalRegistration(
        entities.find((e) => e.id === p.id)?.metadata,
      ) !== null,
  );
}

function OrgExperiments({
  projects,
  listV7,
}: {
  projects: readonly SiteProject[];
  /** The org's v7 rollout: its projects' tests are listed. */
  listV7: boolean;
}) {
  const t = useT();
  const { org, locator } = useProjectContext();
  const studio = useStudioTools();
  const navigate = useNavigate();
  // A Blocks v8 site keeps its tests in its content, edited in its own
  // Experiments app: linked below. Tests Studio ran for it (made before it
  // moved to v8) are listed with everyone's, as in the project's own view.
  const v8 = useProjectsV8(projects);
  const listed = listV7 ? projects : [];
  const blocks8 = projects.filter((_, i) => v8[i]);
  const results = useQueries({
    queries: listed.map((p) => ({
      ...experimentsQuery(locator, studio, p.site),
      retry: false,
    })),
  });
  const loading = results.some((r) => r.isLoading);
  const failed = listed.filter((_, i) => results[i]?.isError);
  const rows = listed
    .flatMap((project, i) =>
      (results[i]?.data ?? [])
        .filter((experiment) => !v8[i] || hasRun(experiment))
        .map((experiment) => ({ project, experiment })),
    )
    .sort(byRunningThenRecent);

  if (
    !loading &&
    rows.length === 0 &&
    failed.length === 0 &&
    blocks8.length === 0
  ) {
    const first = projectLink(org.slug, projects[0]?.id ?? "", "experiments");
    return (
      <Locked
        illustration="experiments"
        title={t("monitor.locked.firstExperiment.title")}
        steps={[
          {
            source: "site",
            state: "off",
            meta: t("monitor.powers.siteExperiments"),
            label: t("monitor.connect.firstExperiment"),
            link: first,
          },
        ]}
        link={first}
      >
        <ListPreview />
      </Locked>
    );
  }

  return (
    <div className="flex flex-col gap-2">
      {(loading || rows.length > 0) && (
        <Card
          size="flush"
          className="gap-0 divide-y divide-border overflow-hidden"
        >
          {loading && rows.length === 0 && (
            <div className="flex flex-col gap-3 px-5 py-4">
              <Skeleton className="h-4 w-1/2" />
              <Skeleton className="h-4 w-1/3" />
            </div>
          )}
          {rows.map(({ project, experiment }) => (
            <ExperimentRow
              key={`${project.id}:${experiment.id}`}
              experiment={experiment}
              onOpen={() =>
                navigate(projectLink(org.slug, project.id, "experiments"))
              }
              project={<ProjectName project={project} />}
            />
          ))}
        </Card>
      )}
      {failed.length > 0 && (
        <p className="text-meta px-2 pb-1">
          {t("monitor.org.unreadable", {
            names: failed.map((p) => p.title).join(", "),
          })}
        </p>
      )}
      {blocks8.length > 0 && <Blocks8Experiments projects={blocks8} />}
    </div>
  );
}

/** The Blocks v8 projects, each with the way to its Experiments app. */
function Blocks8Experiments({
  projects,
}: {
  projects: readonly SiteProject[];
}) {
  const t = useT();
  const { org } = useProjectContext();
  return (
    <section
      className="flex flex-col gap-2 pt-2"
      aria-labelledby="monitor-blocks8-experiments-title"
      data-testid="monitor-blocks8-experiments"
    >
      <h2 id="monitor-blocks8-experiments-title" className="text-meta px-2">
        {t("monitor.org.blocks8ExperimentsTitle")}
      </h2>
      <Card
        size="flush"
        className="gap-0 divide-y divide-border overflow-hidden"
      >
        {projects.map((project) => (
          <div
            key={project.id}
            className="flex items-center justify-between gap-4 px-5 py-3 text-sm"
          >
            <ProjectName project={project} />
            <Link
              {...projectLink(org.slug, project.id, "experimentsApp")}
              aria-label={t("monitor.org.openExperimentsNamed", {
                project: project.title,
              })}
              className="inline-flex shrink-0 items-center gap-1 text-xs font-medium text-foreground underline-offset-2 hover:underline"
            >
              {t("monitor.org.openExperiments")}
              <ArrowUpRight size={12} />
            </Link>
          </div>
        ))}
      </Card>
    </section>
  );
}

/** No site in the org yet: add one. */
function NoSiteToTest() {
  const t = useT();
  const { org } = useProjectContext();
  return (
    <div className="px-4 pt-6 pb-10 md:px-10">
      <Locked
        illustration="experiments"
        title={t("monitor.locked.experiments.title")}
        guide={<AddSiteGuide screen="experiments" />}
        link={connectLink(org.slug, null)}
      >
        <ListPreview />
      </Locked>
    </div>
  );
}

/** Sites here, but tests aren't on for the org: another project wouldn't turn them on. */
function ExperimentsOff() {
  const t = useT();
  return (
    <div className="px-4 pt-6 pb-10 md:px-10">
      <SkeletonNotice
        shape="page"
        illustration={<FeedbackIllustration kind="experiments" />}
        title={t("monitor.experiments.off.title")}
        description={t("monitor.experiments.off.description")}
        action={<TalkToDecoButton />}
      />
    </div>
  );
}

/**
 * A Blocks v8 project: what is live, always, and below it the tests Studio
 * ran before the site's tests moved into its content, with their results. A
 * test opened from either list takes the whole view.
 */
function LiveAndEarlierExperiments({
  scopeId,
  site,
}: {
  scopeId: string;
  site: string;
}) {
  const t = useT();
  const { locator } = useProjectContext();
  const studio = useStudioTools();
  const { data, isError } = useQuery({
    ...experimentsQuery(locator, studio, site),
    retry: false,
  });
  const update = useUpdateExperiment(site);
  const del = useDeleteExperiment(site);
  const [deleting, setDeleting] = useState<{
    kind: "delete";
    key: string;
  } | null>(null);
  // Kept with the `?test=` it was opened over, so Back and Forward to a live
  // test show that test.
  const { name: liveTest } = useOpenTestSearch();
  const [open, setOpen] = useState<{
    key: string;
    over: string | null;
  } | null>(null);
  const kept = (data ?? [])
    .filter(hasRun)
    .sort((a, b) => byRunningThenRecent({ experiment: a }, { experiment: b }));
  const openKey = (key: string | null) =>
    setOpen(key === null ? null : { key, over: liveTest });

  if (open?.over === liveTest && kept.some((e) => e.key === open.key)) {
    return (
      <div className="flex h-full min-h-0 flex-col">
        <ExperimentsTab
          virtualMcpId={scopeId}
          studioTest={{ key: open.key, set: openKey }}
        />
      </div>
    );
  }
  return (
    <div className="group/experiments h-full min-h-0 overflow-auto">
      {/* Not a flex child: the live page takes its content's height. */}
      <div>
        <ProjectExperimentsLive virtualMcpId={scopeId} />
      </div>
      {kept.length > 0 && (
        <section
          className="flex flex-col gap-2 px-4 pt-2 pb-4 group-has-data-[slot=experiment-live-detail]/experiments:hidden"
          aria-labelledby="monitor-earlier-experiments-title"
          data-testid="monitor-earlier-experiments"
        >
          <div className="flex flex-col gap-0.5">
            <h2
              id="monitor-earlier-experiments-title"
              className="text-sm font-medium"
            >
              {t("monitor.experiments.earlier.title")}
            </h2>
            <p className="text-xs text-muted-foreground">
              {t("monitor.experiments.earlier.description")}
            </p>
          </div>
          <Card
            size="flush"
            className="gap-0 divide-y divide-border overflow-hidden"
          >
            {kept.map((experiment) => (
              <ExperimentRow
                key={experiment.key}
                experiment={experiment}
                onOpen={() => openKey(experiment.key)}
                actions={{
                  onStatusChange: (status) =>
                    update.mutate({ key: experiment.key, status }),
                  onDelete: () =>
                    setDeleting({ kind: "delete", key: experiment.key }),
                }}
              />
            ))}
          </Card>
        </section>
      )}
      {isError && !data && (
        <p
          className="text-meta px-4 pb-4 group-has-data-[slot=experiment-live-detail]/experiments:hidden"
          role="status"
        >
          {t("monitor.experiments.earlier.unreadable")}
        </p>
      )}
      <ExperimentConfirmDialog
        confirm={deleting}
        onClose={() => setDeleting(null)}
        onConfirm={({ key }) => del.mutate(key)}
      />
    </div>
  );
}

/** One project's tests: the org's rollout, or any Blocks v8 project, whose
 *  tests are content its editors already own. */
function ProjectExperiments({ scopeId }: { scopeId: string }) {
  const views = useControlPlaneViews();
  const v8 = useBlocksV8Project(scopeId);
  const entity = useVirtualMCP(scopeId);
  if (storedExternalRegistration(entity?.metadata)) {
    return (
      <div className="px-4 pt-6 md:px-10">
        <ExperimentsOutsideDeco whole="site" />
      </div>
    );
  }
  if (v8) {
    return (
      <LiveAndEarlierExperiments
        scopeId={scopeId}
        site={resolveAgentSiteSlug(entity) ?? ""}
      />
    );
  }
  if (!experimentsTabVisible(views.experiments, v8)) {
    return <ExperimentsOff />;
  }
  return (
    <div className="flex h-full min-h-0 flex-col">
      <ExperimentsTab virtualMcpId={scopeId} />
    </div>
  );
}

export function ExperimentsView({ scopeId }: { scopeId: string | null }) {
  if (scopeId) return <ProjectExperiments key={scopeId} scopeId={scopeId} />;
  return <OrgExperimentsView />;
}

function OrgExperimentsView() {
  const views = useControlPlaneViews();
  const projects = useSiteProjects();
  const v8 = useProjectsV8(projects);
  const external = useProjectsExternal(projects);
  if (projects.length > 0 && external.every(Boolean)) {
    return (
      <div className="px-4 pt-6 md:px-10">
        <ExperimentsOutsideDeco whole="org" />
      </div>
    );
  }
  if (projects.length === 0) return <NoSiteToTest />;
  if (!experimentsTabVisible(views.experiments, v8.some(Boolean))) {
    return <ExperimentsOff />;
  }
  return (
    <div className="flex h-full min-h-0 flex-col overflow-auto">
      <div className="mx-auto flex w-full max-w-[1200px] flex-col gap-4 px-4 pt-6 pb-10 md:px-10">
        <OrgExperiments projects={projects} listV7={views.experiments} />
      </div>
    </div>
  );
}
