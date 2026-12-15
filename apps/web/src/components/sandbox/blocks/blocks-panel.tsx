import { Suspense, lazy, type ReactNode } from "react";
import { Spinner } from "@decocms/ui/components/spinner.tsx";
import { useProjectContext } from "@/sdk";
import { useSessionRuntime } from "@/hooks/use-session-runtime";
import { useChatTask } from "@/components/chat/context";
import { useSandboxEvents } from "@/components/sandbox/hooks/use-sandbox-events";
import { useSandboxLifecycle } from "@/components/sandbox/hooks/sandbox-lifecycle-context";
import { useSiteNamedRuleViews } from "@/components/sandbox/use-site-named-rule-views";
import { NamedRuleViewsProvider } from "@/components/sections-editor/named-rule-views";
import { useContentLink } from "@/components/sections-editor/content-link";
import { hasEditableDecoContent } from "@/components/sections-editor/page-list";
import {
  useDecofile,
  useDecofileCacheKey,
} from "@/components/sections-editor/use-decofile";
import { useLiveMeta } from "@/components/sections-editor/use-live-meta";
import {
  lastPreviewPageKey,
  readLastPreviewPage,
} from "@/components/sandbox/preview/last-preview-page";
import { useBlocksPreviewWorkspace } from "@/components/sandbox/blocks/blocks-preview-workspace-context";
import { GlobalLoaderEditor } from "@/components/sandbox/blocks/global-loader-editor";
import {
  resolveBlocksTabState,
  toBlocksQueryState,
} from "@/layouts/main-panel-tabs/blocks-tab-state";
import {
  BlocksEmptyState,
  BlocksErrorState,
  ContentBackendWaiting,
  isSiteNotOwned,
  SiteNotOwnedState,
} from "@/layouts/main-panel-tabs/blocks-tab-states";
import { useContentBackend } from "@/cms/use-content-backend";
import {
  isProtocolProject,
  isSandboxProtocol,
} from "@/components/sections-editor/content-backend";
import { isSandboxWarming } from "@/components/sandbox/content/content-sandbox-gate";
import { PanelLoading } from "@/layouts/main-panel-boundary";
import { isNoSchemaMeta } from "@/components/sections-editor/schemaless";
import { SchemalessEditor } from "@/components/sandbox/content/schemaless-editor";
import { useNewBlocksEditorState } from "@/hooks/use-new-blocks-editor";

const SectionsEditor = lazy(() =>
  import("@/components/sections-editor/sections-editor").then((m) => ({
    default: m.SectionsEditor,
  })),
);

export function BlocksPanel({
  virtualMcpId,
  externalSelection = null,
  onSectionPicked,
  onViewJsonFile,
}: {
  virtualMcpId: string;
  /**
   * Section selected via click-through from the preview iframe. `seq` is the
   * iframe's per-click counter — it makes two clicks on the same section two
   * distinct selections, so re-clicking one reopens its form.
   */
  externalSelection?: { index: number; seq: number } | null;
  /** A section picked in the list: the preview scrolls it into view. */
  onSectionPicked?: (index: number) => void;
  /**
   * Open the page's raw JSON in a side panel (Preview owns the slot). When
   * omitted the editor falls back to its local modal.
   */
  onViewJsonFile?: () => void;
}) {
  const namedRuleViews = useSiteNamedRuleViews();
  const { org } = useProjectContext();
  const contentLink = useContentLink();
  const { currentBranch, taskId } = useChatTask();
  const sandboxEvents = useSandboxEvents();
  const lifecycle = useSandboxLifecycle();
  const workspace = useBlocksPreviewWorkspace();
  const devServerReady = sandboxEvents.lifecycle.phase === "running";
  const previewUrl = lifecycle.previewUrl;
  // Not gated on the dev server: when it's down (crashed/paused) we read the
  // committed `.deco/*.gen.json` snapshot so the Blocks form editor still opens
  // (block edits persist to the FS). The live routes take over once it's up.
  const fetchParams = currentBranch
    ? {
        orgSlug: org.slug,
        virtualMcpId,
        branch: currentBranch,
        threadId: taskId ?? null,
        previewUrl,
      }
    : null;
  const contentBackend = useContentBackend(virtualMcpId, currentBranch);
  const decofile = useDecofile(fetchParams, { fetchEnabled: devServerReady });
  const editorScope = useDecofileCacheKey(fetchParams);
  const meta = useLiveMeta(fetchParams, { fetchEnabled: devServerReady });
  const state = resolveBlocksTabState({
    lifecyclePhase: sandboxEvents.lifecycle.phase,
    decofile: toBlocksQueryState(decofile),
    meta: toBlocksQueryState(meta),
    hasEditableContent: hasEditableDecoContent(decofile.data, meta.data),
    fastPreviewActive:
      useSessionRuntime(virtualMcpId).runtime === "cms" ||
      isProtocolProject(contentBackend),
    sandboxWarming:
      isSandboxProtocol(contentBackend) &&
      isSandboxWarming(sandboxEvents.lifecycle.phase),
  });

  // Which editor this site gets (v8: the new one) waits on the same
  // detection, so neither editor shows and then swaps to the other.
  const editorUndecided = useNewBlocksEditorState() === undefined;

  const panel = (children: ReactNode) => (
    <div data-testid="blocks-panel" className="h-full min-h-0 overflow-hidden">
      {children}
    </div>
  );

  // A v8 site another project owns: say where it's edited, never an error.
  if (isSiteNotOwned(contentBackend)) {
    return panel(<SiteNotOwnedState />);
  }
  // v7 or v8 can't be decided yet (its read is retried): wait, and say so.
  if (contentBackend.kind === "pending" && contentBackend.retrying) {
    return panel(<ContentBackendWaiting backend={contentBackend} />);
  }
  if (state.kind === "loading" || editorUndecided) {
    return panel(<PanelLoading />);
  }
  // No schema yet: the page (or any block) as plain fields, never an error.
  if (decofile.data && isNoSchemaMeta(meta.data)) {
    const target = workspace.state.target;
    const initialKey =
      target?.kind === "page" || target?.kind === "section" ? target.key : null;
    return panel(
      <SchemalessEditor
        key={
          contentBackend.kind === "legacy"
            ? (initialKey ?? "")
            : `${editorScope}:${initialKey ?? ""}`
        }
        orgSlug={org.slug}
        virtualMcpId={virtualMcpId}
        branch={currentBranch ?? ""}
        decofile={decofile.data}
        initialKey={initialKey}
        compact
      />,
    );
  }
  if (state.kind === "empty") return panel(<BlocksEmptyState />);
  if (state.kind === "error") {
    const retry = () => {
      if (state.source === "sandbox") {
        lifecycle.retry();
        return;
      }
      void Promise.all([decofile.refetch(), meta.refetch()]);
    };
    return panel(<BlocksErrorState source={state.source} onRetry={retry} />);
  }

  const editorPanel = (children: ReactNode) =>
    panel(<div className="h-full min-h-0">{children}</div>);

  // Blocks edits whatever page its sibling Preview canvas is on. The shared
  // workspace target is published by Preview; when Preview hasn't run yet,
  // fall back to the last visited page persisted for this project + branch.
  const target = workspace.state.target;

  // Loaders have their own editor (form + Run), not the sections editor.
  if (target?.kind === "loader" && decofile.data && meta.data) {
    return editorPanel(
      <GlobalLoaderEditor
        key={contentBackend.kind === "legacy" ? undefined : editorScope}
        orgSlug={org.slug}
        virtualMcpId={virtualMcpId}
        branch={currentBranch ?? ""}
        previewUrl={previewUrl ?? null}
        meta={meta.data}
        decofile={decofile.data}
        blockKey={target.key}
      />,
    );
  }

  const saved =
    target || !currentBranch
      ? null
      : readLastPreviewPage(
          lastPreviewPageKey(org.slug, virtualMcpId, currentBranch),
        );

  let currentPath = "/";
  let activePageBlockKey: string | null = null;
  let activeGlobalBlockKey: string | null = null;
  if (target?.kind === "page") {
    currentPath = target.path;
    activePageBlockKey = target.key;
  } else if (target?.kind === "section") {
    activeGlobalBlockKey = target.key;
  } else if (saved) {
    currentPath = saved.path;
    activePageBlockKey = saved.pageKey;
  }

  const editorKey = activePageBlockKey
    ? `page:${activePageBlockKey}`
    : activeGlobalBlockKey
      ? `section:${activeGlobalBlockKey}`
      : `path:${currentPath}`;

  return editorPanel(
    <Suspense
      fallback={
        <div className="h-full flex items-center justify-center">
          <Spinner className="size-5 text-muted-foreground" />
        </div>
      }
    >
      <NamedRuleViewsProvider value={namedRuleViews}>
        <SectionsEditor
          key={
            contentBackend.kind === "legacy"
              ? editorKey
              : `${editorScope}:${editorKey}`
          }
          orgSlug={org.slug}
          virtualMcpId={virtualMcpId}
          branch={currentBranch ?? ""}
          previewReady
          previewUrl={previewUrl ?? undefined}
          currentPath={currentPath}
          activePageBlockKey={activePageBlockKey}
          activeGlobalBlockKey={activeGlobalBlockKey}
          externalSelection={activeGlobalBlockKey ? null : externalSelection}
          onSectionPicked={activeGlobalBlockKey ? undefined : onSectionPicked}
          initialEditSeo={
            !!activePageBlockKey &&
            workspace.state.editSeoPageKey === activePageBlockKey
          }
          onExitSeo={workspace.consumeEditSeo}
          onVariantPreviewOverride={workspace.setVariantOverride}
          onFocusedBlockChange={workspace.setFocusedBlock}
          onViewJsonFile={onViewJsonFile}
          contentLink={contentLink}
        />
      </NamedRuleViewsProvider>
    </Suspense>,
  );
}
