import type { CSSProperties } from "react";
import type { TranslationKey } from "@/i18n/use-t.ts";
import type { PageEntry } from "@/components/sections-editor/page-list";
import type { LastPreviewPage } from "./last-preview-page";
import type { OptionSource } from "./path-param-picker";
import type { SavedRunnableEntry } from "@/components/sandbox/content/runnable-catalog";
import { LayoutAlt01 } from "@untitledui/icons";
import {
  Popover,
  PopoverContent,
  PopoverTrigger,
} from "@decocms/ui/components/popover.tsx";
import {
  Command,
  CommandInput,
  CommandList,
  CommandGroup,
  CommandItem,
  CommandEmpty,
} from "@decocms/ui/components/command.tsx";
import { Button } from "@decocms/ui/components/button.tsx";
import { useState, useRef, useEffect, useEffectEvent } from "react";
import { Spinner } from "@decocms/ui/components/spinner.tsx";
import { useChatTask, useOptionalChatStream } from "@/components/chat/context";
import { useProjectContext } from "@/sdk";
import { useSandboxLifecycle } from "@/components/sandbox/hooks/sandbox-lifecycle-context";
import { useVirtualMCPNonBlocking } from "@/sdk";
import { resolvePreviewDisplay } from "./preview-display";
import { PullRequestPreviewPill } from "./pull-request-preview-pill";
import { useIframeLoadRecovery } from "./preview-iframe-recovery";
import { PreviewProgressBar } from "./preview-progress-bar";
import { OtherChatNotice } from "./other-chat-notice";
import { watchServeContentReload } from "./serve-content-reload";
import { guardFrameFocus } from "./preview-focus-guard";
import { useSessionRuntime } from "@/hooks/use-session-runtime";
import { useLocalPreviewUrl } from "@/hooks/use-local-preview-url";
import { useLocalStorage } from "@/hooks/use-local-storage";
import { LOCALSTORAGE_KEYS } from "@/lib/localstorage-keys";
import { resolveCmsMode } from "@decocms/shared/sdk/types";
import { useIsMobile } from "@decocms/ui/hooks/use-mobile.ts";
import { useT } from "@/i18n/use-t.ts";

import {
  Code01,
  CursorClick01,
  LinkExternal01,
  ChevronDown,
  Database01,
  Globe01,
  Plus,
  Monitor04,
  Phone02,
  Tablet01,
} from "@untitledui/icons";
import { cn } from "@decocms/ui/lib/utils.ts";
import { INSET_FOCUS_RING } from "@decocms/ui/lib/focus-ring.ts";
import {
  Tooltip,
  TooltipContent,
  TooltipTrigger,
} from "@decocms/ui/components/tooltip.tsx";
import { ToolbarIconButton } from "@/components/toolbar-icon-button";
import { Panel } from "@/components/panel";
import {
  useDecofile,
  useDecofileCacheKey,
  useEnsureDecofileBlocks,
  useLoadDecofileBlock,
} from "@/components/sections-editor/use-decofile";
import {
  inlinePageOverrideParams,
  withVariantMatcherOverride,
} from "@/components/sections-editor/variant-matcher-override";
import {
  buildServeDraftPointer,
  withForcedVariantsInDraftUrl,
} from "@/components/sections-editor/variant-draft-pointer";
import { useDecoServeConnection } from "@/hooks/use-deco-serve-connection";
import { useLiveMeta } from "@/components/sections-editor/use-live-meta";
import {
  extractGlobalSections,
  extractPages,
  findPageForPathOrFirst,
  previewPageForBlock,
  type GlobalSectionEntry,
} from "@/components/sections-editor/page-list";
import {
  fillPathTemplate,
  normalizePagePath,
  splitPathTemplate,
  validatePagePath,
} from "@/components/sections-editor/page-path-utils";
import { findLivePageResolveType } from "@/components/sections-editor/section-catalog";
import {
  buildGlobalSectionPreviewUrl,
  buildPageRenderRequest,
  DRAFT_OFF,
  draftPointerOf,
  resolveSectionPreviewBase,
  withDraftPointer,
} from "@/components/sections-editor/section-preview-url";
import { useFastPreviewDraftUrl } from "@/components/sections-editor/use-fast-preview-draft-url";
import {
  confirmPreviewReloaded,
  contentSyncScope,
  registerContentPreview,
  useContentSyncBusy,
  useContentSyncState,
} from "@/components/sections-editor/content-sync";
import { toast } from "sonner";
import {
  VISUAL_EDITOR_SCRIPT,
  VisualEditorPayloadSchema,
  type VisualEditorPayload,
} from "./visual-editor-script";
import { CMS_EDITOR_SCRIPT, CmsEditorPayloadSchema } from "./cms-editor-script";
import { StudioChannelHost } from "./studio-channel-host";
import { parseSections } from "@/components/sections-editor/parse-sections";
import { resolveSectionCandidates } from "./section-candidates";
import { getPageVariantSectionsAt } from "@/components/sections-editor/page-variants";
import { VisualEditorPrompt } from "./visual-editor-prompt";
import {
  useSandboxEvents,
  useSandboxReloadHandler,
} from "../hooks/use-sandbox-events";
import { SandboxStateCard } from "./state-card";
import {
  lastPreviewPageKey,
  readLastPreviewPage,
  writeLastPreviewPage,
} from "./last-preview-page";
import { derivePhaseProgress } from "./derive-phase-progress";
import { usePreviewNavigateHandler } from "./preview-navigate-request";
import {
  classifyParamKinds,
  collectPageLoaderResolveTypes,
  commercePlatformsFromLoaders,
  resolveOptionSources,
} from "./path-param-picker";
import {
  PathParamAutoFill,
  PathParamPickerChip,
} from "./path-param-picker-chip";
import { PathParamInput } from "./path-param-input";
import { blogPathOptions } from "./blog-path-options";
import { BlogPathParamChip } from "./blog-path-param-chip";
import { buildPreviewLabel } from "./preview-label";
import {
  cmsEditorActivation,
  showPageSelector,
  showPreviewToolbarFor,
  visualEditorActivation,
} from "./cms-controls";
import {
  PageSchemaNotReadyError,
  useCreatePage,
} from "@/components/sections-editor/use-create-page";
import { CreatePageModal } from "@/components/sections-editor/create-page-modal";
import { sleep } from "@decocms/shared/std";
import {
  listSavedRunnables,
  manifestLoaderResolveTypes,
} from "@/components/sandbox/content/runnable-catalog";
import { track } from "@/lib/posthog-client";
import { useBlocksPreviewWorkspace } from "@/components/sandbox/blocks/blocks-preview-workspace-context";
import { BlocksPanel } from "@/components/sandbox/blocks/blocks-panel";
import {
  PageJsonPanel,
  type PageJsonPanelHandle,
} from "@/components/sandbox/blocks/page-json-panel";
import {
  ResizableHandle,
  ResizablePanel,
  ResizablePanelGroup,
  type PanelImperativeHandle,
} from "@/components/resizable";
import {
  defaultPreviewEditingMode,
  isBlocksEditingEnabled,
  resolveEffectivePreviewEditingMode,
  toggleBlocksEditingMode,
  toggleVisualEditingMode,
  type PreviewEditingMode,
} from "./editing-mode";
import {
  contentMode,
  hostedDraftSession,
  isProtocolProject,
  servePreviewUrl,
} from "@/components/sections-editor/content-backend";
import { useContentBackend } from "@/cms/use-content-backend";
import { useBlocksV8Project } from "@/hooks/use-blocks-v8-project";
import {
  useContentRevision,
  useProtocolDraftRead,
} from "@/cms/content-protocol-api";
import {
  publishPreviewDraft,
  useHeldPreviewRevision,
} from "@/components/sections-editor/preview-draft-link";
import { hostedPreviewUrls } from "./hosted-preview-urls";
import { isContentEditingEnabled } from "@/layouts/main-panel-tabs/content-editing-gate";
import {
  type PreviewDeviceSize,
  defaultPreviewDeviceSize,
  withDeviceHint,
} from "./device-hint";
import { MobileAppPreviewButton } from "./mobile-app-preview-button";
import { mobileAppConfig } from "@decocms/shared/mobile-app";
import { PreviewAsControl } from "./preview-as-control";
import {
  hasPreviewOptions,
  type PreviewOptions,
  withPreviewOptions,
  withPreviewOptionsInDraftUrl,
} from "@/components/sections-editor/preview-link";
import {
  NAMED_RULE_KINDS,
  namedRuleSupport,
  NAMED_RULE_BLOCKS,
  readNamedRuleValues,
} from "@/components/sections-editor/named-rules";
import {
  type FrameSwap,
  frameNavigationLoaded,
  HELD_NAVIGATION_RELEASE_MS,
  type HeldFrameNavigation,
  nextFrameNavigation,
  nextFrameSwap,
} from "./frame-navigation";
import { useFrameworkRoutes } from "./use-framework-routes";
import { usePackagePath } from "@/components/sections-editor/use-package-path";

/** Delay before navigating to a newly created page, giving the dev server time to route it. */
const DEV_SERVER_SETTLE_MS = 500;

/**
 * Logical viewport dimensions per device, matching the legacy admin. The iframe
 * always renders the page at this fixed logical size and is then scaled down
 * with a CSS transform to fit the available canvas width — so widening the
 * blocks panel shrinks a faithful proportional miniature of the full layout
 * instead of reflowing the responsive breakpoints (desktop) or clipping the
 * frame (mobile/tablet).
 */
const PREVIEW_VIEWPORTS: Record<
  PreviewDeviceSize,
  { width: number; height: number }
> = {
  mobile: { width: 412, height: 823 }, // Moto G Power
  tablet: { width: 1024, height: 1366 }, // iPad Pro
  desktop: { width: 1280, height: 800 }, // MacBook Pro 14
};

/** Px inset so the scaled frame's border doesn't sit flush against the canvas edge. */
const PREVIEW_OFFSET = 1;

const DEVICE_CYCLE: PreviewDeviceSize[] = ["desktop", "mobile", "tablet"];
const EDITING_MODES: PreviewEditingMode[] = ["preview", "visual", "blocks"];

// Device labels are resolved per-render in the component to use t()
const DEVICE_LABEL_KEYS: Record<PreviewDeviceSize, TranslationKey> = {
  mobile: "sandbox.preview.deviceMobile",
  tablet: "sandbox.preview.deviceTablet",
  desktop: "sandbox.preview.deviceDesktop",
};

/**
 * Force `__decoFBT=0` and `__deco_ssr=1` on the preview URL — `__decoFBT=0`
 * disables deco's loader/block-tree cache so edits render immediately in the
 * iframe (same param the "Open result in new tab" invoke path sets, see
 * `buildInvokeRunUrl`); `__deco_ssr=1` forces server-side rendering for the
 * iframe. Passes `null` through so it can wrap the whole `iframeSrc`
 * computation regardless of mode, and falls back to the unmodified `url` on a
 * malformed input instead of throwing.
 */
export function withDecoFBT(url: string | null): string | null {
  if (!url) return null;
  try {
    const parsed = new URL(url, window.location.href);
    parsed.searchParams.set("__decoFBT", "0");
    parsed.searchParams.set("__deco_ssr", "1");
    return parsed.href;
  } catch {
    return url;
  }
}

/** Origin of the preview iframe's own site, or `null` if `previewUrl` is unset/invalid. */
function previewOrigin(previewUrl: string | null): string | null {
  if (!previewUrl) return null;
  try {
    return new URL(previewUrl, window.location.href).origin;
  } catch {
    return null;
  }
}

/**
 * Resolves `path` against `base` (both come from the sandbox daemon /
 * production preview server, so treat as untrusted), or `null` on a
 * malformed value instead of throwing mid-render — same defensive shape as
 * `previewOrigin` above.
 */
export function resolvePreviewUrl(path: string, base: string): string | null {
  try {
    return new URL(path, base).href;
  } catch {
    return null;
  }
}

/** A pinned Fast Preview draft URL, tagged with the path it was latched at. */
export interface PinnedDraft {
  path: string;
  url: string;
}

/**
 * Fast Preview in-place pinning decision (pure; see the `pinnedDraftUrlRef`
 * usage below).
 *
 * While editing in place the frame's URL is frozen so autosave version bumps
 * (`?__draft=…@<sha>`) don't reload it mid-edit. But a real page switch changes
 * the path, and that MUST re-latch: otherwise the frame stays frozen on the old
 * page and the only thing left to show the new one is the heavy
 * `/live/previews` in-place POST — which carries the whole decofile and hangs
 * on large sites (farmrio), so the preview appears stuck on the first page.
 *
 * So: re-latch on the first grant AND on any path change; keep the pin for
 * same-path version bumps. When not editing in place, track the live draft.
 */
export function resolveInPlaceDraftUrl(
  prev: PinnedDraft | null,
  input: {
    inPlaceRenderActive: boolean;
    draftPreviewUrl: string | null;
    resolvedPath: string;
  },
): { pin: PinnedDraft | null; effective: string | null } {
  if (!input.inPlaceRenderActive) {
    const pin = input.draftPreviewUrl
      ? { path: input.resolvedPath, url: input.draftPreviewUrl }
      : null;
    return { pin, effective: input.draftPreviewUrl };
  }
  if (input.draftPreviewUrl !== null && prev?.path !== input.resolvedPath) {
    const pin = { path: input.resolvedPath, url: input.draftPreviewUrl };
    return { pin, effective: pin.url };
  }
  return { pin: prev, effective: prev?.url ?? null };
}

/** In-place render signature: `nav` = which page/path, `content` = the decofile. */
export interface RenderSig {
  nav: string;
  content: string;
}

/**
 * Whether an in-place `/live/previews` render should fire (pure).
 *
 * A page/path switch (nav change) is shown by re-navigating the frame — see
 * {@link resolveInPlaceDraftUrl} — so it must NOT POST a render. Only a content
 * edit on the SAME page renders in place. The first observation and any nav
 * change just establish a baseline.
 */
export function shouldInPlaceRender(
  prev: RenderSig | null,
  next: RenderSig,
): boolean {
  if (!prev || prev.nav !== next.nav) return false;
  return prev.content !== next.content;
}

/**
 * Relevance score for a page-picker hit against a lowercased query `q`.
 * Higher is better; `0` means no match. Ranks closer/more-specific matches
 * first so `/masculino` beats `/joias/colares/masculino` for the query
 * "masculino", instead of falling back to alphabetical order by title.
 */
function pageMatchScore(name: string, path: string, q: string): number {
  const n = name.toLowerCase();
  const p = path.toLowerCase();
  const segments = p.split("/").filter(Boolean);
  const textScore = (text: string): number => {
    if (text === q) return 100;
    const idx = text.indexOf(q);
    if (idx === -1) return 0;
    let s = 40;
    if (idx === 0)
      s += 30; // starts with the query
    else if (/[\s/-]/.test(text[idx - 1] ?? "")) s += 20; // segment boundary
    s += Math.round((q.length / text.length) * 20); // query covers more = closer
    return s;
  };
  let score = Math.max(textScore(n), textScore(p));
  if (segments.at(-1) === q)
    score = Math.max(score, 95); // query is the path's leaf segment
  else if (segments.includes(q)) score = Math.max(score, 90); // whole segment
  return score;
}

/**
 * Reload the iframe in place; falls back to reassigning `src` when the
 * iframe's live location is cross-origin (sandbox preview domain) and
 * `.reload()` throws.

/**
 * Reload the iframe in place; falls back to reassigning `src` when the
 * iframe's live location is cross-origin (sandbox preview domain) and
 * `.reload()` throws.
 */
/** How long a v7 page has to acknowledge a self-reload before the frame is reloaded from outside. */
const SELF_RELOAD_ACK_MS = 400;

function reloadIframeOrFallback(
  iframe: HTMLIFrameElement,
  fallbackSrc: string | null,
) {
  try {
    iframe.contentWindow?.location.reload();
  } catch {
    if (fallbackSrc) iframe.src = fallbackSrc;
  }
}

export function PreviewContent({ virtualMcpId }: { virtualMcpId: string }) {
  const t = useT();
  const isMobile = useIsMobile();
  // Page tools share the toolbar on every screen; standalone views render them inline.
  const {
    currentBranch: branch,
    taskId: activeTaskId,
    virtualMcpId: sessionAgentId,
  } = useChatTask();
  /** Visual editing asks the chat about a clicked element: none without one
   *  (the account-less `/site-editor`). */
  const hasChat = !!useOptionalChatStream();
  const workspace = useBlocksPreviewWorkspace();
  const agent = useVirtualMCPNonBlocking(
    sessionAgentId === virtualMcpId ? virtualMcpId : null,
  );
  /** THIS session's runtime, off the thread's own immutable stamp — the one
   *  thread-aware gate, scoped to this agent's entity by the id match. */
  const session = useSessionRuntime(virtualMcpId);
  /** Settings › CMS for this project. `off` is the one thing that keeps a CMS
   *  session out of the blocks editor below. */
  const cmsMode = resolveCmsMode(agent?.metadata?.ui?.layout ?? null);
  const contentEditingEnabled = isContentEditingEnabled(cmsMode);
  const blocksEditingEnabled = isBlocksEditingEnabled({
    contentEditingEnabled,
    isMobile,
  });

  /** Singular: Visual and Blocks cannot both be active, while device size is
   *  independent and survives a switch. Blocks starts open whenever the shared
   *  Content gate and desktop constraint allow it. */
  const [defaultEditingMode] = useState<PreviewEditingMode>(() =>
    defaultPreviewEditingMode({ cmsMode, isMobile }),
  );
  /** `null` until the user picks a mode, so the gated default above still
   *  applies on a first visit instead of being frozen into storage. */
  const [storedEditingMode, setEditingMode] =
    useLocalStorage<PreviewEditingMode | null>(
      LOCALSTORAGE_KEYS.previewEditingMode(virtualMcpId),
      (existing) =>
        existing && EDITING_MODES.includes(existing) ? existing : null,
    );
  const editingMode = storedEditingMode ?? defaultEditingMode;
  /** Settings › Preview › Mobile app: the canvas only approximates the app. */
  const mobileApp = mobileAppConfig(agent?.metadata);
  /** `null` until the user picks a size, like the editing mode above, so the
   *  default follows the project (a mobile app opens on mobile). A mobile
   *  app keeps its own key: the old initializer stored `desktop` for every
   *  canvas opened before, which would otherwise win over that default. */
  const [storedDeviceSize, setPreviewDeviceSize] =
    useLocalStorage<PreviewDeviceSize | null>(
      LOCALSTORAGE_KEYS.previewDeviceSize(virtualMcpId, !!mobileApp),
      (existing) =>
        existing && DEVICE_CYCLE.includes(existing) ? existing : null,
    );
  const previewDeviceSize =
    storedDeviceSize ?? defaultPreviewDeviceSize(!!mobileApp);
  const [visualElement, setVisualElement] =
    useState<VisualEditorPayload | null>(null);
  /**
   * Section selected via click-through from the preview iframe. Carries the
   * iframe's per-click counter so that re-clicking the SAME section is still a
   * new selection — without it, reopening a section the editor had navigated
   * away from looked like "no change" and silently did nothing.
   */
  const [cmsSelectedSection, setCmsSelectedSection] = useState<{
    index: number;
    seq: number;
  } | null>(null);
  const previewIframeRef = useRef<HTMLIFrameElement>(null);
  const blocksPanelRef = useRef<PanelImperativeHandle>(null);
  // Raw Page JSON side panel open state; the page it shows follows currentPageKey.
  const [jsonPanelOpen, setJsonPanelOpen] = useState(false);
  const jsonPanelHandleRef = useRef<PageJsonPanelHandle>(null);
  const closeJsonPanel = () => {
    jsonPanelHandleRef.current?.flush();
    setJsonPanelOpen(false);
  };
  const toggleJsonPanel = () =>
    setJsonPanelOpen((open) => {
      if (open) jsonPanelHandleRef.current?.flush();
      return !open;
    });
  // Live canvas size, used to scale the fixed-width frame to fit.
  const [canvasSize, setCanvasSize] = useState({ width: 0, height: 0 });

  // Pages dropdown in URL bar
  const [pagesOpen, setPagesOpen] = useState(false);
  // "Preview as": a moment and forced A/B tests, for this preview only.
  const [previewOptions, setPreviewOptions] = useState<PreviewOptions>({});
  const [pagesSearch, setPagesSearch] = useState("");
  const pagesListRef = useRef<HTMLDivElement>(null);
  const [createPageDialogOpen, setCreatePageDialogOpen] = useState(false);
  const [createPageError, setCreatePageError] = useState<string | undefined>();
  const [activeGlobalSection, setActiveGlobalSection] =
    useState<GlobalSectionEntry | null>(null);
  /** Decofile key of the global loader open in the Blocks panel, if any. */
  const [activeLoaderKey, setActiveLoaderKey] = useState<string | null>(null);
  /** Overrides iframe src for global-section live previews (stable URL, not recomputed). */
  const [directPreviewUrl, setDirectPreviewUrl] = useState<string | null>(null);

  // Current iframe path (for sections editor)
  const [currentPath, setCurrentPath] = useState(() =>
    workspace.state.target?.kind === "page" ? workspace.state.target.path : "/",
  );
  /** Explicit page block key from the page picker; disambiguates duplicate paths. */
  const [pinnedPageKey, setPinnedPageKey] = useState<string | null>(() =>
    workspace.state.target?.kind === "page" ? workspace.state.target.key : null,
  );
  /** User-provided values for `:param` tokens in path templates, keyed by page block key. */
  const [pathParamsByPage, setPathParamsByPage] = useState<
    Record<string, Record<string, string>>
  >({});

  // Instant click feedback: set the moment a page/section is picked, cleared
  // when the iframe's onLoad fires. Without this the click has no visible
  // effect until the new page finishes fetching, so it feels unresponsive.
  const [navigating, setNavigating] = useState(false);
  const navTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const beginNavigation = () => {
    setNavigating(true);
    // The page about to load may take focus from the field being edited.
    if (previewIframeRef.current) guardFrameFocus(previewIframeRef.current);
    if (navTimerRef.current) clearTimeout(navTimerRef.current);
    // Safety net: clear the indicator even if onLoad never fires (network
    // failure, cross-origin redirect) so it can't get stuck on forever.
    navTimerRef.current = setTimeout(() => setNavigating(false), 15000);
  };
  const endNavigation = () => {
    if (navTimerRef.current) {
      clearTimeout(navTimerRef.current);
      navTimerRef.current = null;
    }
    setNavigating(false);
  };

  // SEO panel state

  const { org } = useProjectContext();

  const vmEvents = useSandboxEvents();
  const lifecycle = useSandboxLifecycle();
  const vmEntry = lifecycle.vmEntry;
  const lifecyclePhase = vmEvents.lifecycle.phase;
  /**
   * Local mode: the pasted tunnel stands in for the managed sandbox dev server.
   * It replaces `previewUrl` everywhere below — the CMS reads, the preview
   * iframe, and the editor bridge all target it — and the boot gating is
   * bypassed (the tunnel is already up), so no pod ever boots.
   */
  const { url: tunnelUrl } = useLocalPreviewUrl(virtualMcpId);
  /**
   * A connected `deco serve` (content protocol) stands in the same way: its
   * app preview is the dev server on this machine. The protocol never runs
   * site code, so nothing renders in place: the frame is the real app.
   */
  const contentBackend = useContentBackend(virtualMcpId, branch);
  const { connection: serveConnection } = useDecoServeConnection(virtualMcpId);
  const v8 = useBlocksV8Project(virtualMcpId);
  const previewMode = contentMode({
    hasServeConnection: !!serveConnection,
    runtime: session.runtime,
  });
  // The protocol never runs site code; nor does a v8 project whose backend
  // hasn't answered yet (only a v8 project is ever `pending`).
  const runsSiteCode =
    !isProtocolProject(contentBackend) && contentBackend.kind !== "pending";
  const localPreviewUrl = servePreviewUrl(contentBackend) ?? tunnelUrl;
  const previewUrl = localPreviewUrl ?? lifecycle.previewUrl;
  const devServerReady = !!localPreviewUrl || lifecyclePhase === "running";

  // Live production URL of the linked site, persisted on the agent's
  // `metadata.previewServerUrl` at import time (deco.cx reports the real domain,
  // which can be a custom one — so we store it rather than guess it). Used as a
  // published-site fallback while the sandbox provisions (non-blocking) instead
  // of a blank overlay. `null` (no field, or a site imported before this was
  // persisted) → the original blocking overlay is kept.
  const previewServerUrl =
    agent?.id === virtualMcpId ? session.previewServerUrl : null;
  const fastPreviewEnabled =
    !localPreviewUrl && agent?.id === virtualMcpId && session.runtime === "cms";
  /** This project defaults to CMS — the question `fastPreviewEnabled` answers for the SESSION. */
  const projectDefaultsToCms = session.projectDefault === "cms";

  // Base for the `/live/previews` global-section render: production under Fast Preview (no dev server), else the sandbox dev server.
  const sectionPreviewBase = runsSiteCode
    ? resolveSectionPreviewBase({
        sandboxUrl: previewUrl,
        previewServerUrl,
        fastPreviewActive: fastPreviewEnabled,
      })
    : null;

  // Decofile pages/global sections for the URL bar dropdown. Not gated on the
  // dev server: when it's down we read the committed `.deco/*.gen.json` snapshot
  // so the dropdown still lists pages; the live routes take over once it's up.
  // (The inline CMS overlay still needs the dev server — it edits the page
  // rendered inside the iframe, which the dev server serves.)
  const decofileParams =
    virtualMcpId && branch
      ? {
          orgSlug: org.slug,
          virtualMcpId,
          branch,
          threadId: activeTaskId ?? null,
          previewUrl,
        }
      : null;
  const decofileQuery = useDecofile(decofileParams, {
    fetchEnabled: devServerReady,
  });
  const metaQuery = useLiveMeta(decofileParams, {
    fetchEnabled: devServerReady,
  });
  const decofile = decofileQuery.data;
  const meta = metaQuery.data;
  const pages = decofile
    ? extractPages(decofile, meta).sort((a, b) => a.name.localeCompare(b.name))
    : [];
  const createPageParams =
    virtualMcpId && branch ? { orgSlug: org.slug, virtualMcpId, branch } : null;
  const createPage = useCreatePage(createPageParams);
  const loadBlock = useLoadDecofileBlock(createPageParams);
  const globalSections =
    decofile && meta ? extractGlobalSections(decofile, meta) : [];
  const globalLoaders =
    runsSiteCode && decofile && meta
      ? listSavedRunnables(meta, decofile, "loaders")
      : [];
  const filteredPages = !pagesSearch
    ? pages
    : (() => {
        const q = pagesSearch.toLowerCase();
        // Stable sort keeps `pages`' alpha order as tie-break; shorter path wins.
        return pages
          .map((page) => ({
            page,
            score: pageMatchScore(page.name, page.path, q),
          }))
          .filter(({ score }) => score > 0)
          .sort(
            (a, b) =>
              b.score - a.score || a.page.path.length - b.page.path.length,
          )
          .map(({ page }) => page);
      })();
  const filteredGlobalSections = globalSections.filter((section) => {
    if (!pagesSearch) return true;
    const q = pagesSearch.toLowerCase();
    return (
      section.name.toLowerCase().includes(q) ||
      section.key.toLowerCase().includes(q) ||
      section.resolveType.toLowerCase().includes(q)
    );
  });
  const visibleGlobalLoaders = blocksEditingEnabled ? globalLoaders : [];
  const filteredGlobalLoaders = visibleGlobalLoaders.filter((loader) => {
    if (!pagesSearch) return true;
    const q = pagesSearch.toLowerCase();
    return (
      loader.title.toLowerCase().includes(q) ||
      loader.key.toLowerCase().includes(q) ||
      loader.resolveType.toLowerCase().includes(q)
    );
  });
  const activeLoader = activeLoaderKey
    ? (globalLoaders.find((loader) => loader.key === activeLoaderKey) ?? null)
    : null;
  const normPath = normalizePagePath;
  // A loader isn't a page: null `currentPage` so the publish effect skips it.
  const currentPage =
    activeGlobalSection || activeLoaderKey
      ? null
      : findPageForPathOrFirst(pages, currentPath, pinnedPageKey);

  const currentPageKey = currentPage?.key ?? null;
  /**
   * The block the JSON view shows: the global section when one is open —
   * either as its own destination or opened from inside a page — otherwise the
   * page itself. It follows the form, not the route.
   */
  const jsonBlockKey =
    workspace.state.target?.kind === "section"
      ? workspace.state.target.key
      : (workspace.state.focusedBlockKey ?? currentPageKey);
  const currentPagePath = currentPage?.path ?? null;

  // Path templates: pages like `/blog/:slug` expose inputs in the page popover. `currentPath` keeps the template (so the page stays matched); the
  // iframe navigates to the template with the user's values filled in.
  // Special selectors for path params: each `:param`/`*` is classified from the
  // loaders the current page uses (product/category, app-agnostic) and bound to
  // whatever product-search / category loader the running site actually ships.
  // A param with no resolvable source keeps the plain inline input.
  const pathParamSources: Record<string, OptionSource[]> = {};
  if (runsSiteCode && devServerReady && previewUrl && meta && decofile) {
    const manifestLoaders = manifestLoaderResolveTypes(meta, "loaders");
    const pageBlock = currentPageKey ? decofile[currentPageKey] : undefined;
    const pageLoaders = collectPageLoaderResolveTypes(
      pageBlock,
      decofile,
      (rt) => manifestLoaders.has(rt),
    );
    // The page's commerce platform (e.g. magento) — so option sources don't
    // invoke a competing vendor's loader that merely exists in the manifest.
    const platforms = commercePlatformsFromLoaders(pageLoaders);
    for (const token of splitPathTemplate(currentPath)) {
      if (token.type !== "param") continue;
      const kinds = classifyParamKinds(currentPath, token.name, pageLoaders);
      const sources = resolveOptionSources(kinds, manifestLoaders, platforms);
      if (sources.length > 0) pathParamSources[token.name] = sources;
    }
  }
  // Blog routes have no store loader to pick from: offer the blog's own posts,
  // categories and authors, and open on the newest post until one is picked.
  const blogPathOptionsFor = (path: string) =>
    decofile ? blogPathOptions(decofile, path, meta) : [];
  const blogOptions = currentPageKey ? blogPathOptionsFor(currentPath) : [];
  const pathParamValues =
    (currentPageKey ? pathParamsByPage[currentPageKey] : undefined) ??
    blogOptions[0]?.values ??
    {};
  const resolvedPath = fillPathTemplate(currentPath, pathParamValues);
  const pickerSandboxRef =
    virtualMcpId && branch
      ? {
          orgSlug: org.slug,
          virtualMcpId,
          branch,
          threadId: activeTaskId ?? null,
        }
      : null;

  // Per-section metadata for the CMS hover overlay, aligned by index with the
  // iframe's top-level section list. `label`: ONLY global (saved block)
  // sections get a name — the DOM can't carry it (incl. globals inside async
  // rendering); non-global sections are empty so the iframe falls back to their
  // full resolve. `kind`: drives the highlight color (global / variant / normal).
  const cmsRawSections =
    decofile && currentPageKey
      ? getPageVariantSectionsAt(decofile, currentPageKey, 0)
      : [];
  // A Blocks v8 site's short names and lazy values; v7's shapes otherwise.
  const contentV8 = isProtocolProject(contentBackend);
  const cmsSections = decofile
    ? parseSections(cmsRawSections, decofile, contentV8)
    : [];
  const cmsSectionLabels = cmsSections.map((s) =>
    s.isSavedBlock ? s.label : "",
  );
  const cmsSectionKinds = cmsSections.map((s) =>
    s.isSavedBlock ? "global" : s.isMultivariate ? "variant" : "normal",
  );
  // Candidate manifest keys per editable section, used iframe-side to align the
  // editable run within the DOM (handles framework sections deco injects around
  // OR between the editable ones) — no hardcoded list of sections to skip.
  const cmsSectionKeys = cmsRawSections.map((s) =>
    resolveSectionCandidates(s, decofile ?? {}, contentV8),
  );

  const iframeSrcRef = useRef<string | null>(null);
  /** Path we navigated to programmatically; ignore stale iframe onLoad events. */
  const intendedPathRef = useRef<string | null>(null);

  // Only the user-pause state routes to the suspended overlay (resume
  // affordance). The daemon's `error` state means the dev script crashed
  // — that's a failure, but the daemon's HTTP proxy serves an auto-reloading
  // HTML page for it, so the iframe surfaces it; no dedicated overlay.
  const appPaused = vmEvents.status.state === "paused";

  const claimPhase = vmEvents.phase;

  const progress = derivePhaseProgress({
    claimPhase,
    lifecycle: vmEvents.lifecycle,
  });

  const previewState = lifecycle.previewState;
  const userStopped = lifecycle.userStopped;

  // Fast Preview (gated by the CMS switch): render the site's REAL page on
  // `previewServerUrl`, carrying a `?__draft=` pointer the site's framework
  // resolves by pulling the merged decofile. Replaces POSTing the decofile at
  // `/live/previews`, which only deco's own runtime honoured and could only
  // render one component statically.
  //
  // Sandbox-less: the draft is served by Studio's decofile API — the pointer
  // carries the API authority + a signed token, and `version` is the branch
  // head commit sha from KEYS.decofileDraft (seeded by the decofile read,
  // bumped by every save). No sandbox, no SSE — a new version after a save is
  // still what re-navigates the frame.
  //
  // Content changes (content-sync.ts) share navigation's top bar: saving,
  // then (hosted v8) until this frame has loaded the change.
  const contentSyncBusy = useContentSyncBusy(org.slug, virtualMcpId ?? "");
  // Computed BEFORE `display`: it is an input to that decision, so it must not
  // depend on `display.mode` in turn.
  const { url: draftPreviewUrl } = useFastPreviewDraftUrl(
    fastPreviewEnabled && virtualMcpId && branch
      ? {
          orgSlug: org.slug,
          virtualMcpId,
          branch,
          previewServerUrl: previewServerUrl ?? null,
          path: resolvedPath,
        }
      : null,
  );

  // The recorded previewUrl flips previewState to "iframe" as soon as the
  // sandbox handle exists — well before the public preview proxy is routable —
  // so the sandbox surface is gated on `progress.status` (boot no longer in
  // progress), not on `previewUrl` alone. `resolvePreviewDisplay` decides what
  // to paint: the sandbox iframe, the published site + a waking pill, or
  // (no production URL) the blocking booting overlay.
  // Coding sessions boot visibly: no production fallback → the boot console.
  const codingSession = projectDefaultsToCms && session.runtime === "sandbox";
  // A v8 site's hosted draft: nothing boots, and a draft always exists while
  // the editor is open (created empty on open; Publish empties it in place).
  const hostedDraft = hostedDraftSession(contentBackend, previewMode, v8);
  // Its pointer, from the same read `useFastPreviewDraftUrl` makes.
  const hostedPointerRead = useProtocolDraftRead(
    hostedDraft &&
      fastPreviewEnabled &&
      contentBackend.kind === "protocol" &&
      virtualMcpId &&
      branch
      ? { orgSlug: org.slug, virtualMcpId, branch }
      : null,
  );
  const hostedPointer = hostedDraft ? hostedPointerRead.pointer : null;
  const display = resolvePreviewDisplay({
    previewState,
    progressStatus: progress.status,
    previewServerUrl,
    fastPreviewActive: fastPreviewEnabled,
    fastPreviewReady: !!draftPreviewUrl,
    codingSession,
    localPreviewUrl,
    hostedDraft,
    hostedPointerPending:
      hostedDraft &&
      (contentBackend.kind === "pending" || hostedPointerRead.pending),
  });
  /**
   * The frame shows the published site: nothing to draft-render yet. A
   * hosted draft is never in this state once its pointer is read; without
   * one (no draft store) it shows the published site.
   */
  const showsPublished =
    display.showWakingPill ||
    (hostedDraft && display.mode === "production" && !hostedPointer);
  const previewSurfaceActive = display.mode !== "none";

  // Origin of the "production" mode's base — an external, org-owned domain
  // (the published site). `null` outside production mode, or once no
  // `iframeBase` is available yet.
  const productionOrigin =
    display.mode === "production" && display.iframeBase
      ? previewOrigin(display.iframeBase)
      : null;
  // Origin of the in-iframe editor bridge — sandbox proxy / Local tunnel, or the site's own origin under Fast Preview.
  const editorBridgeOrigin =
    display.mode === "production"
      ? productionOrigin
      : previewOrigin(previewUrl);

  /**
   * Fast Preview in-place editing: while the Blocks panel is open on a Fast
   * Preview (production) frame, edits refresh the frame by POSTing the merged
   * decofile to /live/previews (an in-place DOM swap, no commit, no reload — see
   * the `cms-editor::render` trigger below). The autosave commit still runs, but
   * its version bump must NOT reload the frame — that reload is the ~15s round
   * trip this path avoids — so the draft URL's version is pinned while editing in
   * place, and re-tracks live once the panel closes.
   */
  const inPlaceRenderEnabled =
    agent?.id === virtualMcpId && agent.metadata?.fastPreviewInPlace === true;
  // Local renders fake edits in place against the tunnel's `/live/previews`.
  const inPlaceRenderActive = !runsSiteCode
    ? false
    : localPreviewUrl
      ? display.mode === "sandbox" &&
        blocksEditingEnabled &&
        editingMode === "blocks"
      : display.mode === "production" &&
        fastPreviewEnabled &&
        inPlaceRenderEnabled &&
        blocksEditingEnabled &&
        editingMode === "blocks";
  // Frozen against autosave version bumps, re-latched on page switch — see resolveInPlaceDraftUrl.
  const pinnedDraftUrlRef = useRef<PinnedDraft | null>(null);
  const { pin: nextPinnedDraft, effective: effectiveDraftPreviewUrl } =
    // oxlint-disable-next-line ban-ref-current-assignment/ban-ref-current-assignment -- read the pin latched last render before deciding whether to re-latch
    resolveInPlaceDraftUrl(pinnedDraftUrlRef.current, {
      inPlaceRenderActive,
      draftPreviewUrl,
      resolvedPath,
    });
  // oxlint-disable-next-line ban-ref-current-assignment/ban-ref-current-assignment -- persist the frozen/relatched pin for the next render's decision
  pinnedDraftUrlRef.current = nextPinnedDraft;

  // The selected variant: forced variants in the `?__draft=` pointer on a
  // content-protocol (v8) site, `x-deco-matchers-override` on a legacy one.
  const variantOverride = workspace.state.variantOverride ?? [];
  const matcherOverride = runsSiteCode ? variantOverride : [];
  const forcedVariants = runsSiteCode ? [] : variantOverride;
  // "Preview as" (a Blocks v8 site): the moment and forced tests ride on the
  // same link, never on the published site (preview-link.ts).
  const previewAsAvailable =
    isProtocolProject(contentBackend) &&
    NAMED_RULE_KINDS.some(
      (kind) => namedRuleSupport(meta, kind) === "available",
    );
  const appliedPreviewOptions = previewAsAvailable ? previewOptions : {};
  const previewOptionsActive = hasPreviewOptions(appliedPreviewOptions);
  const previewTests =
    previewAsAvailable && decofile
      ? Object.keys(readNamedRuleValues(decofile).experiments)
      : [];
  // A hosted draft holds only the index's stubs of the tests and campaigns
  // blocks until a view loads them: "Preview as" loads them when it first
  // opens (as the rule picker does), so it lists the tests that exist.
  const [previewAsOpened, setPreviewAsOpened] = useState(false);
  const previewAsBlocks = useEnsureDecofileBlocks(
    createPageParams,
    previewAsAvailable && previewAsOpened ? NAMED_RULE_BLOCKS : [],
  );
  const previewAsLoad = {
    ...previewAsBlocks,
    ready:
      !(contentBackend.kind === "protocol" && contentBackend.hosted) ||
      (previewAsOpened && previewAsBlocks.ready),
  };
  // A hosted draft's `__draft`: its pointer with the forced variants and the
  // "Preview as" options. The frame and every link (new tab, publish dialog,
  // compare) send exactly this value (preview-draft-link.ts).
  const previewDraftScope = virtualMcpId
    ? contentSyncScope(org.slug, virtualMcpId)
    : null;
  // Right after a Publish or "Make current": that revision, by its id.
  const heldRevision = useHeldPreviewRevision(previewDraftScope);
  const hostedUrls = hostedDraft
    ? hostedPreviewUrls({
        display,
        path: resolvedPath,
        pointer: hostedPointer,
        heldRevision,
        device: previewDeviceSize,
        forcedVariants,
        previewOptions: appliedPreviewOptions,
      })
    : null;
  const previewDraftModifiersKey = JSON.stringify([
    forcedVariants,
    appliedPreviewOptions,
  ]);
  // oxlint-disable-next-line ban-use-effect/ban-use-effect -- publishes the frame's variants and "Preview as" to the links outside this component
  useEffect(() => {
    if (!hostedDraft || !previewDraftScope) return;
    const [forced, options] = JSON.parse(previewDraftModifiersKey) as [
      string[],
      PreviewOptions,
    ];
    publishPreviewDraft(previewDraftScope, {
      forcedVariants: forced,
      previewOptions: options,
    });
  }, [hostedDraft, previewDraftScope, previewDraftModifiersKey]);
  // oxlint-disable-next-line ban-use-effect/ban-use-effect -- the links fall back to the bare pointer once the frame is gone
  useEffect(() => {
    if (!hostedDraft || !previewDraftScope) return;
    return () => publishPreviewDraft(previewDraftScope, null);
  }, [hostedDraft, previewDraftScope]);
  // A connected `deco serve` has no drafts: a pointer to it carries only the
  // forced variants (and the preview's moment and tests). With none, `off`
  // drops a pointer the draft cookie kept.
  const servePointerBase =
    serveConnection && servePreviewUrl(contentBackend)
      ? buildServeDraftPointer(
          serveConnection.endpoint,
          forcedVariants,
          previewOptionsActive,
        )
      : null;
  const servePointer =
    serveConnection && servePreviewUrl(contentBackend)
      ? servePointerBase
        ? withPreviewOptions(servePointerBase, appliedPreviewOptions)
        : DRAFT_OFF
      : null;

  const iframeSrc = withDecoFBT(
    display.mode === "sandbox"
      ? withVariantMatcherOverride(
          withDeviceHint(
            withDraftPointer(
              directPreviewUrl ??
                resolvePreviewUrl(resolvedPath, display.iframeBase!) ??
                display.iframeBase!,
              servePointer,
            ),
            previewDeviceSize,
          ),
          matcherOverride,
        )
      : display.mode === "production" && hostedUrls?.frame
        ? // A hosted draft: exactly the links' `__draft`, plus the frame's device hint.
          hostedUrls.frame
        : display.mode === "production"
          ? // Fast Preview's draft route honours the variant matcher override like the sandbox dev server, so append it here too.
            withVariantMatcherOverride(
              withDeviceHint(
                withPreviewOptionsInDraftUrl(
                  withForcedVariantsInDraftUrl(
                    // No draft renderable yet (waking, or a hosted draft without a pointer), so ask for published.
                    withDraftPointer(
                      directPreviewUrl ??
                        effectiveDraftPreviewUrl ??
                        resolvePreviewUrl(resolvedPath, display.iframeBase!) ??
                        display.iframeBase!,
                      showsPublished ? DRAFT_OFF : null,
                    ),
                    forcedVariants,
                  ),
                  appliedPreviewOptions,
                ),
                previewDeviceSize,
              ),
              matcherOverride,
            )
          : null,
  );

  /**
   * URL for "open in new tab" — the same page, minus Studio's viewport hint.
   *
   * `deviceHint` exists to make the embedded frame mimic the selected device;
   * it has no business in a link someone pastes to a colleague. Under Fast
   * Preview this is the draft URL itself, which is shareable precisely because
   * the pointer is a query param on the site's own route.
   */
  const productionOpenTabBase =
    draftPreviewUrl ??
    (display.iframeBase
      ? resolvePreviewUrl(resolvedPath, display.iframeBase)
      : null);
  const openInNewTabUrl =
    display.mode === "production" && hostedUrls
      ? // The frame's `__draft`, exactly; none until the pointer is read.
        hostedUrls.newTab
      : display.mode === "production"
        ? productionOpenTabBase
          ? withVariantMatcherOverride(
              withPreviewOptionsInDraftUrl(
                withForcedVariantsInDraftUrl(
                  productionOpenTabBase,
                  forcedVariants,
                ),
                appliedPreviewOptions,
              ),
              matcherOverride,
            )
          : null
        : (iframeSrc ?? display.iframeBase);

  const handleOpenPreview = () => {
    const url = openInNewTabUrl;
    if (!url) return;
    window.open(url, "_blank", "noopener");
  };

  // Last visited page (incl. `:param` values), persisted per project+branch.
  const previewStorageKey =
    virtualMcpId && branch
      ? lastPreviewPageKey(org.slug, virtualMcpId, branch)
      : null;
  const persistLastPage = (page: LastPreviewPage) => {
    if (previewStorageKey) writeLastPreviewPage(previewStorageKey, page);
  };

  const sharedTarget = workspace.state.target;
  // oxlint-disable react/set-state-in-effect
  // Not a pure state sync: the same pass writes the last page to storage and
  // steers the mounted iframe, so it has to run after commit.
  // oxlint-disable-next-line ban-use-effect/ban-use-effect -- synchronizes the independent Blocks selection with the mounted Preview iframe
  useEffect(() => {
    if (!sharedTarget || !sectionPreviewBase || !meta) return;
    if (sharedTarget.kind === "page") {
      const params = pathParamsByPage[sharedTarget.key] ?? {};
      intendedPathRef.current = fillPathTemplate(sharedTarget.path, params);
      setActiveGlobalSection(null);
      setActiveLoaderKey(null);
      setDirectPreviewUrl(null);
      setPinnedPageKey(sharedTarget.key);
      setCurrentPath(sharedTarget.path);
      persistLastPage({
        path: sharedTarget.path,
        pageKey: sharedTarget.key,
        params,
      });
    } else if (sharedTarget.kind === "loader") {
      intendedPathRef.current = null;
      setActiveGlobalSection(null);
      setActiveLoaderKey(sharedTarget.key);
      setDirectPreviewUrl(null);
    } else {
      const section = globalSections.find(
        (candidate) => candidate.key === sharedTarget.key,
      );
      if (section) {
        intendedPathRef.current = null;
        const livePageRt = findLivePageResolveType(meta);
        setActiveLoaderKey(null);
        setActiveGlobalSection(section);
        setDirectPreviewUrl(
          buildGlobalSectionPreviewUrl(
            sectionPreviewBase,
            livePageRt,
            section.key,
          ),
        );
      }
    }
    // oxlint-disable-next-line eslint-plugin-react-hooks/exhaustive-deps -- derived helpers must not retrigger selection synchronization every render
  }, [sharedTarget, sectionPreviewBase, meta, pathParamsByPage]);
  // oxlint-enable react/set-state-in-effect

  // Publish the page Preview is showing to the shared workspace so the Blocks
  // panel follows it — Blocks has no page navigator, it edits whatever page
  // Preview is on. navigatePreviewToPage already publishes on explicit page
  // switches; this covers the initial restore (last visited page), where
  // pinnedPageKey is set but the target was never published. Guarded against
  // the target→Preview sync above: dispatches only when the current page
  // actually differs from the target, so the two effects converge, never loop.
  // oxlint-disable-next-line ban-use-effect/ban-use-effect -- publishes Preview's current page to the shared Blocks selection
  useEffect(() => {
    if (!currentPageKey || currentPagePath === null) return;
    if (
      sharedTarget?.kind === "page" &&
      sharedTarget.key === currentPageKey &&
      sharedTarget.path === currentPagePath
    ) {
      return;
    }
    workspace.selectTarget({
      kind: "page",
      key: currentPageKey,
      path: currentPagePath,
    });
    // oxlint-disable-next-line eslint-plugin-react-hooks/exhaustive-deps -- workspace handle is recreated each render; publish keyed on page + target only
  }, [currentPageKey, currentPagePath, sharedTarget]);

  // When the VM preview base URL appears or changes (first boot, branch
  // switch, etc.), restore the last visited page for this project+branch;
  // reset navigation to "/" when there's nothing saved.
  const [prevIframeBase, setPrevIframeBase] = useState<string | null>(null);
  if (
    previewState.kind === "iframe" &&
    prevIframeBase !== previewState.previewUrl
  ) {
    const hadPreviousBase = prevIframeBase !== null;
    setPrevIframeBase(previewState.previewUrl);
    const saved = previewStorageKey
      ? readLastPreviewPage(previewStorageKey)
      : null;
    if (saved) {
      // oxlint-disable-next-line ban-ref-current-assignment/ban-ref-current-assignment -- expect the restored page's resolved path on the next iframe load
      intendedPathRef.current = fillPathTemplate(saved.path, saved.params);
      setCurrentPath(saved.path);
      setPinnedPageKey(saved.pageKey);
      setDirectPreviewUrl(null);
      setActiveGlobalSection(null);
      setActiveLoaderKey(null);
      if (saved.pageKey && Object.keys(saved.params).length > 0) {
        const pageKey = saved.pageKey;
        setPathParamsByPage((prev) => ({ ...prev, [pageKey]: saved.params }));
      }
    } else if (hadPreviousBase) {
      // oxlint-disable-next-line ban-ref-current-assignment/ban-ref-current-assignment -- clear stale navigation intent on branch switch
      intendedPathRef.current = null;
      setCurrentPath("/");
      setDirectPreviewUrl(null);
      setPinnedPageKey(null);
      setActiveGlobalSection(null);
      setActiveLoaderKey(null);
    }
  }

  // oxlint-disable-next-line ban-ref-current-assignment/ban-ref-current-assignment -- ref read in reload handler
  iframeSrcRef.current = iframeSrc;

  // Fast Preview: one navigation at a time (frame-navigation.ts). A pointer
  // that arrives while the frame still loads the last one waits for its load,
  // then the latest goes in; cancelling a load wastes its render and makes a
  // site with page-to-page view transitions log "Transition was skipped".
  const holdFrameNavigation =
    display.mode === "production" && !!draftPreviewUrl && !localPreviewUrl;
  const [frameNavigation, setFrameNavigation] = useState<HeldFrameNavigation>({
    src: iframeSrc ?? undefined,
    loading: false,
  });
  /**
   * A Blocks v8 page shows a new URL of itself (a save's moved draft pointer,
   * a Preview as option) by swapping its HTML in place, not by loading it
   * (`nextFrameSwap`; the swap effect below asks the page's HTML swap): the
   * frame keeps the src it loaded. Another page, a page without HTML swap,
   * or a frame still loading loads as before.
   */
  const [htmlSwapReady, setHtmlSwapReady] = useState(false);
  const [loadedFrameSrc, setLoadedFrameSrc] = useState<string | undefined>();
  const [frameSwap, setFrameSwap] = useState<FrameSwap | null>(null);
  const swap = nextFrameSwap(frameSwap, {
    base: display.iframeBase ?? "",
    frameSrc: frameNavigation.src,
    loadedSrc: loadedFrameSrc,
    wanted: iframeSrc ?? undefined,
    canSwap: v8 && htmlSwapReady && !frameNavigation.loading,
  });
  if (swap !== frameSwap) setFrameSwap(swap);
  const nextNavigation = nextFrameNavigation(
    frameNavigation,
    swap ? swap.src : (iframeSrc ?? undefined),
    holdFrameNavigation,
  );
  if (nextNavigation !== frameNavigation) setFrameNavigation(nextNavigation);
  const frameSrc = nextNavigation.src;
  const frameLoading = nextNavigation.loading;

  // Self-heal a stuck iframe: when the dev server is/was unreachable the frame
  // lands on the browser's connection-refused page and fires no load/error
  // event, so nothing reloads it once the server is back. This watchdog retries
  // (backoff) until a load fires. Sandbox surface only — never thrash the
  // best-effort production fallback frame, nor the Fast Preview daemon frame,
  // which has its own cross-origin navigation path below.
  const iframeRecovery = useIframeLoadRecovery({
    iframeRef: previewIframeRef,
    src: display.mode === "sandbox" ? iframeSrc : null,
    active: display.mode === "sandbox",
  });

  // Fast Preview refresh backstop: the daemon frame is cross-origin (the daemon
  // host), so the shared reload path can't `.reload()` it. When the draft URL
  // changes — a page switch, or a new version after a save — force-navigate the
  // frame. The version makes the URL distinct, and the ref guard makes the
  // first paint (React already set `src`) and unrelated re-renders no-ops.
  const lastDraftUrlRef = useRef<string | null>(null);
  // It navigates to the src the frame was given (`frameSrc`, held while a
  // load is on its way), and releases a held navigation whose load never
  // fires, so the next pointer still reaches the frame.
  // oxlint-disable-next-line ban-use-effect/ban-use-effect -- imperative cross-origin iframe navigation on draft change; .reload() throws cross-origin
  useEffect(() => {
    const release = frameLoading
      ? setTimeout(
          () => setFrameNavigation(frameNavigationLoaded),
          HELD_NAVIGATION_RELEASE_MS,
        )
      : null;
    const clear = () => {
      if (release) clearTimeout(release);
    };
    if (!draftPreviewUrl || !frameSrc) return clear;
    if (lastDraftUrlRef.current === draftPreviewUrl) return clear;
    lastDraftUrlRef.current = draftPreviewUrl;
    const iframe = previewIframeRef.current;
    if (iframe && iframe.getAttribute("src") !== frameSrc) {
      beginNavigation();
      iframe.src = frameSrc;
    }
    return clear;
  }, [draftPreviewUrl, frameSrc, frameLoading]);

  // Post the current page's merged decofile to the frame for an in-place render.
  const renderPreviewInPlace = () => {
    const win = previewIframeRef.current?.contentWindow;
    const origin = editorBridgeOrigin;
    if (!win || !origin || !decofile || !currentPageKey) return;
    const pageBlock = decofile[currentPageKey];
    if (!pageBlock || typeof pageBlock !== "object") return;
    const req = buildPageRenderRequest({
      previewBaseUrl: origin,
      pageBlock: pageBlock as Record<string, unknown>,
      decofile: decofile as Record<string, unknown>,
      path: resolvedPath,
      pathTemplate: currentPath,
      draftPointer: draftPointerOf(iframeSrc),
    });
    if (!req) return;
    // Carry the selected variant like the reload-based `iframeSrc` does; else the runtime renders the variant live right now.
    const src = withVariantMatcherOverride(
      req.src,
      inlinePageOverrideParams(matcherOverride, currentPageKey),
    );
    win.postMessage(
      { type: "cms-editor::render", src, body: req.body },
      origin,
    );
  };

  /** Fire the in-place render on a content edit only — see shouldInPlaceRender. */
  const renderSigRef = useRef<RenderSig | null>(null);
  // oxlint-disable-next-line ban-use-effect/ban-use-effect -- imperative postMessage refresh of a cross-origin frame on content change
  useEffect(() => {
    if (
      !inPlaceRenderActive ||
      activeGlobalSection ||
      activeLoaderKey ||
      !currentPageKey ||
      !decofile
    ) {
      renderSigRef.current = null;
      return;
    }
    const sig: RenderSig = {
      nav: JSON.stringify({
        page: currentPageKey,
        path: resolvedPath,
        pathTemplate: currentPath,
      }),
      content: JSON.stringify(decofile),
    };
    const render = shouldInPlaceRender(renderSigRef.current, sig);
    renderSigRef.current = sig;
    if (render) renderPreviewInPlace();
    // oxlint-disable-next-line eslint-plugin-react-hooks/exhaustive-deps -- renderPreviewInPlace reads live values; retrigger only on content/page change
  }, [
    decofile,
    inPlaceRenderActive,
    activeGlobalSection,
    activeLoaderKey,
    currentPageKey,
    resolvedPath,
    currentPath,
  ]);

  /**
   * Re-run the in-place render on a variant switch. Under Fast Preview in-place
   * mode the frame is pinned (no reload on the reload-based `iframeSrc`), and a
   * variant switch only changes `x-deco-matchers-override` — a query param, not
   * the decofile — so the content-change effect above never fires for it. Post a
   * fresh `/live/previews` render instead, so each variant selection reaches the
   * frame. Page-scoped baseline: a page switch (which clears the override) is not
   * a switch to render — the frame's own src already carries the new page's variant.
   */
  const variantRenderRef = useRef<{ page: string; sig: string } | null>(null);
  // oxlint-disable-next-line ban-use-effect/ban-use-effect -- imperative in-place re-render on variant change; the pinned frame won't reload
  useEffect(() => {
    if (
      !inPlaceRenderActive ||
      activeGlobalSection ||
      activeLoaderKey ||
      !currentPageKey ||
      !decofile
    ) {
      variantRenderRef.current = null;
      return;
    }
    const sig = JSON.stringify(workspace.state.variantOverride ?? null);
    const prev = variantRenderRef.current;
    variantRenderRef.current = { page: currentPageKey, sig };
    // Baseline (first run or page switch): the frame's src already reflects this variant.
    if (!prev || prev.page !== currentPageKey || prev.sig === sig) return;
    renderPreviewInPlace();
    // oxlint-disable-next-line eslint-plugin-react-hooks/exhaustive-deps -- renderPreviewInPlace reads live values; retrigger only on variant change
  }, [
    workspace.state.variantOverride,
    inPlaceRenderActive,
    activeGlobalSection,
    activeLoaderKey,
    currentPageKey,
  ]);

  // Daemon is reachable independent of the dev script: ready claim, handle
  // still present, not user-stopped. Gates surfaces (FileExplorer,
  // terminal) that talk to the daemon's HTTP API and don't need a dev server.
  const daemonReady =
    !!virtualMcpId &&
    !!branch &&
    !vmEvents.notFound &&
    !userStopped &&
    !appPaused &&
    (claimPhase?.kind === "ready" || lifecyclePhase !== "idle");

  // Routes the site's own router declares (Next.js, TanStack Router): a site
  // with no deco pages can still navigate, and a deco site reaches its
  // code-only routes. A path already listed as a page shows only as the page.
  const showsFrameworkRoutes = !isProtocolProject(contentBackend);
  const packagePath = usePackagePath(virtualMcpId ?? undefined);
  const frameworkRoutes = useFrameworkRoutes(
    pickerSandboxRef,
    packagePath,
    showsFrameworkRoutes && daemonReady,
  );
  const pagePaths = new Set(
    contentEditingEnabled ? pages.map((page) => normPath(page.path)) : [],
  );
  const visibleFrameworkRoutes = showsFrameworkRoutes
    ? frameworkRoutes.filter((route) => !pagePaths.has(normPath(route)))
    : [];
  const filteredFrameworkRoutes = !pagesSearch
    ? visibleFrameworkRoutes
    : visibleFrameworkRoutes.filter((route) =>
        route.toLowerCase().includes(pagesSearch.toLowerCase()),
      );

  // Visual mode requires the live sandbox iframe — the production fallback is a
  // different origin we can't inject into. Blocks can stay open while the
  // sandbox restarts (or wakes) so its loading/error state remains actionable
  // and the panel keeps reading the committed snapshot.
  const effectiveEditingMode = resolveEffectivePreviewEditingMode({
    editingMode,
    sandboxDisplay: display.mode === "sandbox",
    blocksEditingEnabled,
  });

  /** Pending outside reload of a v7 frame asked to reload itself (`reloadFrame`). */
  const selfReloadFallbackRef =
    useRef<ReturnType<typeof setTimeout>>(undefined);
  // oxlint-disable-next-line ban-use-effect/ban-use-effect — DOM event subscription
  useEffect(() => {
    const allowedOrigin = editorBridgeOrigin;
    if (!allowedOrigin) return;
    const handler = (e: MessageEvent) => {
      if (e.origin !== allowedOrigin) return;
      if (e.data?.type === "visual-editor::element-clicked") {
        const result = VisualEditorPayloadSchema.safeParse(e.data.payload);
        if (result.success) setVisualElement(result.data);
      } else if (e.data?.type === "cms-editor::section-clicked") {
        const result = CmsEditorPayloadSchema.safeParse(e.data.payload);
        if (result.success)
          setCmsSelectedSection({
            index: result.data.sectionIndex,
            seq: result.data.clickSeq,
          });
      } else if (e.data?.type === "cms-editor::render-start") {
        beginNavigation();
      } else if (e.data?.type === "cms-editor::render-end") {
        endNavigation();
        // The in-place swap keeps stale label/kind/key data; resend it.
        const win = previewIframeRef.current?.contentWindow;
        win?.postMessage(
          {
            type: "cms-editor::set-labels",
            labels: cmsSectionLabels,
            kinds: cmsSectionKinds,
            keys: cmsSectionKeys,
          },
          allowedOrigin,
        );
      } else if (e.data?.type === "cms-editor::render-error") {
        endNavigation();
      } else if (e.data?.type === "cms-editor::reloading") {
        clearTimeout(selfReloadFallbackRef.current);
      }
    };
    window.addEventListener("message", handler);
    return () => window.removeEventListener("message", handler);
  }, [editorBridgeOrigin, cmsSectionLabels, cmsSectionKinds, cmsSectionKeys]);

  // Target origin is pinned to the preview site itself: with "*" the parent
  // would still hand the editor script and page-structure metadata to
  // whatever origin currently occupies the iframe if it cross-navigated away.
  // A Blocks v8 page hears nothing of the visual mode: it evaluates no script
  // Studio sends.
  const injectVisualEditor = () => {
    const win = previewIframeRef.current?.contentWindow;
    const origin = previewOrigin(previewUrl);
    const activation = visualEditorActivation({
      v8,
      script: VISUAL_EDITOR_SCRIPT,
    });
    if (!win || !origin || !activation) return;
    win.postMessage(activation, origin);
  };

  const deactivateVisualEditor = () => {
    if (v8) return;
    const win = previewIframeRef.current?.contentWindow;
    const origin = previewOrigin(previewUrl);
    if (!win || !origin) return;
    win.postMessage({ type: "visual-editor::deactivate" }, origin);
  };

  /**
   * A Blocks v8 site's page outlines its sections with Studio's wireframe
   * module (studio-channel-host.ts): the page's sections and whether the
   * Blocks panel edits it, sent once it's loaded and on every change.
   */
  const syncWireframe = () => {
    const host = channelRef.current;
    if (!host?.has("wireframe")) return;
    host.wireframe({
      type: "wireframe:sections",
      labels: cmsSectionLabels,
      kinds: cmsSectionKinds,
      keys: cmsSectionKeys,
    });
    host.wireframe({
      type:
        effectiveEditingMode === "blocks"
          ? "wireframe:activate"
          : "wireframe:deactivate",
    });
  };

  const injectCmsEditor = () => {
    // v8: the wireframe module, never the injected script.
    if (v8) {
      syncWireframe();
      return;
    }
    const win = previewIframeRef.current?.contentWindow;
    const origin = editorBridgeOrigin;
    // Daemon-proxied sandbox speaks `visual-editor::activate`; a Fast Preview production frame and a Local tunnel (a raw deco runtime) speak the framework's `editor::inject`; a v8 page takes neither.
    const activation = cmsEditorActivation({
      v8,
      production: display.mode === "production",
      localPreview: !!localPreviewUrl,
      script: CMS_EDITOR_SCRIPT,
    });
    if (!win || !origin || !activation) return;
    win.postMessage(activation, origin);
    // Ordered after activate, so the script's listener is registered by the
    // time this arrives. Re-sent on every (re)injection (mode switch, page
    // navigation, save-reload) so labels track the current page.
    win.postMessage(
      {
        type: "cms-editor::set-labels",
        labels: cmsSectionLabels,
        kinds: cmsSectionKinds,
        keys: cmsSectionKeys,
      },
      origin,
    );
  };

  const deactivateCmsEditor = () => {
    if (v8) {
      channelRef.current?.wireframe({ type: "wireframe:deactivate" });
      return;
    }
    const win = previewIframeRef.current?.contentWindow;
    const origin = editorBridgeOrigin;
    if (!win || !origin) return;
    win.postMessage({ type: "cms-editor::deactivate" }, origin);
  };

  /** Scroll a section picked in the list into view: v8 via the wireframe, v7 via the injected script. */
  const scrollToSection = (sectionIndex: number) => {
    if (v8) {
      channelRef.current?.wireframe({
        type: "wireframe:scroll-to",
        sectionIndex,
      });
      return;
    }
    const win = previewIframeRef.current?.contentWindow;
    const origin = editorBridgeOrigin;
    if (!win || !origin) return;
    win.postMessage({ type: "cms-editor::scroll-to", sectionIndex }, origin);
  };

  // Parent-driven clear: the cross-origin iframe can't self-detect a frame exit.
  const clearEditorHover = () => {
    channelRef.current?.wireframe({ type: "wireframe:clear-hover" });
    // v8: the wireframe alone; the page has neither injected script.
    if (v8) return;
    const win = previewIframeRef.current?.contentWindow;
    const origin = editorBridgeOrigin;
    if (!win || !origin) return;
    win.postMessage({ type: "cms-editor::clear-hover" }, origin);
    win.postMessage({ type: "visual-editor::clear-hover" }, origin);
  };

  const activateEditingMode = (mode: PreviewEditingMode) => {
    if (mode === "blocks" && !blocksEditingEnabled) return;
    const previousMode = editingMode;
    if (!isMobile && mode !== previousMode) {
      if (mode === "blocks") blocksPanelRef.current?.resize("30%");
      else blocksPanelRef.current?.collapse();
    }
    setEditingMode(mode);
    setVisualElement(null);
    setCmsSelectedSection(null);
    // A loader has no canvas, so leaving Blocks deselects it back to the page.
    if (mode !== "blocks") setActiveLoaderKey(null);
    if (previousMode === "visual") deactivateVisualEditor();
    if (mode === "visual") injectVisualEditor();
    if (previousMode === "blocks" && mode !== "blocks") deactivateCmsEditor();
    if (mode === "blocks") injectCmsEditor();
  };

  const toggleVisualEditing = () => {
    activateEditingMode(
      toggleVisualEditingMode(editingMode, blocksEditingEnabled),
    );
  };

  const toggleBlocksEditing = () => {
    activateEditingMode(
      toggleBlocksEditingMode(editingMode, blocksEditingEnabled),
    );
  };

  /**
   * A v7 page with the Blocks script reloads itself: a same-document reload keeps the
   * browser's own scroll restoration, which a cross-origin `src` reset loses. Without
   * the script's ack the frame is reloaded from here as before.
   */
  const reloadFrame = (iframe: HTMLIFrameElement) => {
    const win = iframe.contentWindow;
    const origin = editorBridgeOrigin;
    if (v8 || effectiveEditingMode !== "blocks" || !win || !origin) {
      reloadIframeOrFallback(iframe, iframeSrcRef.current);
      return;
    }
    clearTimeout(selfReloadFallbackRef.current);
    selfReloadFallbackRef.current = setTimeout(
      () => reloadIframeOrFallback(iframe, iframeSrcRef.current),
      SELF_RELOAD_ACK_MS,
    );
    win.postMessage({ type: "cms-editor::reload" }, origin);
  };

  /** Reload the preview without moving keyboard focus. */
  const reloadPreviewPreservingScroll = () => {
    const iframe = previewIframeRef.current;
    if (!iframe) return;
    // Show the same loading overlay as page navigation while the reloaded page
    // fetches; the iframe's onLoad clears it (with beginNavigation's safety net
    // as a fallback if onLoad never fires).
    beginNavigation();
    const focused = document.activeElement as HTMLElement | null;
    const prevTabIndex = iframe.tabIndex;
    iframe.tabIndex = -1;
    iframe.style.pointerEvents = "none";
    iframe.blur();
    reloadFrame(iframe);
    let fallbackTimer: ReturnType<typeof setTimeout>;
    const restore = () => {
      clearTimeout(fallbackTimer);
      iframe.tabIndex = prevTabIndex;
      iframe.style.pointerEvents = "";
      // Only restore focus if the reload itself stole it (focus was on/inside the
      // iframe, so blurring it dropped focus to <body>). If the user has since
      // moved to another element — e.g. tabbed from a date field to a text input
      // in the Blocks form while the debounced save-reload was in flight — leave
      // it there; re-focusing `focused` would yank them back to the stale field.
      const active = document.activeElement;
      if (!active || active === document.body || active === iframe) {
        focused?.focus();
      }
      iframe.removeEventListener("load", restore);
    };
    iframe.addEventListener("load", restore);
    // Safety net only — cleared above once `load` fires first, so `restore`
    // (and its focus() steal) can't fire a second time 3s after a normal load.
    fallbackTimer = setTimeout(restore, 3000);
  };

  // Only a moved or restarted dev server; file edits reload the page themselves.
  useSandboxReloadHandler(reloadPreviewPreservingScroll);

  /**
   * A Blocks v8 site's page carries the Studio channel's bootstrap: Studio
   * loads its wireframe and HTML swap modules into it (studio-channel-host.ts).
   * One host per frame document base; v7 keeps the injected script.
   */
  const channelRef = useRef<StudioChannelHost | null>(null);
  const syncWireframeLatest = useEffectEvent(syncWireframe);
  const selectFromWireframe = useEffectEvent(
    (sectionIndex: number, clickSeq: number) => {
      setCmsSelectedSection({ index: sectionIndex, seq: clickSeq });
    },
  );
  /** The swap is in the page: what a reload's load would have ended. */
  const swapEnded = useEffectEvent(() => {
    endNavigation();
    if (previewIframeRef.current) guardFrameFocus(previewIframeRef.current);
    // The page shows the swapped URL as a load of it would.
    // oxlint-disable-next-line ban-ref-current-assignment/ban-ref-current-assignment -- read by the content reload effect
    if (swap) loadedSrcRef.current = swap.shown;
    if (confirmsContentReloads) confirmPreviewReloaded(contentScope);
  });
  /**
   * HTML swap failed, or never started: the frame loads the URL to show (a
   * new src), or reloads the one it keeps. It swaps again in its next document.
   */
  const swapFailed = useEffectEvent(() => {
    setHtmlSwapReady(false);
    if (swap) setFrameSwap(null);
    if (swap && swap.src !== iframeSrcRef.current) {
      beginNavigation();
      return;
    }
    reloadPreviewPreservingScroll();
  });
  // oxlint-disable-next-line ban-use-effect/ban-use-effect -- listens to the frame's Studio channel for the frame's lifetime
  useEffect(() => {
    if (!v8) return;
    const host = new StudioChannelHost({
      studioOrigin: window.location.origin,
      build: __STUDIO_VERSION__,
      frame: () => previewIframeRef.current?.contentWindow ?? null,
      onWireframeReady: () => syncWireframeLatest(),
      onWireframe: (message) => {
        if (message.type === "wireframe:select") {
          selectFromWireframe(message.sectionIndex, message.clickSeq);
        }
      },
      onModulesChange: () => setHtmlSwapReady(host.has("html-swap")),
      onSwapEnd: () => swapEnded(),
      onSwapFailed: () => swapFailed(),
    });
    channelRef.current = host;
    const onMessage = (event: MessageEvent) => {
      host.handle(event);
    };
    window.addEventListener("message", onMessage);
    return () => {
      window.removeEventListener("message", onMessage);
      host.dispose();
      setHtmlSwapReady(false);
      if (channelRef.current === host) channelRef.current = null;
    };
  }, [v8, display.iframeBase]);
  // The page's sections and the panel's mode reach the wireframe as they change.
  const wireframeState = v8
    ? JSON.stringify([
        cmsSectionLabels,
        cmsSectionKinds,
        cmsSectionKeys,
        effectiveEditingMode,
      ])
    : "";
  // oxlint-disable-next-line ban-use-effect/ban-use-effect -- posts the editor's state to the frame's wireframe module when it changes
  useEffect(() => {
    if (wireframeState) syncWireframeLatest();
  }, [wireframeState]);

  /** Asks the page's HTML swap for a new URL of the page (`swap` above). */
  const lastSwapRef = useRef<FrameSwap | null>(null);
  // oxlint-disable-next-line ban-use-effect/ban-use-effect -- posts the swap to the frame's HTML swap module when the URL to show moves
  useEffect(() => {
    const previous = lastSwapRef.current;
    lastSwapRef.current = swap;
    if (swap && swap !== previous) {
      if (channelRef.current?.refresh(swap.shown)) beginNavigation();
      else swapFailed();
      return;
    }
    // Dropped while the page shows another URL than the src it keeps, and
    // that src is the one to show again: nothing loads it, so reload.
    if (
      !swap &&
      previous &&
      previous.shown !== previous.src &&
      previous.src === iframeSrcRef.current
    ) {
      reloadPreviewPreservingScroll();
    }
    // oxlint-disable-next-line react-hooks/exhaustive-deps -- runs when the swap moves; the rest is read from refs and effect events
  }, [swap]);

  /**
   * Shows a save in the frame: a Blocks v8 page swaps its HTML in place (the
   * swap's end ends the progress bar); any other page, or a swap that fails,
   * reloads.
   */
  const refreshPreviewContent = () => {
    if (channelRef.current?.refresh()) return;
    reloadPreviewPreservingScroll();
  };

  /**
   * A hosted v8 frame shows every content change (content-sync.ts): when a
   * change's refresh is done it loads the new content, by navigating to a
   * moved draft pointer or by reloading the page it shows, and its load ends
   * the shared pending state (the bar above and the header's "Saving…").
   */
  const contentScope = contentSyncScope(org.slug, virtualMcpId ?? "");
  const confirmsContentReloads =
    hostedDraft && previewSurfaceActive && !!virtualMcpId;
  /** The `iframeSrc` the frame last finished loading. */
  const loadedSrcRef = useRef<string | null>(null);
  // oxlint-disable-next-line ban-use-effect/ban-use-effect -- registers this frame with the content-sync store for its lifetime
  useEffect(() => {
    if (!confirmsContentReloads) return;
    return registerContentPreview(contentScope);
  }, [confirmsContentReloads, contentScope]);
  const { reload: contentReload } = useContentSyncState(
    org.slug,
    virtualMcpId ?? "",
  );
  const handledReloadRef = useRef(contentReload.seq);
  // oxlint-disable-next-line ban-use-effect/ban-use-effect -- imperative iframe reload when a content change asks for one
  useEffect(() => {
    if (handledReloadRef.current === contentReload.seq) return;
    handledReloadRef.current = contentReload.seq;
    if (!confirmsContentReloads) return;
    // A load of the new URL is under way: its onLoad confirms.
    if (loadedSrcRef.current !== iframeSrcRef.current) return;
    // The frame already shows the moved pointer.
    if (contentReload.navigates) {
      confirmPreviewReloaded(contentScope);
      return;
    }
    refreshPreviewContent();
    // oxlint-disable-next-line react-hooks/exhaustive-deps -- runs once per reload request; the reload reads refs
  }, [contentReload.seq]);

  // A connected `deco serve` is the exception: a save rewrites the site's
  // content module, which only the server imports, so the dev server may
  // swap it without reloading the page in the frame. A new content revision
  // (a save here, or a read that found the files changed) waits for the
  // frame to reload itself, as a dev server that reloads on content changes
  // does, and reloads it otherwise; a reload by the site is confirmed by one
  // more, since it may have come before its server had the content
  // (serve-content-reload.ts).
  const contentCacheKey = useDecofileCacheKey(createPageParams);
  const contentRevision = useContentRevision(
    servePreviewUrl(contentBackend) ? contentCacheKey : "",
  );
  const shownRevisionRef = useRef(contentRevision);
  // oxlint-disable-next-line ban-use-effect/ban-use-effect -- imperative iframe reload in response to a content revision the query cache moved
  useEffect(() => {
    const shown = shownRevisionRef.current;
    shownRevisionRef.current = contentRevision;
    if (!shown || !contentRevision || shown === contentRevision) return;
    const iframe = previewIframeRef.current;
    if (!iframe) return;
    return watchServeContentReload({
      iframe,
      reload: refreshPreviewContent,
    });
    // oxlint-disable-next-line react-hooks/exhaustive-deps -- reload on a revision change only; the reload reads refs
  }, [contentRevision]);

  const handleDeviceToggle = () => {
    const idx = DEVICE_CYCLE.indexOf(previewDeviceSize);
    setPreviewDeviceSize(DEVICE_CYCLE[(idx + 1) % DEVICE_CYCLE.length]!);
  };

  const setPathParamValue = (name: string, value: string) =>
    setPathParamValues({ ...pathParamValues, [name]: value });

  const setPathParamValues = (nextValues: Record<string, string>) => {
    if (!currentPageKey) return;
    const pageKey = currentPageKey;
    // Guard against a stale onLoad from the previous URL resetting currentPath.
    intendedPathRef.current = fillPathTemplate(currentPath, nextValues);
    setPathParamsByPage((prev) => ({ ...prev, [pageKey]: nextValues }));
    persistLastPage({ path: currentPath, pageKey, params: nextValues });
  };

  // Toolbar visibility follows main's display model: shown once an iframe
  // surface is active — the sandbox once its daemon is up, or the production
  // fallback while the dev server is still waking (see resolvePreviewDisplay).
  // Domain shown in the URL bar follows what's actually in the iframe
  // (`display.iframeBase`) — production under Fast Preview, the sandbox
  // otherwise — so the label never drifts from the rendered page.
  const previewLabel = buildPreviewLabel({
    iframeBase: display.iframeBase,
    resolvedPath,
    activeGlobalSectionName: activeGlobalSection?.name ?? null,
    noServerLabel: t("sandbox.preview.noServerRunning"),
  });

  const navigatePreviewToPage = (page: PageEntry) => {
    // The iframe loads the template with any stored param values filled in.
    const params = pathParamsByPage[page.key] ?? {};
    const target = fillPathTemplate(
      page.path,
      pathParamsByPage[page.key] ??
        blogPathOptionsFor(page.path)[0]?.values ??
        {},
    );
    // Show the loading indicator only when the iframe will actually reload —
    // re-selecting the current page leaves `iframeSrc` unchanged (no onLoad).
    if (activeGlobalSection || normPath(target) !== normPath(resolvedPath)) {
      beginNavigation();
    }
    intendedPathRef.current = target;
    setActiveGlobalSection(null);
    setActiveLoaderKey(null);
    setDirectPreviewUrl(null);
    // A click-through index from the previous page must not auto-select on the
    // next page's remounted editor.
    setCmsSelectedSection(null);
    setPinnedPageKey(page.key);
    setCurrentPath(page.path);
    persistLastPage({ path: page.path, pageKey: page.key, params });
    workspace.selectTarget({
      kind: "page",
      key: page.key,
      path: page.path,
    });
  };

  /** Same as following a link inside the frame: no page is pinned. */
  const navigatePreviewToAgentPath = (path: string) => {
    if (activeGlobalSection || normPath(path) !== normPath(resolvedPath)) {
      beginNavigation();
    }
    intendedPathRef.current = path;
    setActiveGlobalSection(null);
    setActiveLoaderKey(null);
    setDirectPreviewUrl(null);
    setCmsSelectedSection(null);
    setPinnedPageKey(null);
    setCurrentPath(path);
    persistLastPage({ path, pageKey: null, params: {} });
  };

  usePreviewNavigateHandler(previewStorageKey, navigatePreviewToAgentPath);

  const navigatePreviewToGlobalSection = (section: GlobalSectionEntry) => {
    // A Blocks v8 site has no isolated-section route (`/live/previews` is
    // v7's): show a page that has the block, the home page first. A block no
    // page uses has nothing to preview.
    if (isProtocolProject(contentBackend)) {
      const page = decofile
        ? previewPageForBlock(decofile, section.key, meta)
        : null;
      if (page) navigatePreviewToPage(page);
      else toast.info(t("sandbox.preview.blockOnNoPage"));
      return;
    }
    if (!sectionPreviewBase || !meta) {
      toast.error(t("sandbox.preview.previewMetadataNotReady"));
      return;
    }
    beginNavigation();
    intendedPathRef.current = null;
    const livePageRt = findLivePageResolveType(meta);
    const url = buildGlobalSectionPreviewUrl(
      sectionPreviewBase,
      livePageRt,
      section.key,
    );
    setActiveGlobalSection(section);
    setActiveLoaderKey(null);
    setDirectPreviewUrl(url);
    setCmsSelectedSection(null);
    workspace.selectTarget({ kind: "section", key: section.key });
  };

  // Loaders open full-width in the Blocks panel (form + Run), no canvas.
  const navigatePreviewToLoader = (loader: SavedRunnableEntry) => {
    if (!blocksEditingEnabled) return;
    setActiveGlobalSection(null);
    setActiveLoaderKey(loader.key);
    setDirectPreviewUrl(null);
    activateEditingMode("blocks");
    workspace.selectTarget({ kind: "loader", key: loader.key });
  };

  const handleCreatePage = async ({
    name,
    path,
    templateKey,
  }: {
    name: string;
    path: string;
    templateKey: string | null;
  }) => {
    if (!virtualMcpId || !branch) return;
    const pathError = validatePagePath(path);
    if (pathError) {
      setCreatePageError(pathError);
      return;
    }
    const trimmedPath = path.trim().startsWith("/")
      ? path.trim()
      : `/${path.trim()}`;
    if (pages.some((p) => normPath(p.path) === normPath(trimmedPath))) {
      setCreatePageError(
        t("sandbox.preview.pageAlreadyExists", { path: trimmedPath }),
      );
      return;
    }
    setCreatePageError(undefined);
    try {
      // On the hosted CMS a page not opened yet is listed without its body.
      const template = templateKey
        ? await loadBlock(decofile, templateKey)
        : undefined;
      if (templateKey && !template) {
        setCreatePageError(t("sandbox.preview.templateNoLongerExists"));
        return;
      }
      const result = await createPage.mutateAsync({
        name,
        path: trimmedPath,
        template,
        // A Blocks v8 site's page is typed from its schema, which may not
        // have arrived yet: read it rather than guess. v7 needs none.
        schema: isProtocolProject(contentBackend)
          ? {
              meta,
              loadMeta: async () => (await metaQuery.refetch()).data,
            }
          : undefined,
      });
      setCreatePageDialogOpen(false);
      toast.success(t("sandbox.preview.pageCreated", { name }));
      await sleep(DEV_SERVER_SETTLE_MS);
      navigatePreviewToPage({
        key: result.key,
        name: result.name,
        path: result.path,
      });
      activateEditingMode("blocks");
    } catch (error) {
      setCreatePageError(
        error instanceof PageSchemaNotReadyError
          ? t("sandbox.preview.pageSchemaNotReady")
          : error instanceof Error
            ? error.message
            : t("sandbox.preview.failedToCreatePage"),
      );
    }
  };

  const showPreviewToolbar = showPreviewToolbarFor({
    previewSurfaceActive,
    daemonReady,
    production: display.mode === "production",
    servePreviewUrl: servePreviewUrl(contentBackend),
  });

  /** CMS entries share the project-level gate used by Content and Blocks;
   *  router routes show without it. Session runtime and metadata readiness do
   *  not change the topbar's shape for a CMS project; the selector can expose
   *  setup/creation flows while data loads. */
  const pageSelectorVisible = showPageSelector({
    showPreviewToolbar,
    contentEditingEnabled,
    hasFrameworkRoutes: visibleFrameworkRoutes.length > 0,
  });
  const pickerPages = contentEditingEnabled ? filteredPages : [];
  const pickerGlobalSections = contentEditingEnabled
    ? filteredGlobalSections
    : [];

  const closePagePicker = () => {
    setPagesOpen(false);
    setPagesSearch("");
  };
  const pageName = contentEditingEnabled
    ? (activeGlobalSection?.name ?? activeLoader?.title ?? currentPage?.name)
    : undefined;
  const blocksLoading =
    contentEditingEnabled && (decofileQuery.isPending || metaQuery.isPending);
  const pagePickerLabel = blocksLoading
    ? previewOrigin(display.iframeBase)
    : pageName;
  const currentPickerValue = activeGlobalSection
    ? `section:${activeGlobalSection.key}`
    : activeLoaderKey
      ? `loader:${activeLoaderKey}`
      : contentEditingEnabled && currentPageKey
        ? `page:${currentPageKey}`
        : visibleFrameworkRoutes.includes(normPath(currentPath))
          ? `route:${normPath(currentPath)}`
          : undefined;
  const deviceLabel = t(DEVICE_LABEL_KEYS[previewDeviceSize]);
  const deviceIcon =
    previewDeviceSize === "mobile" ? (
      <Phone02 size={16} />
    ) : previewDeviceSize === "tablet" ? (
      <Tablet01 size={16} />
    ) : (
      <Monitor04 size={16} />
    );
  const urlControls = showPreviewToolbar ? (
    pageSelectorVisible ? (
      <div className="flex h-7 min-w-36 flex-1 items-stretch overflow-hidden rounded-[var(--studio-button-radius,calc(var(--radius)*1.333))] border border-border/60 bg-background transition-colors hover:border-border">
        <Tooltip>
          <TooltipTrigger asChild>
            <button
              type="button"
              onClick={handleDeviceToggle}
              aria-label={deviceLabel}
              className={cn(
                "flex w-7 shrink-0 items-center justify-center border-r border-border/60 text-muted-foreground transition-colors hover:bg-accent/50 hover:text-foreground",
                INSET_FOCUS_RING,
              )}
            >
              {deviceIcon}
            </button>
          </TooltipTrigger>
          <TooltipContent>{deviceLabel}</TooltipContent>
        </Tooltip>
        <Popover
          open={pagesOpen}
          onOpenChange={(open) => {
            setPagesOpen(open);
            if (!open) setPagesSearch("");
          }}
        >
          <PopoverTrigger asChild>
            <button
              type="button"
              aria-label={t("sandbox.preview.choosePage")}
              data-testid="preview-page-picker"
              title={
                blocksLoading
                  ? (pagePickerLabel ?? undefined)
                  : activeGlobalSection || activeLoader
                    ? pageName
                    : [pageName, currentPath].filter(Boolean).join(" · ")
              }
              className={cn(
                "group/page-picker flex min-w-0 flex-1 items-stretch whitespace-nowrap text-left text-xs text-muted-foreground",
                INSET_FOCUS_RING,
              )}
            >
              <span className="flex min-w-0 flex-1 items-center gap-1.5 px-2 transition-colors group-hover/page-picker:bg-accent/50 group-data-[state=open]/page-picker:bg-accent/50">
                {activeGlobalSection && (
                  <span className="inline-flex shrink-0 items-center gap-1 rounded bg-global-section/14 px-1.5 py-0.5 text-2xs font-medium text-global-section-fg dark:text-global-section-fg-dark">
                    <Globe01 size={11} />
                    {t("sandbox.preview.globalBadge")}
                  </span>
                )}
                {activeLoader && (
                  <span className="inline-flex shrink-0 items-center gap-1 rounded bg-muted px-1.5 py-0.5 text-2xs font-medium text-muted-foreground">
                    <Database01 size={11} />
                    {t("sandbox.preview.loaderBadge")}
                  </span>
                )}
                {pagePickerLabel && (
                  <span className="min-w-0 flex-1 truncate font-medium text-foreground">
                    {pagePickerLabel}
                  </span>
                )}
                {!blocksLoading && !activeGlobalSection && !activeLoader && (
                  <span
                    data-testid="preview-page-path"
                    // The end of a path tells pages apart, so it truncates from the left.
                    className={cn(
                      "min-w-0 truncate font-mono [direction:rtl]",
                      pagePickerLabel
                        ? "ml-auto shrink-[2] text-right text-muted-foreground md:@max-[40rem]/panel-toolbar:hidden"
                        : "flex-1 text-left text-foreground",
                    )}
                  >
                    <bdi dir="ltr">{currentPath}</bdi>
                  </span>
                )}
                <ChevronDown
                  size={12}
                  className={cn(
                    "shrink-0 transition-transform",
                    pagesOpen && "rotate-180",
                  )}
                />
              </span>
            </button>
          </PopoverTrigger>
          <PopoverContent
            className="w-112 max-w-[calc(100vw-2rem)] p-0"
            align="center"
            sideOffset={8}
          >
            <Command shouldFilter={false} defaultValue={currentPickerValue}>
              <CommandInput
                value={pagesSearch}
                onValueChange={(value) => {
                  setPagesSearch(value);
                  // cmdk skips scrolling when the highlighted item is unchanged.
                  pagesListRef.current?.scrollTo({ top: 0 });
                }}
                placeholder={t("sandbox.preview.searchPagesAndComponents")}
              />
              <CommandList ref={pagesListRef} className="max-h-80">
                <CommandEmpty>
                  {(!contentEditingEnabled || pages.length === 0) &&
                  visibleFrameworkRoutes.length === 0 &&
                  (!contentEditingEnabled || globalSections.length === 0) &&
                  visibleGlobalLoaders.length === 0
                    ? t("sandbox.preview.noPagesFound")
                    : t("sandbox.preview.noSearchResults")}
                </CommandEmpty>
                {pickerPages.length > 0 && (
                  <CommandGroup>
                    {pickerPages.map((page) => (
                      <CommandItem
                        key={page.key}
                        value={`page:${page.key}`}
                        aria-current={
                          currentPickerValue === `page:${page.key}` || undefined
                        }
                        title={`${page.name} · ${page.path}`}
                        onSelect={() => {
                          closePagePicker();
                          navigatePreviewToPage(page);
                        }}
                        className="gap-3 px-3 py-2.5 aria-[current=true]:bg-accent aria-[current=true]:text-accent-foreground"
                      >
                        <span className="min-w-0 flex-1 truncate text-sm">
                          {page.name}
                        </span>
                        <span className="min-w-0 max-w-1/2 truncate text-right font-mono text-xs text-muted-foreground">
                          {page.path}
                        </span>
                      </CommandItem>
                    ))}
                  </CommandGroup>
                )}
                {filteredFrameworkRoutes.length > 0 && (
                  <CommandGroup heading={t("sandbox.preview.siteRoutes")}>
                    {filteredFrameworkRoutes.map((route) => (
                      <CommandItem
                        key={route}
                        value={`route:${route}`}
                        aria-current={
                          currentPickerValue === `route:${route}` || undefined
                        }
                        title={route}
                        onSelect={() => {
                          closePagePicker();
                          navigatePreviewToAgentPath(route);
                        }}
                        className="px-3 py-2.5 aria-[current=true]:bg-accent aria-[current=true]:text-accent-foreground"
                      >
                        <span className="min-w-0 flex-1 truncate font-mono text-xs">
                          {route}
                        </span>
                      </CommandItem>
                    ))}
                  </CommandGroup>
                )}
                {pickerGlobalSections.length > 0 && (
                  <CommandGroup heading={t("sandbox.preview.globalComponents")}>
                    {pickerGlobalSections.map((section) => (
                      <CommandItem
                        key={section.key}
                        value={`section:${section.key}`}
                        aria-current={
                          currentPickerValue === `section:${section.key}` ||
                          undefined
                        }
                        className="aria-[current=true]:bg-accent aria-[current=true]:text-accent-foreground"
                        onSelect={() => {
                          closePagePicker();
                          navigatePreviewToGlobalSection(section);
                        }}
                      >
                        <span className="truncate">{section.name}</span>
                      </CommandItem>
                    ))}
                  </CommandGroup>
                )}
                {filteredGlobalLoaders.length > 0 && (
                  <CommandGroup heading={t("sandbox.preview.globalLoaders")}>
                    {filteredGlobalLoaders.map((loader) => (
                      <CommandItem
                        key={loader.key}
                        value={`loader:${loader.key}`}
                        aria-current={
                          currentPickerValue === `loader:${loader.key}` ||
                          undefined
                        }
                        className="aria-[current=true]:bg-accent aria-[current=true]:text-accent-foreground"
                        onSelect={() => {
                          closePagePicker();
                          navigatePreviewToLoader(loader);
                        }}
                      >
                        <span className="truncate">{loader.title}</span>
                      </CommandItem>
                    ))}
                  </CommandGroup>
                )}
              </CommandList>
            </Command>
            {contentEditingEnabled &&
              !activeGlobalSection &&
              !activeLoaderKey &&
              splitPathTemplate(currentPath).some(
                (token) => token.type !== "text",
              ) && (
                <div className="flex flex-wrap items-center gap-1 border-t px-3 py-3 text-xs text-muted-foreground">
                  {splitPathTemplate(currentPath).map((token, i) => {
                    if (token.type === "text")
                      return <span key={`text-${i}`}>{token.text}</span>;
                    const sources = pathParamSources[token.name];
                    if (!sources && blogOptions.length > 0) {
                      return (
                        <BlogPathParamChip
                          key={`${currentPageKey}:${token.name}`}
                          paramName={token.name}
                          template={currentPath}
                          value={pathParamValues[token.name] ?? ""}
                          options={blogOptions}
                          onPick={setPathParamValues}
                          onCommit={(value) =>
                            setPathParamValue(token.name, value)
                          }
                        />
                      );
                    }
                    return sources && pickerSandboxRef ? (
                      <PathParamPickerChip
                        key={`${currentPageKey}:${token.name}`}
                        sources={sources}
                        template={currentPath}
                        paramName={token.name}
                        value={pathParamValues[token.name] ?? ""}
                        sandboxRef={pickerSandboxRef}
                        onCommit={(value) =>
                          setPathParamValue(token.name, value)
                        }
                      />
                    ) : (
                      <PathParamInput
                        key={`${currentPageKey}:${token.name}`}
                        name={token.name}
                        value={pathParamValues[token.name] ?? ""}
                        onCommit={(value) =>
                          setPathParamValue(token.name, value)
                        }
                      />
                    );
                  })}
                </div>
              )}
            {contentEditingEnabled && (
              <div className="border-t p-1.5">
                <Button
                  variant="ghost"
                  className="w-full justify-start"
                  onClick={() => {
                    closePagePicker();
                    setCreatePageError(undefined);
                    setCreatePageDialogOpen(true);
                  }}
                >
                  <Plus size={16} />
                  {t("sandbox.preview.createNewPage")}
                </Button>
              </div>
            )}
          </PopoverContent>
        </Popover>
      </div>
    ) : (
      <span className="min-w-0 truncate text-xs text-muted-foreground">
        {previewLabel}
      </span>
    )
  ) : null;

  const previewNavigation =
    showPreviewToolbar || contentEditingEnabled ? (
      <div className="flex min-w-0 max-w-[24rem] flex-1 items-center justify-center gap-1">
        {/* With the page picker, the device toggle sits inside its pill. */}
        {!(showPreviewToolbar && pageSelectorVisible) && (
          <Tooltip>
            <TooltipTrigger asChild>
              <ToolbarIconButton
                onClick={handleDeviceToggle}
                aria-label={deviceLabel}
              >
                {deviceIcon}
              </ToolbarIconButton>
            </TooltipTrigger>
            <TooltipContent>{deviceLabel}</TooltipContent>
          </Tooltip>
        )}
        {urlControls}
        <div className="flex shrink-0 items-center gap-1">
          {previewAsAvailable && (
            <PreviewAsControl
              tests={previewTests}
              load={previewAsLoad}
              onOpen={() => setPreviewAsOpened(true)}
              options={previewOptions}
              onChange={(next) => {
                setPreviewOptions(next);
                // A pinned variant would hide what "Preview as" asks for.
                workspace.previewAsChanged();
              }}
              available={
                !!servePointerBase || !showsPublished || !previewOptionsActive
              }
            />
          )}
          {mobileApp && (
            <MobileAppPreviewButton
              virtualMcpId={virtualMcpId}
              config={mobileApp}
              draftPointer={hostedPointer}
              path={resolvedPath}
              at={appliedPreviewOptions.at}
            />
          )}
          <ToolbarIconButton
            onClick={handleOpenPreview}
            // A hosted draft's link waits for its pointer; v7 is as on main.
            disabled={hostedDraft && !openInNewTabUrl}
            aria-label={t("sandbox.preview.openInNewTab")}
          >
            <LinkExternal01 size={16} />
          </ToolbarIconButton>
        </div>
      </div>
    ) : null;

  // Desktop composition (portaled into the panel header's centre slot).

  // A v7 site keeps visual editing as before; a v8 one needs a chat to ask
  // (none in the account-less `/site-editor`).
  const canVisualEdit = (runsSiteCode || hasChat) && display.mode === "sandbox";

  // Desktop stays fluid until the canvas is narrower than its logical width; then (and always for mobile/tablet) the frame scales to fit.
  const previewViewport = PREVIEW_VIEWPORTS[previewDeviceSize];
  const previewFluid =
    previewDeviceSize === "desktop" &&
    (canvasSize.width === 0 ||
      canvasSize.width >= previewViewport.width + 2 * PREVIEW_OFFSET);
  const previewScale = previewFluid
    ? 1
    : Math.min(
        canvasSize.width > 0
          ? canvasSize.width / (previewViewport.width + 2 * PREVIEW_OFFSET)
          : 1,
        1,
      );
  const previewFrameStyle: CSSProperties = previewFluid
    ? { width: "100%", height: "100%" }
    : {
        width: `${previewViewport.width}px`,
        height:
          canvasSize.height > 0
            ? `${canvasSize.height / previewScale}px`
            : `${previewViewport.height}px`,
        transform: `scale(${previewScale})`,
        transformOrigin: "top center",
      };

  const previewTools = (
    <>
      {canVisualEdit && (showPreviewToolbar || contentEditingEnabled) && (
        <ToolbarIconButton
          onClick={toggleVisualEditing}
          aria-pressed={effectiveEditingMode === "visual"}
          aria-label={t("sandbox.preview.visualEditor")}
          active={effectiveEditingMode === "visual"}
        >
          <CursorClick01 size={16} />
        </ToolbarIconButton>
      )}
      {blocksEditingEnabled && (
        <Tooltip>
          <TooltipTrigger asChild>
            <ToolbarIconButton
              onClick={toggleBlocksEditing}
              aria-pressed={effectiveEditingMode === "blocks"}
              aria-label={t("sandbox.preview.blocksEditor")}
              active={effectiveEditingMode === "blocks"}
            >
              <LayoutAlt01 size={16} />
            </ToolbarIconButton>
          </TooltipTrigger>
          <TooltipContent>{t("sandbox.preview.blocksEditor")}</TooltipContent>
        </Tooltip>
      )}
      {jsonBlockKey && (
        <Tooltip>
          <TooltipTrigger asChild>
            <ToolbarIconButton
              onClick={toggleJsonPanel}
              aria-pressed={jsonPanelOpen}
              aria-label={t("sectionsEditor.sectionsEditor.viewJson")}
              active={jsonPanelOpen}
            >
              <Code01 size={16} />
            </ToolbarIconButton>
          </TooltipTrigger>
          <TooltipContent>
            {t("sectionsEditor.sectionsEditor.viewJson")}
          </TooltipContent>
        </Tooltip>
      )}
    </>
  );

  // A loader has no canvas, so its desktop Blocks form uses the whole panel.
  const blocksFullWidth =
    !!activeLoaderKey && effectiveEditingMode === "blocks";

  return (
    <div className="flex flex-col w-full h-full">
      {/* Auto-select the first entity for a picker param with no value yet, so
          navigating to a bare dynamic-route template lands on a real page.
          Each helper renders nothing and unmounts once its param is filled. */}
      {pickerSandboxRef &&
        Object.entries(pathParamSources).map(([name, sources]) =>
          (pathParamValues[name] ?? "") === "" ? (
            <PathParamAutoFill
              key={`${currentPageKey}:${name}`}
              sources={sources}
              template={currentPath}
              paramName={name}
              sandboxRef={pickerSandboxRef}
              onFill={(value) => setPathParamValue(name, value)}
            />
          ) : null,
        )}
      <>
        <Panel.Toolbar.Center.Portal
          fallback={
            <div className="flex min-w-0 items-center justify-center border-b p-2">
              {previewNavigation}
            </div>
          }
        >
          {previewNavigation}
        </Panel.Toolbar.Center.Portal>
        <Panel.Toolbar.Right.Portal fallback={previewTools}>
          {previewTools}
        </Panel.Toolbar.Right.Portal>
      </>
      <OtherChatNotice />

      <div className="flex-1 overflow-hidden relative">
        {blocksFullWidth ? (
          <div className="relative h-full min-h-0 overflow-hidden">
            <BlocksPanel
              virtualMcpId={virtualMcpId}
              externalSelection={cmsSelectedSection}
              onSectionPicked={scrollToSection}
              onViewJsonFile={toggleJsonPanel}
            />
            {jsonPanelOpen && jsonBlockKey && (
              <div className="absolute inset-0 z-10">
                <PageJsonPanel
                  key={
                    contentBackend.kind === "legacy"
                      ? undefined
                      : JSON.stringify([contentCacheKey, v8])
                  }
                  ref={jsonPanelHandleRef}
                  virtualMcpId={virtualMcpId}
                  pageKey={jsonBlockKey}
                  onClose={closeJsonPanel}
                />
              </div>
            )}
          </div>
        ) : (
          <ResizablePanelGroup
            orientation="horizontal"
            disabled={effectiveEditingMode !== "blocks"}
            className="relative isolate"
          >
            <ResizablePanel
              ref={blocksPanelRef}
              id="preview-blocks-editor"
              defaultSize={effectiveEditingMode === "blocks" ? "30%" : "0%"}
              minSize="20%"
              collapsible
              collapsedSize="0%"
              className="min-w-0 overflow-hidden"
            >
              {effectiveEditingMode === "blocks" && (
                <BlocksPanel
                  virtualMcpId={virtualMcpId}
                  externalSelection={cmsSelectedSection}
                  onSectionPicked={scrollToSection}
                  onViewJsonFile={toggleJsonPanel}
                />
              )}
            </ResizablePanel>
            {effectiveEditingMode === "blocks" && (
              <ResizableHandle withHandle />
            )}
            <ResizablePanel
              id="preview-canvas"
              defaultSize={effectiveEditingMode === "blocks" ? "70%" : "100%"}
              minSize="35%"
              className="min-w-0 overflow-hidden relative z-0"
            >
              <ResizablePanelGroup
                orientation="horizontal"
                disabled={!(jsonPanelOpen && jsonBlockKey)}
              >
                <ResizablePanel
                  id="preview-canvas-inner"
                  minSize="30%"
                  className="min-w-0 overflow-hidden"
                >
                  <div
                    ref={(node) => {
                      if (!node) return;
                      const measure = () =>
                        setCanvasSize((prev) =>
                          prev.width === node.clientWidth &&
                          prev.height === node.clientHeight
                            ? prev
                            : {
                                width: node.clientWidth,
                                height: node.clientHeight,
                              },
                        );
                      measure();
                      const observer = new ResizeObserver(measure);
                      observer.observe(node);
                      return () => observer.disconnect();
                    }}
                    className={cn(
                      // `overflow-clip`, not `hidden`: the scaled frame's layout box outgrows this container, and a scroll port would let the browser scroll it to reveal a focused descendant (section select), jumping the preview up.
                      "h-full relative overflow-clip flex justify-center",
                      previewSurfaceActive && !previewFluid && "bg-muted/30",
                    )}
                  >
                    {(navigating || contentSyncBusy) &&
                      previewSurfaceActive && <PreviewProgressBar />}

                    {display.showDecidingLoader && (
                      <div
                        data-testid="preview-deciding"
                        className="absolute inset-0 z-30 flex items-center justify-center"
                      >
                        <Spinner className="size-5 text-muted-foreground" />
                      </div>
                    )}

                    {display.showBlockingOverlay && (
                      <div className="absolute inset-0 z-30">
                        <SandboxStateCard
                          kind="starting"
                          progress={progress}
                          claimPhase={claimPhase}
                        />
                      </div>
                    )}

                    {/* Local mode stands in for the managed sandbox, so its lifecycle cards never own the canvas. */}
                    {!localPreviewUrl && previewState.kind === "suspended" && (
                      <div className="absolute inset-0 z-30">
                        <SandboxStateCard
                          kind="suspended"
                          onResume={lifecycle.resume}
                        />
                      </div>
                    )}

                    {!localPreviewUrl && previewState.kind === "errored" && (
                      <div className="absolute inset-0 z-30">
                        <SandboxStateCard
                          kind="errored"
                          error={previewState.error}
                          onRetry={lifecycle.retry}
                          connectionsHref={`/${org.slug}/settings/connections`}
                        />
                      </div>
                    )}

                    {display.showWakingPill && (
                      <div className="absolute top-4 left-1/2 z-20 flex max-w-md -translate-x-1/2 items-start gap-3 rounded-xl bg-muted px-4 py-3 shadow-soft pointer-events-none select-none">
                        <Spinner className="size-4.5 mt-0.5 shrink-0 text-muted-foreground" />
                        <div className="flex flex-col gap-0.5">
                          <span className="text-sm font-medium text-foreground">
                            {t("sandbox.preview.startingPreview")}
                          </span>
                          <span className="text-xs text-muted-foreground">
                            {t("sandbox.preview.startingPreviewHint")}
                          </span>
                        </div>
                      </div>
                    )}

                    {!display.showWakingPill &&
                      previewSurfaceActive &&
                      session.pullRequestDraft && (
                        <PullRequestPreviewPill
                          preview={session.pullRequestDraft}
                        />
                      )}

                    {effectiveEditingMode === "visual" && !visualElement && (
                      <div className="absolute top-2 left-1/2 -translate-x-1/2 z-20 flex items-center gap-1.5 rounded-full border border-special/40 bg-special/90 px-3 py-1 text-xs font-medium text-special-foreground shadow-soft backdrop-blur-sm pointer-events-none select-none">
                        <CursorClick01 size={12} />
                        {t("sandbox.preview.clickElementToAsk")}
                      </div>
                    )}
                    {effectiveEditingMode === "visual" && visualElement && (
                      <VisualEditorPrompt
                        element={visualElement}
                        onDismiss={() => setVisualElement(null)}
                      />
                    )}

                    {previewSurfaceActive && iframeSrc && (
                      <div
                        className={cn(
                          "shrink-0",
                          !previewFluid && "bg-background shadow-edge",
                        )}
                        style={previewFrameStyle}
                        onMouseLeave={clearEditorHover}
                      >
                        {/* TODO(security): this frame has no sandbox. It loads the
                            user's own dev server cross-origin and the editor drives it
                            (navigation, hover, postMessage), so picking the token set is
                            a change that needs the real sandbox running to verify — a
                            missing token silently breaks a customer's site preview.
                            Deliberately not bolted on during a lint sweep. */}
                        {/* oxlint-disable-next-line react/iframe-missing-sandbox */}
                        <iframe
                          // Key on the iframe base: remount when the base URL changes
                          // (branch switch, or the production→sandbox swap once the dev
                          // server is up). Path navigation is driven by `iframeSrc`.
                          key={display.iframeBase}
                          ref={previewIframeRef}
                          src={frameSrc}
                          className="w-full h-full border-0"
                          title={t("sandbox.preview.devServerPreviewTitle")}
                          onError={iframeRecovery.handleError}
                          onLoad={(event) => {
                            // The site's scripts run now and may take focus.
                            guardFrameFocus(event.currentTarget);
                            // A held Fast Preview pointer may go in now.
                            setFrameNavigation(frameNavigationLoaded);
                            // A Blocks v8 page may now swap a new URL of itself in.
                            setLoadedFrameSrc(frameSrc);
                            // A load reached the frame — cancel the recovery watchdog
                            // and reset its backoff before anything else.
                            iframeRecovery.handleLoad();
                            // The page finished loading — always clear the navigation
                            // indicator first, before any of the early returns below.
                            endNavigation();
                            loadedSrcRef.current = iframeSrcRef.current;
                            if (confirmsContentReloads) {
                              confirmPreviewReloaded(contentScope);
                            }
                            // Cross-origin frames (Fast Preview production AND the Local tunnel) skip the sandbox-only same-origin load handling; their real pages still take the CMS overlay via the framework's `editor::inject` listener.
                            if (display.mode !== "sandbox" || localPreviewUrl) {
                              if (
                                ((display.mode === "production" &&
                                  !display.showWakingPill) ||
                                  localPreviewUrl) &&
                                effectiveEditingMode === "blocks"
                              ) {
                                injectCmsEditor();
                              }
                              return;
                            }
                            // This is the VM dev-server preview (sandboxed running app),
                            // NOT an MCP app. MCP apps render via <MCPAppRenderer/>.
                            track("vm_preview_loaded", {
                              view_mode: effectiveEditingMode,
                              vm_id: vmEntry?.sandboxHandle ?? null,
                              // Intentionally excluding the full previewUrl — it can contain
                              // ephemeral tokens / user data in the query string.
                            });
                            // Sync currentPath when the user navigates inside the iframe.
                            // Skip while a programmatic navigation is pending — stale
                            // onLoad events from the previous URL would reset us to "/".
                            if (!activeGlobalSection) {
                              try {
                                const iframePath =
                                  previewIframeRef.current?.contentWindow
                                    ?.location?.pathname;
                                if (!iframePath) return;
                                const intended = intendedPathRef.current;
                                if (intended !== null) {
                                  intendedPathRef.current = null;
                                  // Stale onLoad from the previous URL — ignore.
                                  if (
                                    normPath(iframePath) !== normPath(intended)
                                  ) {
                                    return;
                                  }
                                }
                                // Keep the template as currentPath when the loaded
                                // path is just the template with params filled in —
                                // otherwise the page match and param inputs are lost.
                                if (
                                  normPath(iframePath) ===
                                  normPath(resolvedPath)
                                ) {
                                  return;
                                }
                                setCurrentPath(iframePath);
                                persistLastPage({
                                  path: iframePath,
                                  pageKey: pinnedPageKey,
                                  params: pathParamValues,
                                });
                              } catch {
                                // Cross-origin — can't read, keep current value
                              }
                            }
                            if (effectiveEditingMode === "visual") {
                              injectVisualEditor();
                            }
                            if (effectiveEditingMode === "blocks") {
                              injectCmsEditor();
                            }
                          }}
                        />
                      </div>
                    )}
                  </div>
                </ResizablePanel>
                {jsonPanelOpen && jsonBlockKey && (
                  <>
                    <ResizableHandle withHandle />
                    <ResizablePanel
                      id="preview-json-editor"
                      defaultSize="43%"
                      minSize="20%"
                      className="min-w-0 overflow-hidden"
                    >
                      <PageJsonPanel
                        key={
                          contentBackend.kind === "legacy"
                            ? undefined
                            : JSON.stringify([contentCacheKey, v8])
                        }
                        ref={jsonPanelHandleRef}
                        virtualMcpId={virtualMcpId}
                        pageKey={jsonBlockKey}
                        onClose={closeJsonPanel}
                      />
                    </ResizablePanel>
                  </>
                )}
              </ResizablePanelGroup>
            </ResizablePanel>
          </ResizablePanelGroup>
        )}
      </div>
      <CreatePageModal
        open={createPageDialogOpen}
        onOpenChange={setCreatePageDialogOpen}
        isPending={createPage.isPending}
        error={createPageError}
        templates={pages}
        onSubmit={handleCreatePage}
      />
    </div>
  );
}
