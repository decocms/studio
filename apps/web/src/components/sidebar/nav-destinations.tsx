/** The org-wide destination rows: real `<Link>`s, so nav paints on the first
 *  frame. Projects are a tree below these, not rows here.
 *
 *  Reports, Board and Settings are reached FROM these rather than listed
 *  beside them: a spine of five equal rows gave all five the same weight,
 *  which made the brief read as a tab. Library is the exception: it is a place
 *  you go to on purpose, not something a row above leads to. */

import type { ReactNode } from "react";
import type { LinkProps } from "@tanstack/react-router";
import {
  Activity,
  Settings01,
  Columns03,
  Folder,
  Home02,
  Lock01,
  Target04,
} from "@untitledui/icons";
import { Badge } from "@decocms/ui/components/badge.tsx";
import { SidebarMenu } from "@decocms/ui/components/sidebar.tsx";
import { SidebarNavRow } from "./nav-row";
import { useTabLocked } from "./use-tab-locked";
import { useProjectContext } from "@/sdk";
import { useProjectScope, useScopeId } from "@/hooks/use-project-scope";
import {
  DESTINATION_ROUTE,
  PROJECT_ROUTE,
  useLeafRoutePath,
} from "@/hooks/use-destination-route";
import { withProjectOverviewState } from "@/layouts/main-panel-tabs/tab-id";
import { useOptimisticProjectSidebarViews } from "@/layouts/main-panel-tabs/optimistic-project-sidebar-views";
import {
  selectedProjectNavViews,
  type ProjectNavViewId,
} from "@/layouts/main-panel-tabs/project-sidebar-views";
import { track } from "@/lib/posthog-client";
import { useOrgFlag } from "@/hooks/use-organization-settings";
import { useT } from "@/i18n/use-t.ts";
import { useSearch } from "@tanstack/react-router";
import { blocksV8Project } from "@/hooks/use-blocks-v8-project";
import { useNavigateToAgent } from "@/hooks/use-navigate-to-agent";
import { useActivePanelTabId } from "@/layouts/main-panel-tabs/use-panel-navigate";
import {
  editorDestinationRoute,
  isEditorAppRowActive,
  type EditorAppRoute,
} from "./editor-app-routes";
import { WithEditorConnection } from "./editor-connection";

interface NavDestination {
  key: NavDestinationKey;
  label: string;
  icon: ReactNode;
  isActive: boolean;
  /** `nav_destination_clicked`'s `destination` property. PostHog dashboards key
   *  on these exact values, so they are decoupled from the route. */
  trackAs: string;
  link: LinkProps;
  /** Announced but not built: the row opens a coming-soon page. */
  soon?: boolean;
  /** Editor v8: the row opens the Editor app's view instead of `link`. */
  editor?: EditorAppRoute;
}

/** Settings has no row any more, but the VALUE stays: PostHog dashboards key
 *  on it, and its replacement should report as the same series. */
export const SETTINGS_DESTINATION = "settings" as const;

/** The display order `useNavDestinations` maps over. The keyed record below is
 *  exhaustive over it, so the two cannot drift. */
export const NAV_DESTINATION_KEYS = [
  "overview",
  "files",
  "monitor",
  "plan",
  "tasks",
] as const;

/** A project's rows: the org's, then its own settings. */
export function navDestinationKeys(inProject: boolean) {
  return inProject
    ? ([...NAV_DESTINATION_KEYS, SETTINGS_DESTINATION] as const)
    : NAV_DESTINATION_KEYS;
}

type NavDestinationKey =
  | (typeof NAV_DESTINATION_KEYS)[number]
  | typeof SETTINGS_DESTINATION;

/** The project view that hides each row; Settings has none, it is the way back. */
export const NAV_DESTINATION_VIEW: Record<
  (typeof NAV_DESTINATION_KEYS)[number],
  ProjectNavViewId
> = {
  overview: "overview",
  files: "context",
  monitor: "monitor",
  plan: "plan",
  tasks: "board",
};

/** A project's rows, minus the ones it hides; the org's are all shown. */
export function visibleNavDestinationKeys(
  inProject: boolean,
  shown: ReadonlySet<ProjectNavViewId>,
): NavDestinationKey[] {
  return navDestinationKeys(inProject).filter(
    (key) =>
      !inProject ||
      key === SETTINGS_DESTINATION ||
      shown.has(NAV_DESTINATION_VIEW[key]),
  );
}

/** The destinations, in display order. */
function useNavDestinations(
  /** Editor v8 only: the org's Editor MCP connection. */
  editorConnectionId?: string | null,
): NavDestination[] {
  const t = useT();
  const { org } = useProjectContext();
  const leafPath = useLeafRoutePath();
  const scopeId = useScopeId();
  const { project } = useProjectScope();
  const planEnabled = useOrgFlag("plan_page_enabled");
  const pendingSidebarViews = useOptimisticProjectSidebarViews(project?.id);
  const shown = selectedProjectNavViews(project?.metadata, pendingSidebarViews);

  /** Keyed, not ordered — `NAV_DESTINATION_KEYS` fixes the order below. */
  const rows: Record<NavDestinationKey, NavDestination> = {
    overview: {
      key: "overview",
      label: t("sidebar.navDestinations.overview"),
      icon: <Home02 size={16} />,
      /** Inside a project, the rows are that project's. */
      isActive: scopeId
        ? leafPath === PROJECT_ROUTE.root ||
          leafPath === `${PROJECT_ROUTE.root}/`
        : leafPath === DESTINATION_ROUTE.home ||
          leafPath === DESTINATION_ROUTE.orgIndex,
      trackAs: "overview",
      link: scopeId
        ? {
            to: PROJECT_ROUTE.root,
            params: { org: org.slug, agentId: scopeId },
            state: withProjectOverviewState,
          }
        : { to: DESTINATION_ROUTE.home, params: { org: org.slug } },
    },
    plan: {
      key: "plan",
      label: t("sidebar.navDestinations.plan"),
      icon: <Target04 size={16} />,
      isActive:
        leafPath === DESTINATION_ROUTE.plan ||
        leafPath === DESTINATION_ROUTE.planOpportunity ||
        leafPath === PROJECT_ROUTE.plan ||
        leafPath === PROJECT_ROUTE.planOpportunity,
      trackAs: "plan",
      soon: !planEnabled,
      link: scopeId
        ? {
            to: PROJECT_ROUTE.plan,
            params: { org: org.slug, agentId: scopeId },
          }
        : { to: DESTINATION_ROUTE.plan, params: { org: org.slug } },
    },
    tasks: {
      key: "tasks",
      label: t("sidebar.navDestinations.spineTasks"),
      icon: <Columns03 size={16} />,
      isActive:
        leafPath === DESTINATION_ROUTE.tasks ||
        leafPath === PROJECT_ROUTE.tasks,
      trackAs: "board",
      link: scopeId
        ? {
            to: PROJECT_ROUTE.tasks,
            params: { org: org.slug, agentId: scopeId, taskKey: undefined },
          }
        : {
            to: DESTINATION_ROUTE.tasks,
            params: { org: org.slug, taskKey: undefined },
          },
    },
    monitor: {
      key: "monitor",
      label: t("sidebar.navDestinations.monitor"),
      icon: <Activity size={16} />,
      isActive:
        leafPath === DESTINATION_ROUTE.monitoring ||
        leafPath === PROJECT_ROUTE.monitoring,
      trackAs: "monitor",
      link: scopeId
        ? {
            to: PROJECT_ROUTE.monitoring,
            params: { org: org.slug, agentId: scopeId },
          }
        : { to: DESTINATION_ROUTE.monitoring, params: { org: org.slug } },
    },
    /** A project's settings; the org's open from the footer gear instead. */
    settings: {
      key: "settings",
      label: t("sidebar.navDestinations.settings"),
      icon: <Settings01 size={16} />,
      isActive: leafPath === PROJECT_ROUTE.settings,
      trackAs: SETTINGS_DESTINATION,
      link: {
        to: PROJECT_ROUTE.settings,
        params: { org: org.slug, agentId: scopeId ?? "" },
      },
    },
    /** A project's Context is what its agents know; the org's is the drive. */
    files: {
      key: "files",
      label: t("sidebar.navDestinations.context"),
      icon: <Folder size={16} />,
      isActive:
        leafPath === DESTINATION_ROUTE.library ||
        leafPath === PROJECT_ROUTE.library,
      trackAs: "files",
      link: scopeId
        ? {
            to: PROJECT_ROUTE.library,
            params: { org: org.slug, agentId: scopeId },
          }
        : { to: DESTINATION_ROUTE.library, params: { org: org.slug } },
    },
  };

  const destinations = visibleNavDestinationKeys(!!scopeId, shown).map(
    (key) => rows[key],
  );
  if (!editorConnectionId || !scopeId) return destinations;
  /** Editor v8: a v8 site's Monitor and Settings open the Editor app. */
  const v8Site = blocksV8Project(project);
  return destinations.map((row) => {
    const editor = editorDestinationRoute(row.key, editorConnectionId, v8Site);
    return editor ? { ...row, editor } : row;
  });
}

/** The destination list; chat opens from the sidebar header instead.
 *  Collapsed it becomes an icon rail, with tooltips from `SidebarNavRow`. */
export function NavDestinationsContent({
  onNavigate,
}: {
  onNavigate?: () => void;
}) {
  const editorV8 = useOrgFlag("editor_v8");
  if (!editorV8) return <DestinationRows onNavigate={onNavigate} />;
  return (
    <WithEditorConnection>
      {(editorConnectionId) => (
        <EditorDestinationRows
          onNavigate={onNavigate}
          editorConnectionId={editorConnectionId}
        />
      )}
    </WithEditorConnection>
  );
}

/** Editor v8 only, so the flag-off rows run none of these hooks. */
function EditorDestinationRows({
  onNavigate,
  editorConnectionId,
}: {
  onNavigate?: () => void;
  editorConnectionId: string | null | undefined;
}) {
  const editorNav = useEditorRowNavigation();
  return (
    <DestinationRows
      onNavigate={onNavigate}
      editorConnectionId={editorConnectionId}
      editorNav={editorNav}
    />
  );
}

function DestinationRows({
  onNavigate,
  editorConnectionId,
  editorNav,
}: {
  onNavigate?: () => void;
  editorConnectionId?: string | null;
  editorNav?: EditorRowNavigation;
}) {
  const t = useT();
  const destinations = useNavDestinations(editorConnectionId);
  const isLocked = useTabLocked();

  return (
    <SidebarMenu className="gap-1">
      {destinations.map((item) => (
        <SidebarNavRow
          key={item.key}
          icon={item.icon}
          label={item.label}
          isActive={
            item.editor && editorNav
              ? editorNav.isActive(item.editor)
              : item.isActive
          }
          link={item.editor && editorNav ? undefined : item.link}
          trailing={
            item.soon ? (
              <Badge variant="muted">{t("common.soon")}</Badge>
            ) : isLocked(item.key) ? (
              <Lock01 size={14} className="text-muted-foreground" />
            ) : undefined
          }
          onSelect={() => {
            track("nav_destination_clicked", { destination: item.trackAs });
            if (item.editor && editorNav) editorNav.open(item.editor);
            onNavigate?.();
          }}
        />
      ))}
    </SidebarMenu>
  );
}

/** Editor v8: opening and lighting a destination row that the Editor app
 *  covers, like the project's Apps rows do (`project-nav.tsx`). */
interface EditorRowNavigation {
  open: (route: EditorAppRoute) => void;
  isActive: (route: EditorAppRoute) => boolean;
}

function useEditorRowNavigation(): EditorRowNavigation {
  const { project } = useProjectScope();
  const navigateToAgent = useNavigateToAgent();
  const leafPath = useLeafRoutePath();
  const activeTabId = useActivePanelTabId();
  const routeSearch = useSearch({ strict: false }) as Record<string, unknown>;
  return {
    open: (route: EditorAppRoute) => {
      if (!project) return;
      navigateToAgent(project.id, {
        panel: route.panel,
        search: { view: route.view },
      });
    },
    isActive: (route: EditorAppRoute) =>
      leafPath.startsWith(DESTINATION_ROUTE.projects) &&
      isEditorAppRowActive(route, activeTabId, routeSearch.view),
  };
}
