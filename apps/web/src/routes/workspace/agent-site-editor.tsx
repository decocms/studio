import { useEffect } from "react";
import { Outlet } from "@tanstack/react-router";
import { useOptionalChatTask } from "@/components/chat/context";
import { SiteDraftActions } from "@/components/site-draft-bar/site-draft-actions";
import { agentHasClonableSource } from "@/lib/agent-capabilities";
import { useSessionRuntime } from "@/hooks/use-session-runtime";
import { useLocalPreviewUrl } from "@/hooks/use-local-preview-url";
import {
  useActivePanelTabId,
  useMatchedMainView,
  usePanelNavigate,
} from "@/layouts/main-panel-tabs/use-panel-navigate";
import { useCurrentProjectEditorV8 } from "@/hooks/use-editor-v8-project";
import { WithEditorConnection } from "@/components/sidebar/editor-connection";
import {
  siteEditorAppRoute,
  type EditorAppRoute,
} from "@/components/sidebar/editor-app-routes";
import { shouldShowTerminalDrawer } from "@/layouts/main-panel-tabs/terminal-drawer-gate";
import { PreviewDrawerHost } from "@/layouts/main-panel-tabs/preview-drawer-host";
import { ProductionNotice } from "@/layouts/main-panel-tabs/production-notice";
import { useProductionGate } from "@/layouts/main-panel-tabs/use-production-gate";
import { PanelLoading } from "@/layouts/main-panel-boundary";
import { ChatLayout } from "@/components/chat-layout";
import { useVirtualMCP } from "@/sdk";
import { useDecoServeConnection } from "@/hooks/use-deco-serve-connection";
import { BlogDeepLinkHandoff } from "./blog-view-gate";

function SiteEditorDrawer() {
  const session = useOptionalChatTask();
  const entity = useVirtualMCP(session?.virtualMcpId);
  const activeTask = session?.activeTask;
  const activeTabId = useActivePanelTabId();
  const sessionRuntime = useSessionRuntime(entity?.id).runtime;
  const { url: localPreviewUrl } = useLocalPreviewUrl(entity?.id);
  const { connection: serveConnection } = useDecoServeConnection(
    entity?.id ?? session?.virtualMcpId,
  );
  const servingLocally = !!serveConnection;
  const showDrawer =
    !localPreviewUrl &&
    !servingLocally &&
    shouldShowTerminalDrawer({
      hasClonableSource:
        agentHasClonableSource(entity?.metadata) ||
        agentHasClonableSource(activeTask?.metadata),
      fastPreviewActive: sessionRuntime === "cms",
      mainTab: activeTabId ?? null,
    });
  return showDrawer ? <PreviewDrawerHost /> : null;
}

/** Preview, Content and Code share a route-owned topbar (the site's draft
 *  bar, also on Experiments and Calendar) and runtime context.
 *  The account-less `/site-editor` mounts this same app over a `deco serve`. */
export default function SiteEditorRoute() {
  const editorV8 = useCurrentProjectEditorV8();
  if (!editorV8) return <BuiltInSiteEditor />;
  return (
    <WithEditorConnection>
      {(editorConnectionId) => (
        <EditorAppSiteEditor editorConnectionId={editorConnectionId} />
      )}
    </WithEditorConnection>
  );
}

/** Editor v8: the Site Editor is the deco Editor MCP App. Without an Editor
 *  connection (or on a tab it does not cover) the built-in editor stays. */
function EditorAppSiteEditor({
  editorConnectionId,
}: {
  editorConnectionId: string | null | undefined;
}) {
  const { siteEditorView } = useMatchedMainView();
  if (editorConnectionId === undefined) return <PanelLoading />;
  const route = siteEditorAppRoute(siteEditorView, editorConnectionId);
  if (!route) return <BuiltInSiteEditor />;
  return <OpenEditorApp route={route} />;
}

/** Swaps the URL for the app's own (`/apps/<editor>/open_site_editor?view=…`),
 *  as the sidebar row does, so the tab, the active row and reloads agree.
 *  `thread`, `sidepanel` and `autosend` carry over, as on any panel switch. */
function OpenEditorApp({ route }: { route: EditorAppRoute }) {
  const { openPanel } = usePanelNavigate();
  // oxlint-disable-next-line ban-use-effect/ban-use-effect -- a redirect on mount
  useEffect(() => {
    openPanel(route.panel, {
      replace: true,
      search: (prev) => ({ ...prev, view: route.view }),
    });
    // openPanel is a new function each render; redirect once per target.
    // oxlint-disable-next-line react-hooks/exhaustive-deps
  }, [route.panel, route.view]);
  return <PanelLoading />;
}

function BuiltInSiteEditor() {
  return (
    <ChatLayout.Content
      actions={<SiteDraftActions />}
      drawer={<SiteEditorDrawer />}
    >
      <BlogDeepLinkHandoff>
        <SiteEditorBody />
      </BlogDeepLinkHandoff>
    </ChatLayout.Content>
  );
}

/** Nothing that reads or saves the site's content mounts on production. */
function SiteEditorBody() {
  const session = useOptionalChatTask();
  const gate = useProductionGate();
  if (gate === "pending") return <PanelLoading />;
  if (gate === "blocked" && session) {
    return <ProductionNotice virtualMcpId={session.virtualMcpId} />;
  }
  return <Outlet />;
}
