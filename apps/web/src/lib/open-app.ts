/** The app a route IS. `projectId` is null for the account-less
 *  `/site-editor` (`staticData.local`): the app is open, but no project (and
 *  no org) owns it, so it is marked on the rail.
 *  `connection` is set for a connection's app (a pinned view). */
export interface OpenApp {
  app: string;
  projectId: string | null;
  connection?: { id: string; toolName: string };
}

interface RouteMatchLike {
  staticData: {
    mainView?: string;
    siteEditorView?: string;
    local?: boolean;
  };
  params?: unknown;
}

/** Which app the matched routes are, a connection's app included, or null.
 *  The Site Editor's Preview, Content and Code tabs (`siteEditorView`) are
 *  all the Site Editor, in a project and in the account-less `/site-editor`.
 *  `isApp` is the launcher's catalogue and `connectionApp` the pinned view's
 *  tab id, passed in so this module does not depend on either. Pure and
 *  tested. */
export function openAppOf(
  matches: readonly RouteMatchLike[],
  isApp: (app: string) => boolean,
  connectionApp: (connectionId: string, toolName: string) => string,
): OpenApp | null {
  const match = matches.findLast((it) => it.staticData.mainView);
  if (!match) return null;
  const { mainView, siteEditorView, local } = match.staticData;
  if (!mainView) return null;
  const params = match.params as
    | { agentId?: string; connectionId?: string; toolName?: string }
    | undefined;
  const projectId = params?.agentId;
  if (
    projectId &&
    mainView === "app" &&
    params.connectionId &&
    params.toolName
  ) {
    return {
      app: connectionApp(params.connectionId, params.toolName),
      projectId,
      connection: { id: params.connectionId, toolName: params.toolName },
    };
  }
  const app = siteEditorView ? "site-editor" : mainView;
  if (!isApp(app)) return null;
  if (projectId) return { app, projectId };
  return local ? { app, projectId: null } : null;
}
