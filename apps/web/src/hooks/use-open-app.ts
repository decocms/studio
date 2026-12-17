import { useRouterState } from "@tanstack/react-router";
import { PROJECT_APPS } from "@/components/projects/project-apps";
import { formatPinnedViewTabId } from "@/layouts/main-panel-tabs/tab-id";
import { openAppOf, type OpenApp } from "@/lib/open-app";

/** The app the current route IS, a connection's app included, or null for a
 *  route with no launchable app. See `openAppOf`. */
export function useOpenApp(): OpenApp | null {
  return useRouterState({
    select: (state) =>
      openAppOf(
        state.matches,
        (app) => app in PROJECT_APPS,
        formatPinnedViewTabId,
      ),
    structuralSharing: true,
  });
}
