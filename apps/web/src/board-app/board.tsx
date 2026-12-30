/** The web's board page, in a router of its own: the board and its cards are
 *  here, and every other address opens in Studio. */
import { Suspense } from "react";
import { Page } from "@/components/page";
import { Panel } from "@/components/panel";
import {
  DESTINATION_ROUTE,
  PROJECT_ROUTE,
} from "@/hooks/use-destination-route";
import { useFeature, useFeaturesSettled } from "@/hooks/use-entitlements";
import { taskBoardItemsQueryOptions } from "@/hooks/use-task-board-items";
import { useT } from "@/i18n/use-t";
import { PanelLoading } from "@/layouts/main-panel-boundary";
import { TaskBoardPage } from "@/layouts/task-board";
import { taskBoardSearchShape } from "@/lib/legacy-workspace-search";
import { useStudioTools } from "@/lib/studio-tools";
import { ThemeProvider } from "@/providers/theme-provider";
import { ProjectContextProvider, useProjectContext } from "@/sdk";
import { useQuery } from "@tanstack/react-query";
import {
  createMemoryHistory,
  createRootRoute,
  createRoute,
  createRouter,
  RouterProvider,
} from "@tanstack/react-router";
import { Toaster } from "sonner";
import * as z from "zod";
import { openLink, studioOrigin } from "./host";
import { Notice } from "./notice";
import { boardSession, isOnBoard } from "./studio";

const rootRoute = createRootRoute({
  component: BoardFrame,
  errorComponent: ({ reset }) => (
    <Notice text="taskBoard.app.unavailable" onRetry={reset} />
  ),
});

const boardRoute = {
  getParentRoute: () => rootRoute,
  staticData: { mainView: "board" },
  // `boardOrg` shows staff another organization's board; this one has its own.
  validateSearch: z.object(taskBoardSearchShape).omit({ boardOrg: true }),
};

const routeTree = rootRoute.addChildren([
  createRoute({ ...boardRoute, path: DESTINATION_ROUTE.tasks }),
  createRoute({ ...boardRoute, path: PROJECT_ROUTE.tasks }),
]);

const BOARD_PATH =
  /^\/([^/]+)(?:\/projects\/([^/]+))?\/tasks(?:\/([^/]+))?\/?$/;

/** The address, when it is this board or one of its cards. */
function matchBoard(pathname: string): { card?: string } | null {
  const [, org, project, card] = BOARD_PATH.exec(pathname) ?? [];
  const { organization, projects } = boardSession();
  const isHere =
    org === organization.slug &&
    (!project || !projects || projects.some(({ id }) => id === project));
  return isHere ? { card } : null;
}

export function createBoard() {
  const { organization, projects } = boardSession();
  const { id, slug, name } = organization;
  const only = projects?.length === 1 ? projects[0] : undefined;
  const history = createMemoryHistory({
    initialEntries: [
      only ? `/${slug}/projects/${only.id}/tasks` : `/${slug}/tasks`,
    ],
  });
  history.block({
    blockerFn: ({ nextLocation }) => {
      if (matchBoard(nextLocation.pathname)) return false;
      openLink(nextLocation.href);
      return true;
    },
  });
  const router = createRouter({ routeTree, history });
  followLinks((href) => void router.navigate({ href }));

  return (
    <Suspense fallback={<PanelLoading />}>
      <ThemeProvider>
        <ProjectContextProvider
          org={{ id, slug, name, logo: null }}
          project={{ id, slug: "_org" }}
        >
          <RouterProvider router={router} />
          <Toaster />
        </ProjectContextProvider>
      </ThemeProvider>
    </Suspense>
  );
}

/** A frame has no tabs to open and must not leave the board, so a click on a
 *  link moves inside the board or goes through the host. */
function followLinks(navigate: (href: string) => void): void {
  const onClick = (event: MouseEvent) => {
    const link =
      event.target instanceof Element && event.target.closest("a[href]");
    if (!(link instanceof HTMLAnchorElement)) return;
    const href = link.getAttribute("href") ?? "";
    // The editor's own links are text until they are opened from its toolbar.
    if (link.isContentEditable || href.startsWith("#")) return;
    event.preventDefault();
    if (!href || !URL.canParse(href, studioOrigin)) return;
    const { origin, pathname, search } = new URL(href, studioOrigin);
    const here = origin === studioOrigin ? matchBoard(pathname) : null;
    if (here && (!here.card || isOnBoard(decodeURIComponent(here.card)))) {
      navigate(pathname + search);
    } else {
      openLink(href);
    }
  };
  document.addEventListener("click", onClick, { capture: true });
}

function BoardFrame() {
  const t = useT();
  const { org } = useProjectContext();
  const projects = boardSession().projects?.map(({ title }) => title);
  return (
    <Panel variant="plain" className="h-dvh">
      <Page.Breadcrumbs.Provider>
        <Page.Header
          breadcrumbs={[
            { key: "scope", label: projects?.join(", ") ?? org.name },
            { key: "page", label: t("sidebar.navDestinations.tasks") },
          ]}
        />
        <Panel.Content>
          <Suspense fallback={<PanelLoading />}>
            <BoardContent />
          </Suspense>
        </Panel.Content>
      </Page.Breadcrumbs.Provider>
    </Panel>
  );
}

function BoardContent() {
  const { locator } = useProjectContext();
  const studio = useStudioTools();
  const cards = useQuery(taskBoardItemsQueryOptions(locator, studio));
  const isInPlan = useFeature("kanban");
  const isPlanKnown = useFeaturesSettled();
  if (!isInPlan) return <Notice text="settings.paywall.serverRefusedFeature" />;
  if (cards.data && isPlanKnown) {
    return (
      <div className="flex h-full min-h-0 flex-col overflow-hidden">
        <TaskBoardPage />
      </div>
    );
  }
  if (!cards.error) return <PanelLoading />;
  return (
    <Notice
      text="taskBoard.app.unavailable"
      onRetry={() => void cards.refetch()}
    />
  );
}
