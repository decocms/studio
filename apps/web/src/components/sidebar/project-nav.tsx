/** A project's durable views, continuing the org-wide rows above them as one
 *  list. Renders only in project context: an organization has no Site Editor,
 *  and falling back would put one project's rows under an organization header.
 *  Configurable rows share their presence gates with Layout and additionally
 *  require the project's sidebar selection. The main panel bar keeps
 *  per-thread views, such as an open file,
 *  which do not belong in durable navigation. */

import { Suspense, type ReactNode } from "react";
import { useSearch } from "@tanstack/react-router";
import {
  Beaker02,
  ClockRewind,
  BookOpen01,
  Calendar,
  CheckDone01,
  Image01,
  Lightning01,
  Lock01,
  Monitor01,
  Server01,
} from "@untitledui/icons";
import { SidebarMenu } from "@decocms/ui/components/sidebar.tsx";
import { cn } from "@decocms/ui/lib/utils.ts";
import { PROJECT_APPS } from "@/components/projects/project-apps";
import { SidebarNavRow } from "./nav-row";
import { LAYOUT_TOUR_ANCHORS } from "@/components/layout-tour/anchors";
import { DESTINATION_ROUTE } from "@/hooks/use-destination-route";
import { useActivePanelTabId } from "@/layouts/main-panel-tabs/use-panel-navigate";
import { useProjectScope } from "@/hooks/use-project-scope";
import { agentHasClonableSource } from "@/lib/agent-capabilities";
import {
  keepAttachedPinnedViews,
  pinnedViewsOf,
} from "@/layouts/main-panel-tabs/attached-pinned-views";
import {
  formatPinnedViewTabId,
  parseAutomationTabId,
  parseBlogPostTabId,
} from "@/layouts/main-panel-tabs/tab-id";
import { isSurfaceTab } from "@/layouts/main-panel-tabs/source-system-tabs";
import { useTabLocked } from "./use-tab-locked";
import { useNavigateToAgent } from "@/hooks/use-navigate-to-agent";
import { useT } from "@/i18n/use-t.ts";
import { track } from "@/lib/posthog-client";
import { useLeafRoutePath } from "@/hooks/use-destination-route";
import { useProjectNativeViewPresence } from "@/layouts/main-panel-tabs/use-project-native-view-presence";
import {
  PROJECT_SIDEBAR_VIEW_IDS,
  isProjectNativeViewId,
  projectSidebarViewPresence,
  resolveProjectSidebarViews,
  offeredProjectSidebarViews,
  selectedProjectSidebarViews,
  type ProjectNativeViewId,
} from "@/layouts/main-panel-tabs/project-sidebar-views";
import { useOptimisticProjectSidebarViews } from "@/layouts/main-panel-tabs/optimistic-project-sidebar-views";
import { getDeterministicIcon } from "@/components/agent-icon";
import { resolveTabIcon } from "@/layouts/main-panel-tabs/resolve-tab-icon";
import { TabIconGlyph } from "@/layouts/main-panel-tabs/tab-icon-glyph";
import { useOrgFlag } from "@/hooks/use-organization-settings";
import { usePublicConfigOptional } from "@/hooks/use-public-config";
import { useConnections, useProjectContext } from "@/sdk";
import {
  editorAppRoute,
  findEditorConnection,
  isEditorAppRowActive,
  wellKnownEditorConnection,
} from "./editor-app-routes";

interface ProjectView {
  key: string;
  label: string;
  icon: ReactNode;
  panel: string;
  /** Tab ids this row owns — the RESOLVED id (`useActivePanelTabId`), not the
   *  raw path segment: a pinned view is `app:<connection>:<tool>` in the URL's
   *  search, and its segment is the bare word `app`, which matches nothing. */
  isActive: (tabId: string | undefined) => boolean;
  /** `data-tour` anchor, for the one row a product tour highlights. */
  dataTour?: string;
  /** Extra search for the navigation (editor v8's `view`). */
  search?: Record<string, unknown>;
}

/**
 * With `editor_v8`, the rows the deco Editor covers open its MCP App when the
 * org has an Editor connection (see `editor-app-routes.ts`). The connection
 * list suspends, so the native rows stand in while it loads. Flag off renders
 * exactly the native sidebar.
 */
export function ProjectNav({ onNavigate }: { onNavigate?: () => void }) {
  const editorV8 = useOrgFlag("editor_v8");
  if (!editorV8) return <ProjectNavRows onNavigate={onNavigate} />;
  return <EditorProjectNav onNavigate={onNavigate} />;
}

/** Editor v8 only. The built-in Editor connection wins over a manually added
 *  one: it needs no OAuth, so it never shows "Needs authorization". */
function EditorProjectNav({ onNavigate }: { onNavigate?: () => void }) {
  const { org } = useProjectContext();
  const origins = usePublicConfigOptional()?.mcpAppUrlOrigins;
  const wellKnown = wellKnownEditorConnection(org.id, origins);
  if (wellKnown) {
    return (
      <ProjectNavRows onNavigate={onNavigate} editorConnectionId={wellKnown} />
    );
  }
  return (
    <Suspense fallback={<ProjectNavRows onNavigate={onNavigate} />}>
      <EditorAppProjectNav onNavigate={onNavigate} />
    </Suspense>
  );
}

function EditorAppProjectNav({ onNavigate }: { onNavigate?: () => void }) {
  const connections = useConnections();
  const origins = usePublicConfigOptional()?.mcpAppUrlOrigins;
  return (
    <ProjectNavRows
      onNavigate={onNavigate}
      editorConnectionId={findEditorConnection(connections, origins)}
    />
  );
}

function ProjectNavRows({
  onNavigate,
  editorConnectionId,
}: {
  onNavigate?: () => void;
  /** Editor v8 only: the org's Editor MCP connection. */
  editorConnectionId?: string | null;
}) {
  const t = useT();
  const { project } = useProjectScope();
  const navigateToAgent = useNavigateToAgent();
  const leafPath = useLeafRoutePath();
  const activeTabId = useActivePanelTabId();
  const nativeViews = useProjectNativeViewPresence(project);
  const isLocked = useTabLocked();
  const optimisticSidebarViews = useOptimisticProjectSidebarViews(project?.id);
  const routeSearch = useSearch({ strict: false }) as Record<string, unknown>;

  if (!project) return null;

  const hasClonableSource = agentHasClonableSource(project.metadata);
  const presence = nativeViews.presence;
  const viewPresence = projectSidebarViewPresence(hasClonableSource, presence);
  const sidebarViews =
    optimisticSidebarViews ?? resolveProjectSidebarViews(project.metadata);
  const selectedViews = new Set(
    selectedProjectSidebarViews(
      sidebarViews,
      viewPresence,
      optimisticSidebarViews !== undefined
        ? 1
        : project.metadata.sidebarViewsVersion,
      // An edit in flight is the exact list the editor saw, offers included.
      optimisticSidebarViews !== undefined
        ? []
        : offeredProjectSidebarViews(
            project.metadata.sidebarViewsSeen,
            viewPresence,
          ),
    ),
  );

  const views: ProjectView[] = [];
  if (selectedViews.has("site-editor")) {
    /** One row for one surface. Preview, Content and Code are the same place
     *  seen three ways, so they are tabs on it rather than sibling rows, and
     *  the row stays runtime-agnostic: it lands on whatever session the project
     *  already has instead of pinning a mode the thread cannot change later. */
    views.push({
      key: "site-editor",
      label: t("sidebar.projectNav.siteEditor"),
      icon: <Monitor01 size={16} />,
      panel: "site-editor",
      /** Preview, Content and Code are three views of this one surface, so the
       *  row stays lit across all of them. */
      isActive: (tabId) => !!tabId && isSurfaceTab(tabId),
      dataTour: LAYOUT_TOUR_ANCHORS.siteEditor,
    });
  }
  const viewRows: Record<
    ProjectNativeViewId | "blog",
    Pick<ProjectView, "label" | "icon"> & Partial<Pick<ProjectView, "isActive">>
  > = {
    blog: {
      label: t("sidebar.projectNav.blog"),
      icon: <BookOpen01 size={16} />,
      /** The browser and one post's editor (`blog-post:<id>`) are one row. */
      isActive: (tabId) =>
        tabId === "blog" || parseBlogPostTabId(tabId) !== null,
    },
    assets: {
      label: t("common.mainPanelTabs.assets"),
      icon: <Image01 size={16} />,
    },
    releases: {
      label: t("common.mainPanelTabs.releases"),
      icon: <ClockRewind size={16} />,
    },
    hosting: {
      label: t("common.mainPanelTabs.hosting"),
      icon: <Server01 size={16} />,
    },
    e2e: {
      label: t("common.mainPanelTabs.e2e"),
      icon: <CheckDone01 size={16} />,
    },
    calendar: {
      label: t("common.mainPanelTabs.calendar"),
      icon: <Calendar size={16} />,
    },
    experiments: {
      label: t("common.mainPanelTabs.experiments"),
      icon: <Beaker02 size={16} />,
    },
  };
  /** In sidebar order, so Blog follows the Site Editor's v8 peers. */
  for (const viewId of PROJECT_SIDEBAR_VIEW_IDS) {
    if (viewId !== "blog" && !isProjectNativeViewId(viewId)) continue;
    if (!selectedViews.has(viewId)) continue;
    const row = viewRows[viewId];
    views.push({
      key: viewId,
      label: row.label,
      icon: row.icon,
      panel: viewId,
      isActive: row.isActive ?? ((tabId) => tabId === viewId),
    });
  }

  /**
   * The project's pinned app views — the one pin mechanism with a real writer
   * (Settings › Layout). A pin whose connection is no longer aggregated has no
   * toggle to turn it off, and `fetch_assets` is a retired admin view that the
   * native Assets row replaced, so neither becomes a stale navigation row.
   *
   * The panel id carries its own payload (`app:<connection>:<tool>`), which
   * `panelLocationForTab` expands into the segment plus its search — so these
   * need no special casing at the navigation call.
   */
  for (const pinned of keepAttachedPinnedViews(
    pinnedViewsOf(project),
    (project.connections ?? []).map((c) => c.connection_id),
  )) {
    if (pinned.toolName === "fetch_assets") continue;
    const panel = formatPinnedViewTabId(pinned.connectionId, pinned.toolName);
    const icon = resolveTabIcon({
      tabId: panel,
      kind: "expanded",
      iconUrl: pinned.icon,
      connections: [],
    });
    const label = pinned.label || pinned.toolName;
    const { IconComp: NameIcon } = getDeterministicIcon(label);
    views.push({
      key: `pinned:${pinned.connectionId}:${pinned.toolName}`,
      label,
      icon:
        icon.kind === "fallback" ? (
          <NameIcon size={16} />
        ) : (
          <TabIconGlyph icon={icon} />
        ),
      panel,
      isActive: (tabId) => tabId === panel,
    });
  }
  if (selectedViews.has("automations")) {
    views.push({
      key: "automations",
      label: t("sidebar.projectNav.automations"),
      icon: <Lightning01 size={16} />,
      panel: "automations",
      /** The list and one automation's detail (`automation:<id>`) are the same
       *  row. */
      isActive: (tabId) =>
        tabId === "automations" || parseAutomationTabId(tabId) !== null,
      dataTour: LAYOUT_TOUR_ANCHORS.automations,
    });
  }

  /** Editor v8: the rows the Editor app covers open it on their section. */
  for (const view of views) {
    const route = editorAppRoute(
      view.key,
      !!editorConnectionId,
      editorConnectionId,
    );
    if (!route) continue;
    view.panel = route.panel;
    view.search = { view: route.view };
    view.isActive = (tabId) =>
      isEditorAppRowActive(route, tabId, routeSearch.view);
  }

  const onProject = leafPath.startsWith(DESTINATION_ROUTE.projects);

  /** Each app wears its catalogue tile, as on the rail and the home; a pinned
   *  app keeps its own mark on a neutral tile. */
  const appIcon = (view: ProjectView) => {
    const app = PROJECT_APPS[view.key as keyof typeof PROJECT_APPS];
    return (
      <span
        className={cn(
          "flex size-5 shrink-0 items-center justify-center rounded-md [&_svg]:size-3",
          app ? app.tone : "bg-muted text-muted-foreground",
        )}
      >
        {/* `text-current`: the row greys out any icon without a colour of its own. */}
        {app ? <app.Icon size={12} className="text-current" /> : view.icon}
      </span>
    );
  };

  const rows = (
    <SidebarMenu className="gap-1">
      {views.map((view) => (
        <SidebarNavRow
          key={view.key}
          icon={appIcon(view)}
          label={view.label}
          dataTour={view.dataTour}
          isActive={onProject && view.isActive(activeTabId)}
          trailing={
            isLocked(view.panel) ? (
              <Lock01 size={14} className="text-muted-foreground" />
            ) : undefined
          }
          /** No `link`, so this renders a button: these resolve a SESSION,
           *  reusing an empty thread of the right runtime or minting one. The
           *  destination id is not knowable at render time, so there is no
           *  honest href to put here. The org-wide destinations above stay real
           *  anchors. */
          onSelect={() => {
            track("project_nav_clicked", { surface: view.key });
            navigateToAgent(project.id, {
              panel: view.panel,
              ...(view.search && { search: view.search }),
            });
            onNavigate?.();
          }}
        />
      ))}
    </SidebarMenu>
  );
  if (views.length === 0) return null;
  return (
    <div className="flex flex-col gap-1">
      {/* Same heading as the projects tree's sections. */}
      <div className="flex h-6 items-center px-2 group-data-[state=collapsed]/sidebar:hidden">
        <span className="truncate font-medium text-xs text-muted-foreground">
          {t("sidebar.projectNav.apps")}
        </span>
      </div>
      {rows}
    </div>
  );
}
