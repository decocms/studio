import {
  contentReadFailure,
  isDecofileEmpty,
  toBlocksQueryState,
} from "@/layouts/main-panel-tabs/blocks-tab-state";
import { isBlockBody } from "@/cms/block-body";
import { CmsBlockBoundary } from "@/cms/block-boundary";
import { useBlogAi } from "@/hooks/use-blog-ai";
import { useBlogView } from "@/hooks/use-blog-view";
import { useLegacyBlogPostFormat } from "@/hooks/use-legacy-blog-post-format";
import { useOrgFlag } from "@/hooks/use-organization-settings";
import { useOptionalChatTask } from "@/components/chat/chat-context";
import { Spinner } from "@decocms/ui/components/spinner.tsx";
import { Suspense, lazy, useRef, useState } from "react";
import { useSearch } from "@tanstack/react-router";
import {
  type NamedRuleViews,
  NamedRuleViewsProvider,
} from "@/components/sections-editor/named-rule-step";
import { BlocksSiteEditorProvider } from "@/components/sections-editor/blocks-site-editor";
import { useContentLink } from "@/components/sections-editor/content-link";
import { SiteDraftViewHeader } from "@/components/site-draft-bar/view-header";
import {
  AlertCircle,
  CornerUpRight,
  Cube01,
  File02,
  Globe01,
  Grid01,
  LayoutAlt01,
  Plus,
  SearchLg,
  Tag01,
  Users01,
} from "@untitledui/icons";
import { toast } from "sonner";
import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
} from "@decocms/ui/components/alert-dialog.tsx";
import { Button, buttonVariants } from "@decocms/ui/components/button.tsx";
import { ScrollArea } from "@decocms/ui/components/scroll-area.tsx";
import {
  Tooltip,
  TooltipContent,
  TooltipTrigger,
} from "@decocms/ui/components/tooltip.tsx";
import { cn } from "@decocms/ui/lib/utils.ts";
import { useT } from "@/i18n/use-t.ts";
import { useProjectContext } from "@/sdk";
import { useChatTask } from "@/components/chat/context";
import {
  useDecofile,
  useEnsureDecofileBlocks,
  useIndexNamesOfType,
  useLoadDecofileBlock,
} from "@/components/sections-editor/use-decofile";
import { useLiveMeta } from "@/components/sections-editor/use-live-meta";
import {
  liveMetaSchemaPollInterval,
  type SchemaPollWindow,
} from "./schema-poll";
import { hasCmsSettingsType } from "./cms-settings";
import {
  keptTheirVersion,
  useSaveBlock,
} from "@/components/sections-editor/use-save-block";
import { useDeleteBlock } from "@/components/sections-editor/use-delete-block";
import {
  extractGlobalSections,
  extractPages,
  findSiteAppEntry,
  hasEditableDecoContent,
  resolveDeepLinkPage,
  type GlobalSectionEntry,
  type PageDeepLink,
  type PageEntry,
} from "@/components/sections-editor/page-list";
import { buildAppCatalog, type AppCatalogEntry } from "./app-catalog";
import { AppInstallPanel } from "./app-install-panel";
import { ListEmpty } from "./list-empty";
import { useInstallApp } from "@/hooks/use-install-app";
import { useLocalPreviewUrl } from "@/hooks/use-local-preview-url";
import { useNewBlocksEditorState } from "@/hooks/use-new-blocks-editor";
import { usePanelNavigate } from "@/layouts/main-panel-tabs/use-panel-navigate";
import { useSiteTechnology } from "@/hooks/use-site-technology";
import { siteAppRegistry } from "@decocms/shared/site-apps";
import { normalizePagePath } from "@/components/sections-editor/page-path-utils";
import {
  appendPageVariantSections,
  getPageVariantCount,
  getPageVariantSectionsAt,
} from "@/components/sections-editor/page-variants";
import { listAvailableSections } from "@/components/sections-editor/section-catalog";
import { useReferencedBlockSaver } from "@/components/sections-editor/save-referenced-block";
import { CollectionsSidebar } from "./collections-sidebar";
import { useSandboxEvents } from "@/components/sandbox/hooks/use-sandbox-events";
import { useSandboxLifecycle } from "@/components/sandbox/hooks/sandbox-lifecycle-context";
import { SandboxStateRenderer } from "./sandbox-state-renderer";
import { SchemalessEditor } from "./schemaless-editor";
import { isNoSchemaMeta } from "@/components/sections-editor/schemaless";
import { resolveContentSandboxGate } from "./content-sandbox-gate";
import { useSessionRuntime } from "@/hooks/use-session-runtime";
import {
  buildDuplicatePage,
  buildEmptyPage,
  generateUniquePageBlockKey,
  nextUniqueBlockKey,
  nextUniqueName,
  nextUniquePagePath,
} from "./content-mutations";
import { PageFormDialog, type PageFormMode } from "./page-form-dialog";
import { RedirectFormDialog } from "./redirect-form-dialog";
import { SectionRenameDialog } from "./section-rename-dialog";
import { useShownWhileClosing } from "./closing-dialog";
import {
  appendRedirectRule,
  buildRedirectBlock,
  extractRedirectRules,
  extractRedirects,
  generateRedirectBlockKey,
  REDIRECT_LOADER_RESOLVE_TYPES,
  REDIRECTS_RESOLVE_TYPE,
  redirectRuleOf,
  redirectsBlockName,
  removeRedirectRule,
  type RedirectEntry,
  type RedirectPayload,
} from "./redirect-data";
import { RedirectTypeBadge } from "./redirect-type-badge";
import {
  type BlogEntry,
  type BlogKind,
  BLOG_KINDS,
  BRAND_BLOCK_KEY,
  CONTEXT_BLOCK_KEY,
  FORMATS_BLOCK_KEY,
  BLOG_SINGULAR,
  buildBlogBlock,
  emptyBlogPayload,
  generateBlogKey,
  uniqueCategorySlug,
  getBlogPayload,
  isBlogKind,
  isBlogRecordType,
  listAllPostPayloads,
  missingFieldsLabel,
  postIdOfKey,
  buildPostBlock,
  removeCategoryFromPost,
  scanBlogEntries,
  stampPostModified,
} from "./blog/blog-data";
import type { ContentSearchParams } from "./content-search-params";
import {
  rescheduleToDay,
  scheduledPostPayload,
} from "./blog/post-calendar-data";
import { usePostStatusMove } from "./blog/use-post-status-move";
import { PostsWorkspace, type PostsView } from "./blog/posts-workspace";
import { SavedPageJsonDialog } from "@/components/sections-editor/page-json-dialog";
import { RunnableBlocksBrowser } from "./runnable-blocks-browser";
import { countAvailableRunnables } from "./runnable-catalog";
import { EmptyMessage } from "./empty-message";
import { SectionsRightPane } from "./sections-right-pane";
import { useConflictMembers } from "@/components/sections-editor/conflict-author";
import { useNeverPublished } from "@/components/sections-editor/use-never-published";
import { ItemActions } from "./item-actions";
import { ItemRow } from "./item-row";
import {
  BlocksEmptyState,
  BlocksErrorState,
  ContentBackendWaiting,
  isSiteNotOwned,
  SiteNotOwnedState,
} from "@/layouts/main-panel-tabs/blocks-tab-states";
import { deleteConfirmKey } from "./delete-copy";
import { useContentBackend } from "@/cms/use-content-backend";
import {
  isProtocolProject,
  isSandboxProtocol,
  contentBackendScopeKey,
  servePreviewUrl,
} from "@/components/sections-editor/content-backend";
import {
  categoryAncestors,
  type CategoryTreeRow,
  orderCategoryTree,
} from "./blog/category-tree";
import {
  GroupHeader,
  groupSavedSectionsByResolveType,
} from "./section-group-header";
import { protocolDecofileCacheKey } from "@/components/sections-editor/use-decofile";
import { useContentChanges, useDeletedCopies } from "@/cms/content-changes";
import { useContentDiscard } from "@/components/thread/repository/use-cms-publish-actions";
import {
  buildContentTypes,
  type ContentEntry,
  type ContentType,
  type ContentTypeTree,
  entryName,
  findLinkedEntry,
  redirectRowOf,
} from "./content-types";
import {
  ContentTypesSidebar,
  type ContentTypesView,
  useTypeLabel,
} from "./content-types-sidebar";
import { ContentTypesTable } from "./content-types-table";

const AppEditor = lazy(() =>
  import("./app-editor").then((m) => ({ default: m.AppEditor })),
);

const CmsSettingsEditor = lazy(() =>
  import("./cms-settings-editor").then((m) => ({
    default: m.CmsSettingsEditor,
  })),
);

const PostEditor = lazy(() =>
  import("./blog/post-editor").then((m) => ({ default: m.PostEditor })),
);

const RecordEditor = lazy(() =>
  import("./blog/record-editor").then((m) => ({ default: m.RecordEditor })),
);

const BlogContext = lazy(() =>
  import("./blog/context").then((m) => ({
    default: m.BlogContext,
  })),
);

const CategoryEditor = lazy(() =>
  import("./blog/category-editor").then((m) => ({ default: m.CategoryEditor })),
);

const SectionsEditor = lazy(() =>
  import("@/components/sections-editor/sections-editor").then((m) => ({
    default: m.SectionsEditor,
  })),
);

const SeoEditor = lazy(() =>
  import("@/components/sections-editor/seo-editor").then((m) => ({
    default: m.SeoEditor,
  })),
);

const VariantCalendar = lazy(() =>
  import("./variant-calendar/variant-calendar").then((m) => ({
    default: m.VariantCalendar,
  })),
);

const PostCalendar = lazy(() =>
  import("./blog/post-calendar").then((m) => ({ default: m.PostCalendar })),
);

const RedirectEditor = lazy(() =>
  import("./redirect-editor").then((m) => ({ default: m.RedirectEditor })),
);

/** Types whose list rows show fields of the body: loaded with the list (hosted v8). */
function isBodyListedType(type: string): boolean {
  return isBlogRecordType(type) || isSiteBodyListedType(type);
}

/** {@link isBodyListedType} when the blog is the Blog view's, not listed here. */
function isSiteBodyListedType(type: string): boolean {
  return (
    type === REDIRECTS_RESOLVE_TYPE ||
    type === "redirect" ||
    REDIRECT_LOADER_RESOLVE_TYPES.has(type)
  );
}

export type CollectionId =
  | "pages"
  | "sections"
  | "apps"
  | "site"
  | "seo"
  | "settings"
  | "calendar"
  | "post-schedule"
  | "loaders"
  | "actions"
  | "redirects"
  | "context"
  | BlogKind;

/**
 * The collection actually shown.
 *
 * `activeCollection` is local state and the context tab is reachable only by
 * clicking its row, so no link can land on it — but someone already there when
 * an admin turns the AI-blog flag off would be looking at a tab the menu no
 * longer lists. Normalising once at the source spares every reader downstream
 * a guard of its own.
 */
export function visibleCollection(
  active: CollectionId,
  blogAi: boolean,
  /** A Blocks (v8) site: its campaigns are the Calendar view, not a tab here. */
  blocksV8 = false,
  /** The org's Blog view (`blog_view_enabled`) holds the blog instead. */
  blogView = false,
): CollectionId {
  if (blogView && isBlogCollection(active)) return "pages";
  if (active === "context" && !blogAi) return "posts";
  if (blocksV8 && active === "calendar") return "pages";
  return active;
}

/** The blog's collections: its records, its schedule and its brand context. */
function isBlogCollection(id: CollectionId): boolean {
  return isBlogKind(id) || id === "post-schedule" || id === "context";
}

/**
 * A `?contentCollection=` deep link's collection: a blog collection (the Blog
 * Manager's "Editar no Studio"), unless the org's Blog view takes those, and
 * Sections (the Experiments tab's links and content links to a saved
 * section). Anything else opens Pages.
 */
export function deepLinkCollection(
  param: string | undefined,
  blogView = false,
): CollectionId | null {
  if (!param) return null;
  if (isBlogKind(param as CollectionId)) {
    return blogView ? null : (param as CollectionId);
  }
  return param === "sections" ? param : null;
}

export type CollectionCounts = Record<
  | "pages"
  | "sections"
  | "apps"
  | "loaders"
  | "actions"
  | "redirects"
  | "posts"
  | "authors"
  | "categories",
  number
>;

type Selection =
  | { collection: "pages"; key: string; path: string }
  | { collection: "sections"; key: string }
  | {
      collection: "available-section";
      resolveType: string;
      title: string;
    }
  | { collection: "apps"; key: string }
  /** A catalogue app with no block yet: the panel that installs it. */
  | { collection: "available-app"; id: string }
  | { collection: "redirects"; key: string }
  | { collection: BlogKind; key: string }
  | null;

/** A raw manifest section the user can customize and save as a global block. */
export interface AvailableSectionEntry {
  resolveType: string;
  title: string;
  description?: string;
}

type PageDialogState = {
  mode: PageFormMode;
  sourceKey: string | null; // null for "create"
  initialName: string;
  initialPath: string;
} | null;

type DeleteTarget =
  | { kind: "page"; key: string; label: string }
  | { kind: "section"; key: string; label: string }
  | {
      kind: "redirect";
      key: string;
      label: string;
      rule?: {
        block: string;
        index: number;
        body: Record<string, unknown>;
      } | null;
    }
  | { kind: "blog"; blogKind: BlogKind; key: string; label: string }
  | null;

export interface ContentBrowserProps {
  /** Storefront "." deep-link: preselect this page once the decofile loads. */
  deepLinkPage?: PageDeepLink;
}

export function ContentBrowser({ deepLinkPage }: ContentBrowserProps) {
  const { currentBranch: branch, virtualMcpId } = useChatTask();
  const { org } = useProjectContext();

  const vmEvents = useSandboxEvents();
  // Resolve the sandbox from the shared lifecycle context — the same source
  // Preview reads. A thread-scoped repo bound by `load_repo` lives on the
  // thread (not the agent entity), and the lifecycle provider already merges
  // that in. Reading only the agent's sandboxMap would miss it
  // and strand Content on "starting" for the ephemeral Decopilot agent.
  const lifecycle = useSandboxLifecycle();
  const { runtime, previewServerUrl } = useSessionRuntime(virtualMcpId);
  const fastPreviewActive = runtime === "cms";
  // A content-protocol backend has nothing to boot either.
  const contentBackend = useContentBackend(virtualMcpId, branch);
  const protocolActive = isProtocolProject(contentBackend);
  const gate = resolveContentSandboxGate({
    fastPreviewActive: fastPreviewActive || protocolActive,
    sandboxProtocol: isSandboxProtocol(contentBackend),
    previewState: lifecycle.previewState,
    lifecyclePhase: vmEvents.lifecycle.phase,
  });

  if (gate.kind === "sandbox-card") {
    return (
      <SandboxStateRenderer
        state={gate.state}
        claimPhase={vmEvents.phase}
        lifecycle={vmEvents.lifecycle}
        onStart={lifecycle.start}
        connectionsHref={`/${org.slug}/settings/connections`}
      />
    );
  }

  if (!virtualMcpId || !branch) {
    return <EmptyMessage title="Waiting for sandbox context…" />;
  }

  // A v8 site another project owns: say where it's edited, never an error.
  if (isSiteNotOwned(contentBackend)) return <SiteNotOwnedState />;
  // v7 or v8 isn't decided yet: wait (and say so when its read is retried).
  if (contentBackend.kind === "pending") {
    return <ContentBackendWaiting backend={contentBackend} />;
  }

  return (
    <ContentBrowserReady
      key={
        contentBackend.kind === "legacy"
          ? undefined
          : JSON.stringify([
              org.slug,
              virtualMcpId,
              branch,
              contentBackendScopeKey(contentBackend),
            ])
      }
      orgSlug={org.slug}
      virtualMcpId={virtualMcpId}
      branch={branch}
      // The protocol never runs site code: nothing executes against a pod.
      previewUrl={protocolActive ? null : lifecycle.previewUrl}
      sitePreviewUrl={
        contentBackend.kind === "protocol" && contentBackend.source === "local"
          ? servePreviewUrl(contentBackend)
          : fastPreviewActive
            ? previewServerUrl
            : lifecycle.previewUrl
      }
      deepLinkPage={deepLinkPage}
      devServerReady={gate.devServerReady}
      sandboxWarming={gate.sandboxWarming}
    />
  );
}

function ContentBrowserReady({
  orgSlug,
  virtualMcpId,
  branch,
  previewUrl,
  sitePreviewUrl,
  deepLinkPage,
  devServerReady,
  sandboxWarming,
}: {
  orgSlug: string;
  virtualMcpId: string;
  branch: string;
  /**
   * Sandbox dev-server origin — `null` without a pod, so anything that
   * executes against it (loaders, actions, `@options` fields) stays disabled
   * in a sandbox-less session, exactly as before.
   */
  previewUrl: string | null;
  /**
   * Origin for LINKS to the site's own pages, which a sandbox-less session
   * points at its preview server. Read-only navigation targets the browser
   * follows — never a fetch the server makes on the user's behalf.
   */
  sitePreviewUrl: string | null;
  /** Storefront "." deep-link: preselect this page once the decofile loads. */
  deepLinkPage?: PageDeepLink;
  devServerReady: boolean;
  sandboxWarming: boolean;
}) {
  const t = useT();
  const threadId = useOptionalChatTask()?.taskId ?? null;
  const fetchParams = { orgSlug, virtualMcpId, branch, threadId, previewUrl };
  const contentBackend = useContentBackend(virtualMcpId, branch);
  const v8 = contentBackend.kind !== "legacy";
  // The protocol never runs site code: no app install, no Run.
  const runsSiteCode = !isProtocolProject(contentBackend);
  /** A hosted v8 draft: a delete is a draft change, undone by discarding it. */
  const hostedDraft =
    contentBackend.kind === "protocol" && contentBackend.source === "github";
  // The reconcile window names who made the other change (hosted v8).
  useConflictMembers(hostedDraft);
  // A block the draft created: deleting it is no change Publish lists.
  const neverPublished = useNeverPublished({ orgSlug, virtualMcpId, branch });
  // Hosted v8: the tab lists the site's content types, each entry with its
  // status in the draft (the draft's changes, which the header's Publish
  // already polls; a deletion's published copy from the changes' sides).
  const typesMode = hostedDraft;
  const typesBackend =
    hostedDraft && contentBackend.kind === "protocol" ? contentBackend : null;
  const typesCacheKey = typesBackend
    ? protocolDecofileCacheKey({ orgSlug, virtualMcpId, branch }, typesBackend)
    : null;
  const draftChanges = useContentChanges(typesBackend, typesCacheKey);
  // Only the deletions' published copies, read again only when they change.
  const deletedCopies = useDeletedCopies(
    typesBackend,
    typesCacheKey,
    draftChanges.data,
  );
  const discardChanges = useContentDiscard({
    orgSlug,
    virtualMcpId,
    branch,
    refresh: () => draftChanges.refetch(),
  });
  const typeLabel = useTypeLabel();
  const [typesView, setTypesView] = useState<ContentTypesView | null>(null);
  // The entry a content type's row opened (its editor shows, with a way back
  // to the view it was opened from; `from: null`: the sidebar opened it).
  const [openEntry, setOpenEntry] = useState<{
    typeId: string;
    key: string;
    from: ContentTypesView | null;
  } | null>(null);
  const [restoring, setRestoring] = useState<string | null>(null);
  // A changed entry whose discard is being confirmed: kept after the dialog
  // closes, so its title doesn't empty while the dialog animates out.
  const [discardTarget, setDiscardTarget] = useState<ContentEntry | null>(null);
  const [discardOpen, setDiscardOpen] = useState(false);
  const [isDiscarding, setIsDiscarding] = useState(false);
  // Which editor this site gets (v8: the new one): waited on with the data,
  // so neither editor shows and then swaps to the other.
  const editorUndecided = useNewBlocksEditorState() === undefined;
  const {
    data: decofile,
    isLoading: decofileLoading,
    refetch: refetchDecofile,
    status: decofileStatus,
    error: decofileError,
  } = useDecofile(fetchParams, { fetchEnabled: devServerReady });
  // Hosted v8: the lists read only the index; the bodies a view shows are
  // loaded as it opens them (useEnsureDecofileBlocks). Type lists whose rows
  // show fields of the body (blog records, redirect rules, the site app)
  // load their blocks.
  const scope = { orgSlug, virtualMcpId, branch };
  // With the org's Blog view on, the blog isn't listed here.
  const blogView = useBlogView();
  const typeListNames = useIndexNamesOfType(
    hostedDraft ? scope : null,
    blogView ? isSiteBodyListedType : isBodyListedType,
  );
  const typeListLoad = useEnsureDecofileBlocks(
    hostedDraft ? scope : null,
    typeListNames,
  );

  // Blog Manager's "Editar no Studio" redirect: ?contentCollection=posts&
  // contentItem=<blockKey> pre-selects a blog collection and opens a specific
  // record. Read once via a lazy initializer (not an effect) — normal
  // navigation takes over afterwards, same one-shot shape as the storefront
  // "." deep-link below.
  const contentDeepLink = useSearch({ strict: false }) as ContentSearchParams;
  const contentLink = useContentLink();
  const [storedCollection, setActiveCollection] = useState<CollectionId>(
    () =>
      deepLinkCollection(contentDeepLink.contentCollection, blogView) ??
      "pages",
  );
  const blogAi = useBlogAi();
  const legacyContent = useLegacyBlogPostFormat(virtualMcpId);
  const activeCollection = visibleCollection(
    storedCollection,
    blogAi,
    !runsSiteCode,
    blogView,
  );
  const { openPanel } = usePanelNavigate();
  // Where a variant's test or campaign is managed: the Experiments and
  // Calendar views. Both keep the open thread, so they work in this same draft.
  // A test opens on itself in the Experiments app (`?test=`).
  const namedRuleViews: NamedRuleViews = {
    open: (kind, name) => {
      if (kind === "campaigns") openPanel("calendar");
      else {
        openPanel("experiments", {
          search: name ? (prev) => ({ ...prev, test: name }) : undefined,
        });
      }
    },
  };
  const [selection, setSelection] = useState<Selection>(() =>
    contentDeepLink.contentItem &&
    (isBlogKind(activeCollection) || activeCollection === "sections")
      ? { collection: activeCollection, key: contentDeepLink.contentItem }
      : null,
  );
  const selectedKey = selection && "key" in selection ? selection.key : null;
  // A content link's section and field, for the block it opens: the saved
  // section seeded above, or the page the deep link below resolves. Kept while
  // that block stays open (its editor remounts when the session's draft
  // branch arrives) and dropped once anything else is opened.
  const [fieldLink, setFieldLink] = useState<{
    key: string | null;
    section?: number;
    field?: string;
  } | null>(() =>
    contentDeepLink.contentSection !== undefined || contentDeepLink.contentField
      ? {
          key: selectedKey,
          section: contentDeepLink.contentSection,
          field: contentDeepLink.contentField,
        }
      : null,
  );
  if (fieldLink?.key && fieldLink.key !== selectedKey) setFieldLink(null);
  const fieldLinkFor = (key: string) =>
    fieldLink?.key === key
      ? { section: fieldLink.section, field: fieldLink.field }
      : null;
  // The open block and the blocks it references directly.
  const openBlockKey = selectedKey ?? openEntry?.key ?? null;
  const openBlockNames =
    openBlockKey === null
      ? []
      : [redirectRuleOf(openBlockKey, decofile ?? {})?.block ?? openBlockKey];
  const openBlockLoad = useEnsureDecofileBlocks(
    hostedDraft ? scope : null,
    [
      ...openBlockNames,
      ...(activeCollection === "context"
        ? [BRAND_BLOCK_KEY, CONTEXT_BLOCK_KEY, FORMATS_BLOCK_KEY]
        : []),
    ],
    { withRefs: true },
  );
  const editorLoad = {
    ready: typeListLoad.ready && openBlockLoad.ready,
    failed: typeListLoad.failed || openBlockLoad.failed,
    retry: () => {
      typeListLoad.retry();
      openBlockLoad.retry();
    },
  };
  // Page that should open with the inline SEO form in SectionsEditor.
  const [openPageSeoKey, setOpenPageSeoKey] = useState<string | null>(null);
  /**
   * The open schema wait, so the budget in `liveMetaSchemaPollInterval` is a
   * delta rather than the query's lifetime counter. A ref because
   * `refetchInterval` runs outside render, where state would be a loop.
   */
  const schemaPollWindow = useRef<SchemaPollWindow | null>(null);
  /**
   * Whether that wait is still open, for the editor to say so. The budget is
   * the only thing that ends a wait no build will ever satisfy, and the editor
   * cannot see it — left to itself it spins over "appears once the site is
   * built" for as long as the block stays open.
   */
  const [schemaWaitOpen, setSchemaWaitOpen] = useState(false);
  const {
    data: meta,
    isLoading: metaLoading,
    refetch: refetchMeta,
    status: metaStatus,
    error: metaError,
  } = useLiveMeta(fetchParams, {
    fetchEnabled: devServerReady,
    refetchInterval: (query) => {
      const currentMeta = query.state.data;
      // The block whose schema is being waited for, when one is open. An app's
      // comes off its own block; the Site tab's comes off the site app the
      // manifest names, falling back to the block's own resolveType.
      let resolveType: string | undefined;
      if (
        activeCollection === "apps" &&
        selection &&
        selection.collection === "apps"
      ) {
        const block = decofile?.[selection.key] as
          | Record<string, unknown>
          | undefined;
        resolveType =
          typeof block?.__resolveType === "string"
            ? block.__resolveType
            : undefined;
      } else if (activeCollection === "site" && decofile) {
        const siteEntry = currentMeta
          ? findSiteAppEntry(decofile, currentMeta)
          : null;
        const siteBlock = decofile.site as Record<string, unknown> | undefined;
        resolveType =
          siteEntry?.resolveType ??
          (typeof siteBlock?.__resolveType === "string"
            ? siteBlock.__resolveType
            : undefined);
      }
      const decision = liveMetaSchemaPollInterval({
        resolveType,
        meta: currentMeta,
        // Failed reads count against the budget too: a dev server that never
        // comes back would otherwise buy an unlimited wait.
        reads: query.state.dataUpdateCount + query.state.errorUpdateCount,
        window: schemaPollWindow.current,
      });
      schemaPollWindow.current = decision.window;
      const open = decision.interval !== false;
      setSchemaWaitOpen((prev) => (prev === open ? prev : open));
      return decision.interval;
    },
  });
  // Storefront "." deep-link: open the visited page once the decofile loads. One-shot, so a later manual selection is never clobbered.
  const hasDeepLink = !!(
    deepLinkPage?.pageId ||
    deepLinkPage?.path ||
    deepLinkPage?.pathTemplate
  );
  const [seededDeepLink, setSeededDeepLink] = useState(false);
  // A content link to a saved block's form (`?contentItem=` with no
  // collection): resolved against the content types once they're known (see
  // below), one-shot like the page link.
  const linkedItem = contentDeepLink.contentCollection
    ? undefined
    : contentDeepLink.contentItem;
  const [seededItemLink, setSeededItemLink] = useState(false);
  // Waits for the schema too: it says which block types are pages.
  if (
    hasDeepLink &&
    !seededDeepLink &&
    selection === null &&
    decofile &&
    !metaLoading
  ) {
    setSeededDeepLink(true);
    const match = resolveDeepLinkPage(
      extractPages(decofile, meta),
      deepLinkPage ?? {},
    );
    if (match) {
      setActiveCollection("pages");
      setSelection({ collection: "pages", key: match.key, path: match.path });
      if (fieldLink) setFieldLink({ ...fieldLink, key: match.key });
    } else if (fieldLink) {
      setFieldLink(null);
    }
  }
  const [searchQuery, setSearchQuery] = useState("");
  // Posts workspace view + grouping — lifted so they survive opening a post.
  const [postsView, setPostsView] = useState<PostsView>("list");
  const selectItem = (next: Selection) => {
    setSelection(next);
    setOpenPageSeoKey(null);
  };
  // Reset search when switching collections (derived-state sync pattern).
  const [prevCollection, setPrevCollection] = useState(activeCollection);
  if (prevCollection !== activeCollection) {
    setPrevCollection(activeCollection);
    setSearchQuery("");
  }

  const { createTask } = useChatTask();
  /**
   * Installing writes code; a Fast Preview session only edits content, so the
   * app's schema would never reach the manifest and it could never be
   * configured. `resolved` gates the read: until the project row lands,
   * `runtime` is the shape of an answer rather than one.
   */
  const session = useSessionRuntime(virtualMcpId);
  const siteTechnology = useSiteTechnology(virtualMcpId, meta ?? undefined);
  /**
   * Installing writes to the repository, so it needs a stack to write FOR.
   * `metadata.runtime.selected` is unset until a project's first sandbox
   * start; until then the catalogue is browsable and the apps are not
   * installable, rather than installed in a guessed format. Local mode
   * renders a pasted tunnel and persists nothing, so it has none either.
   */
  const localPreviewUrl = useLocalPreviewUrl(virtualMcpId).url;
  /**
   * The org's own switch, off until an admin turns it on (Settings →
   * General → Site editor). Told apart from the other two reasons below
   * because it is the only one with something to do about it.
   */
  const installFlagOn = useOrgFlag("site_apps_install_enabled");
  const canInstallApps =
    installFlagOn && siteTechnology !== null && !localPreviewUrl;
  /**
   * Installable apps come from this repository's registry
   * (`@decocms/shared/site-apps`), not a fetch: the catalogue ships with the
   * code that knows how to install each entry, so the two cannot drift. An
   * unknown stack contributes none, leaving only what the runtime reports.
   *
   * Built on every render rather than behind the Apps tab: its length is that
   * tab's count badge. The compiler memoizes it (`ban-memoization`).
   */
  const appCatalog =
    meta && decofile
      ? buildAppCatalog(
          siteTechnology ? siteAppRegistry(siteTechnology) : [],
          meta,
          decofile,
        )
      : [];
  const installApp = useInstallApp({ orgSlug, virtualMcpId, branch });
  /**
   * Why this session cannot install, when it cannot. A Fast Preview session
   * never writes code, so offering the button there buys a toast and nothing
   * else — the way out is a coding session, so that is what it offers.
   */
  const installBlocked = !installFlagOn
    ? { reason: t("sandbox.appInstallPanel.flagOff") }
    : !canInstallApps
      ? { reason: t("sandbox.appInstallPanel.unavailable") }
      : // Until the project row lands, `runtime` is the shape of an answer
        // rather than one, and `handleInstallApp` refuses to act on it. Saying
        // so beats a button labelled Install whose every click does nothing.
        !session.resolved
        ? { reason: t("sandbox.appInstallPanel.sessionLoading") }
        : session.runtime === "cms"
          ? {
              reason: t("sandbox.appEditor.installNeedsCodingSession"),
              action: {
                label: t("chat.fastPreview.startCodingSession"),
                onClick: () => createTask({ runtime: "sandbox" }),
              },
            }
          : null;
  const handleInstallApp = (entry: AppCatalogEntry) => {
    if (!session.resolved) return;
    // One at a time: the mutation is a single instance, so a second install
    // overwrites the first one's `variables` and `error` — the panel would
    // then read the wrong app's state, and the first failure is lost.
    if (installApp.isPending) return;
    if (session.runtime === "cms") {
      toast.error(t("sandbox.appEditor.installNeedsCodingSession"), {
        action: {
          label: t("chat.fastPreview.startCodingSession"),
          onClick: () => createTask({ runtime: "sandbox" }),
        },
      });
      return;
    }
    installApp.mutate(
      { blockKey: entry.id },
      {
        // Most apps carry credentials they cannot work without.
        onSuccess: (block) =>
          selectItem({ collection: "apps", key: block.key }),
        onError: (err) => toast.error(err.message),
      },
    );
  };

  const saveBlock = useSaveBlock(fetchParams);
  // Persist nested saved-block references created from within the section form.
  const saveReferencedBlock = useReferencedBlockSaver(
    { orgSlug, virtualMcpId, branch },
    decofile ?? {},
  ).save;
  const loadBlock = useLoadDecofileBlock(fetchParams);
  const deleteBlock = useDeleteBlock(fetchParams);

  const postMove = usePostStatusMove({
    orgSlug,
    virtualMcpId,
    branch,
    decofile: decofile ?? {},
    onMoved: (fromKey: string, toKey: string) =>
      setSelection((current) =>
        current?.collection === "posts" && current.key === fromKey
          ? { collection: "posts", key: toKey }
          : current,
      ),
  });

  // Dialog state
  const [pageDialog, setPageDialog] = useState<PageDialogState>(null);
  const [pageDialogError, setPageDialogError] = useState<string | undefined>();
  const [redirectDialogOpen, setRedirectDialogOpen] = useState(false);
  const [redirectDialogError, setRedirectDialogError] = useState<
    string | undefined
  >();
  const [renameSectionKey, setRenameSectionKey] = useState<string | null>(null);
  const [deleteTarget, setDeleteTarget] = useState<DeleteTarget>(null);
  const requestRedirectDeletion = (key: string, label: string) => {
    if (!v8) {
      setDeleteTarget({ kind: "redirect", key, label });
      return;
    }
    const rule = redirectRuleOf(key, decofile ?? {});
    const body = rule ? decofile?.[rule.block] : undefined;
    if (rule && !isBlockBody(body)) {
      toast.error(t("sectionsEditor.hosted.blockLoadFailed"));
      return;
    }
    setDeleteTarget({
      kind: "redirect",
      key,
      label,
      // Rule positions belong to the body the confirmation opened from.
      rule: rule && isBlockBody(body) ? { ...rule, body } : null,
    });
  };
  const deleteNoun =
    deleteTarget?.kind === "blog"
      ? BLOG_SINGULAR[deleteTarget.blogKind]
      : (deleteTarget?.kind ?? "item");
  const deleteDescription =
    deleteTarget?.kind === "section"
      ? t(
          deleteConfirmKey("section", hostedDraft, {
            neverPublished: neverPublished(deleteTarget.key),
          }),
          { label: deleteTarget.label },
        )
      : deleteTarget
        ? t(
            deleteConfirmKey("block", hostedDraft, {
              neverPublished: neverPublished(deleteTarget.key),
            }),
            { label: deleteTarget.label },
          )
        : null;
  const deleteTitle = t("sandbox.contentBrowser.deleteDialog.title", {
    noun: deleteNoun,
  });
  // Hosted v8: the dialog keeps its words through its fade (never "Delete
  // item?"); elsewhere exactly as before.
  const deleteWords = useShownWhileClosing(
    deleteDescription === null
      ? null
      : { title: deleteTitle, description: deleteDescription },
    hostedDraft,
  );
  const [jsonPageKey, setJsonPageKey] = useState<string | null>(null);

  // Prefer any data we already have: the committed `.deco/*.gen.json` snapshot
  // keeps the CMS editable even while the dev server is down (see useDecofile),
  // so only spin while the data is genuinely absent AND the sandbox is still
  // warming up (repo cloning / installing / starting). Once it reaches a
  // terminal phase — or the dev server is up but the fetch failed — fall
  // through to the error below instead of spinning forever.
  const dataMissing = !decofile || !meta;
  if (
    decofileLoading ||
    metaLoading ||
    editorUndecided ||
    (dataMissing && sandboxWarming)
  ) {
    return (
      <div className="h-full w-full flex items-center justify-center">
        <Spinner className="size-5 text-muted-foreground" />
      </div>
    );
  }

  if (dataMissing) {
    const failure = contentReadFailure({
      decofile: toBlocksQueryState({
        status: decofileStatus,
        data: decofile,
        error: decofileError,
      }),
      meta: toBlocksQueryState({
        status: metaStatus,
        data: meta,
        error: metaError,
      }),
      decofileEmpty: isDecofileEmpty(decofile),
    });
    if (failure === "framework-missing") return <BlocksEmptyState />;
    return (
      <BlocksErrorState
        source={failure ?? "data"}
        onRetry={() => {
          if (!decofile) void refetchDecofile();
          if (!meta) void refetchMeta();
        }}
      />
    );
  }

  // No schema yet: every block, as plain fields, until it appears.
  if (isNoSchemaMeta(meta)) {
    return (
      <SchemalessEditor
        orgSlug={orgSlug}
        virtualMcpId={virtualMcpId}
        branch={branch}
        decofile={decofile}
      />
    );
  }

  const pages = extractPages(decofile, meta).sort((a, b) =>
    a.name.localeCompare(b.name),
  );
  const redirects = extractRedirects(decofile).sort((a, b) =>
    a.from.localeCompare(b.from),
  );
  const globalSections = extractGlobalSections(decofile, meta);
  // Only the Sections tab needs the raw catalog. Use the cheap lister (labels
  // only, no per-section schema resolution) — resolving every section's schema
  // here froze the tab on sites with many sections.
  const availableSections: AvailableSectionEntry[] =
    activeCollection === "sections" ? listAvailableSections(meta) : [];
  const siteApp = findSiteAppEntry(decofile, meta);
  const allBlogEntries = scanBlogEntries(decofile);
  const showBlog =
    !blogView && BLOG_KINDS.some((k) => allBlogEntries[k].length > 0);
  const blogEntries = isBlogKind(activeCollection)
    ? allBlogEntries[activeCollection]
    : [];

  // Listed (and their saved blocks edited) on every backend; only Run needs
  // site code.
  const loadersCount = countAvailableRunnables(meta, "loaders");
  const actionsCount = countAvailableRunnables(meta, "actions");
  // What a content-protocol site has no use for: app installs (no site code
  // runs), v7's site app block, and an empty Actions folder.
  // v7 keeps its Calendar; a v8 site's campaigns are the Calendar view.
  const hiddenCollections: CollectionId[] = runsSiteCode
    ? ["settings"]
    : [
        "calendar",
        "apps",
        ...(siteApp ? [] : (["site"] as const)),
        ...(actionsCount === 0 ? (["actions"] as const) : []),
        // The CMS settings block, when the site's framework has the type.
        ...(hasCmsSettingsType(meta) ? [] : (["settings"] as const)),
      ];

  // Loader/action-only sites are still editable — don't gate them out.
  if (
    !hasEditableDecoContent(decofile, meta) &&
    !showBlog &&
    loadersCount === 0 &&
    actionsCount === 0
  ) {
    return (
      <EmptyMessage
        icon={AlertCircle}
        title="No editable content"
        description="This project doesn't expose any Deco pages, sections, apps, loaders, or actions."
      />
    );
  }

  const counts: CollectionCounts = {
    pages: pages.length,
    sections: globalSections.length,
    apps: runsSiteCode ? appCatalog.length : 0,
    loaders: loadersCount,
    actions: actionsCount,
    redirects: redirects.length,
    posts: allBlogEntries.posts.length,
    authors: allBlogEntries.authors.length,
    categories: allBlogEntries.categories.length,
  };
  const takenPaths = new Set(pages.map((p) => normalizePagePath(p.path)));
  const takenPageNames = new Set(pages.map((p) => p.name));
  const takenSectionNames = new Set(globalSections.map((s) => s.name));

  // ------------------ Content types (hosted v8) ------------------
  const typeTree: ContentTypeTree | null = typesMode
    ? buildContentTypes({
        blocks: decofile,
        meta,
        changes: draftChanges.data?.changes,
        deleted: deletedCopies.data,
      })
    : null;
  // Pages first; a site without pages opens on whatever it has.
  const firstType = typeTree?.pages ?? typeTree?.all[0] ?? null;
  const defaultTypesView: ContentTypesView = firstType
    ? { kind: "type", id: firstType.id }
    : { kind: "seo" };
  const findType = (view: ContentTypesView | null) =>
    view?.kind === "type"
      ? (typeTree?.all.find((type) => type.id === view.id) ?? null)
      : null;
  // A type that's gone (its last entry deleted or discarded) falls back to
  // the first view, never to the draft's changes under no selected row.
  // The Settings part shows when the site's framework has the CMS settings
  // type, saved or not.
  const showSettings = hasCmsSettingsType(meta);
  const shownTypesView: ContentTypesView =
    typesView &&
    (typesView.kind === "type"
      ? findType(typesView)
      : typesView.kind !== "settings" || showSettings)
      ? typesView
      : defaultTypesView;
  const viewType = findType(shownTypesView);
  // Whatever opened an editor here (a row, a create, the storefront's "."
  // link) shows it under the collection it belongs to.
  if (typesMode && selection) {
    const wanted: CollectionId =
      selection.collection === "available-section"
        ? "sections"
        : selection.collection === "available-app"
          ? "apps"
          : selection.collection;
    if (storedCollection !== wanted) setActiveCollection(wanted);
  }
  const typesEditorOpen =
    typesMode &&
    (selection !== null ||
      (openEntry !== null &&
        (activeCollection === "loaders" || activeCollection === "settings")));

  // Where the open editor's "Back" goes: the view its row was in (none for a
  // type with one entry, opened from the sidebar: it has no list to go back
  // to), or for an editor opened another way, the view showing.
  const backFrom = openEntry ? openEntry.from : shownTypesView;
  const backView: ContentTypesView | null =
    backFrom && backFrom.kind === "type" && !findType(backFrom)
      ? defaultTypesView
      : backFrom;

  /** "Device · Mobile only" when the type has several entries. */
  const openEntryTitle = (key: string): string | undefined => {
    if (openEntry?.key !== key) return undefined;
    const type = typeTree?.all.find((x) => x.id === openEntry.typeId);
    const entry = type?.entries.find((e) => e.key === key);
    if (!type || !entry || type.entries.length < 2) return undefined;
    return `${typeLabel(type)} · ${entryName(entry)}`;
  };

  const closeTypeEntry = () => {
    setOpenEntry(null);
    setSelection(null);
    setOpenPageSeoKey(null);
  };

  /** A row's editor: the one the old collections open for it. */
  const openTypeEntry = (
    type: ContentType,
    entry: ContentEntry,
    from: ContentTypesView | null,
  ) => {
    setOpenPageSeoKey(null);
    setOpenEntry({ typeId: type.id, key: entry.key, from });
    if (type.group === "pages") {
      setSelection({
        collection: "pages",
        key: entry.key,
        path: typeof entry.block.path === "string" ? entry.block.path : "/",
      });
    } else if (type.group === "redirects") {
      setSelection({ collection: "redirects", key: entry.key });
    } else if (type.group === "sections") {
      setSelection({ collection: "sections", key: entry.key });
    } else if (type.group === "loaders") {
      setSelection(null);
      setActiveCollection("loaders");
    } else if (type.id === "cms-settings") {
      // The CMS settings (a change in the draft's list): their own page.
      setOpenEntry(null);
      setSelection(null);
      setTypesView({ kind: "settings" });
    } else {
      // Any other saved block: its schema's form.
      setSelection({ collection: "apps", key: entry.key });
    }
  };

  // The content link to a saved block (see `linkedItem`): opens the entry as
  // its sidebar row does; a key no type holds leaves the content list.
  if (linkedItem && !seededItemLink && typeTree && selection === null) {
    setSeededItemLink(true);
    const linked = findLinkedEntry(typeTree, linkedItem);
    if (linked) {
      openTypeEntry(linked.type, linked.entry, null);
      if (fieldLink) setFieldLink({ ...fieldLink, key: linked.entry.key });
    } else if (fieldLink) {
      setFieldLink(null);
    }
  }
  // Links to an entry opened in its schema's form: only where the link
  // resolves back to it (see `findLinkedEntry`).
  const blockLink =
    contentLink && typeTree
      ? (key: string) =>
          findLinkedEntry(typeTree, key)
            ? (contentField?: string) =>
                contentLink({ contentItem: key, contentField })
            : null
      : () => null;

  /** An entry back as published: the draft's change to it is discarded. */
  const discardTypeEntry = async (entry: ContentEntry, success: string) => {
    const change = draftChanges.data?.changes[entry.key];
    if (!typesBackend || !change) return;
    await discardChanges(
      typesBackend,
      [{ name: entry.key, version: change.version }],
      success,
    );
  };

  const restoreTypeEntry = async (entry: ContentEntry) => {
    setRestoring(entry.key);
    try {
      await discardTypeEntry(
        entry,
        t("siteEditor.contentTypes.restored", { name: entryName(entry) }),
      );
    } finally {
      setRestoring(null);
    }
  };

  const confirmDiscard = async () => {
    if (!discardTarget) return;
    setIsDiscarding(true);
    try {
      await discardTypeEntry(
        discardTarget,
        t("siteEditor.contentTypes.discarded", {
          name: entryName(discardTarget),
        }),
      );
    } finally {
      setIsDiscarding(false);
      setDiscardOpen(false);
    }
  };

  const createForType = (
    type: ContentType | null,
  ): { label: string; onCreate: () => void } | null => {
    if (!type) return null;
    if (type.group === "pages") {
      return {
        label: t("siteEditor.contentTypes.new.page"),
        onCreate: openCreatePage,
      };
    }
    if (type.group === "redirects") {
      return {
        label: t("siteEditor.contentTypes.new.redirect"),
        onCreate: openCreateRedirect,
      };
    }
    if (type.group === "sections") {
      const title = typeLabel(type);
      return {
        label: t("siteEditor.contentTypes.new.other", {
          type: title.toLowerCase(),
        }),
        // Today's flow: fill the section's form, then save it with a name.
        onCreate: () =>
          setSelection({
            collection: "available-section",
            resolveType: type.id,
            title,
          }),
      };
    }
    return null;
  };

  const typeRowMenu = (type: ContentType, entry: ContentEntry) => {
    // A new entry has no published copy: deleting it already drops it.
    const onDiscard =
      typesBackend && entry.status === "changed"
        ? () => {
            setDiscardTarget(entry);
            setDiscardOpen(true);
          }
        : undefined;
    if (type.group === "pages") {
      const page: PageEntry = {
        key: entry.key,
        name: entryName(entry),
        path: typeof entry.block.path === "string" ? entry.block.path : "",
      };
      return (
        <ItemActions
          onDuplicate={() => openDuplicatePage(page)}
          onRename={() => openRenamePage(page)}
          onDiscard={onDiscard}
          onDelete={() =>
            setDeleteTarget({ kind: "page", key: page.key, label: page.name })
          }
        />
      );
    }
    if (type.group === "redirects") {
      return (
        <ItemActions
          onDiscard={onDiscard}
          onDelete={() =>
            requestRedirectDeletion(
              entry.key,
              redirectRowOf(entry).from || entry.key,
            )
          }
        />
      );
    }
    if (type.group === "sections") {
      return (
        <ItemActions
          onDiscard={onDiscard}
          onDelete={() =>
            setDeleteTarget({
              kind: "section",
              key: entry.key,
              label: entryName(entry),
            })
          }
        />
      );
    }
    return onDiscard ? <ItemActions onDiscard={onDiscard} /> : null;
  };

  // ------------------ Variant ------------------
  const handleAddPageVariant = async (page: PageEntry) => {
    const prepare = (fullPageData: Record<string, unknown> | undefined) => {
      if (!fullPageData) return null;
      const loaded = v8 ? { ...decofile, [page.key]: fullPageData } : decofile;
      const variantCount = getPageVariantCount(loaded, page.key);
      const seedSections = getPageVariantSectionsAt(
        loaded,
        page.key,
        Math.max(0, variantCount - 1),
      );
      const added = appendPageVariantSections(
        fullPageData.sections,
        seedSections,
        meta,
        !runsSiteCode,
      );
      return added ? { fullPageData, added } : null;
    };
    const legacy = v8
      ? null
      : prepare(decofile[page.key] as Record<string, unknown> | undefined);
    try {
      const prepared = v8
        ? prepare(await loadBlock(decofile, page.key))
        : legacy;
      if (!prepared) return;
      const { fullPageData, added } = prepared;
      const saved = await saveBlock.mutateAsync({
        blockKey: page.key,
        data: { ...fullPageData, sections: added.sections },
        ...(v8 ? { base: { value: fullPageData, fromCache: true } } : {}),
      });
      // Kept as the draft holds it (hosted v8): its own toast said so.
      if (!keptTheirVersion(saved)) {
        toast.success(`Variant added to "${page.name}"`);
      }
      setSelection({ collection: "pages", key: page.key, path: page.path });
    } catch (err) {
      toast.error(err instanceof Error ? err.message : "Could not add variant");
    }
  };

  // ------------------ Page CRUD ------------------
  const openCreatePage = () => {
    setPageDialogError(undefined);
    setPageDialog({
      mode: "create",
      sourceKey: null,
      initialName: "My new page",
      initialPath: "/example",
    });
  };

  const openDuplicatePage = (page: PageEntry) => {
    setPageDialogError(undefined);
    setPageDialog({
      mode: "duplicate",
      sourceKey: page.key,
      initialName: nextUniqueName(takenPageNames, page.name),
      initialPath: nextUniquePagePath(takenPaths, page.path),
    });
  };

  const openRenamePage = (page: PageEntry) => {
    setPageDialogError(undefined);
    setPageDialog({
      mode: "rename",
      sourceKey: page.key,
      initialName: page.name,
      initialPath: page.path,
    });
  };

  const submitPageDialog = async (values: {
    name: string;
    path: string;
    templateKey: string | null;
  }) => {
    if (!pageDialog) return;
    const { mode, sourceKey } = pageDialog;
    try {
      if (mode === "create") {
        // A template clones an existing page's content; only name/path change.
        let data: Record<string, unknown>;
        if (values.templateKey) {
          const template = await loadBlock(decofile, values.templateKey);
          if (!template) throw new Error("Selected template no longer exists.");
          data = { ...template, name: values.name, path: values.path };
        } else {
          // v7 keeps its page and SEO section; v8 types it from its schema.
          data = buildEmptyPage(
            values.name,
            values.path,
            runsSiteCode ? undefined : meta,
          );
        }
        const key = generateUniquePageBlockKey(decofile, values.name);
        const created = await saveBlock.mutateAsync({
          blockKey: key,
          data,
          ...(v8 ? { create: true } : {}),
        });
        // Kept as the draft holds it (hosted v8): its own toast said so.
        if (!keptTheirVersion(created)) {
          toast.success(`Created "${values.name}"`);
        }
        setSelection({ collection: "pages", key, path: values.path });
      } else if (mode === "duplicate" && sourceKey) {
        const source = await loadBlock(decofile, sourceKey);
        if (!source) throw new Error("Source page not found");
        const { key, data } = buildDuplicatePage({
          source,
          pages,
          newName: values.name,
          newPath: values.path,
        });
        const duplicated = await saveBlock.mutateAsync({
          blockKey: key,
          data,
          ...(v8 ? { create: true } : {}),
        });
        if (!keptTheirVersion(duplicated)) {
          toast.success(`Duplicated as "${values.name}"`);
        }
        setSelection({ collection: "pages", key, path: values.path });
      } else if (mode === "rename" && sourceKey) {
        const source = await loadBlock(decofile, sourceKey);
        if (!source) throw new Error("Page not found");
        const data: Record<string, unknown> = {
          ...source,
          name: values.name,
          path: values.path,
        };
        const updated = await saveBlock.mutateAsync({
          blockKey: sourceKey,
          data,
          ...(v8 ? { base: { value: source, fromCache: true } } : {}),
        });
        if (!keptTheirVersion(updated)) toast.success("Page updated");
        if (selection?.collection === "pages" && selection.key === sourceKey) {
          setSelection({
            collection: "pages",
            key: sourceKey,
            path: values.path,
          });
        }
      }
      setPageDialog(null);
    } catch (err) {
      setPageDialogError(err instanceof Error ? err.message : "Save failed");
    }
  };

  const validatePageValues = ({
    path,
  }: {
    name: string;
    path: string;
  }): string | null => {
    if (!pageDialog) return null;
    const targetNorm = normalizePagePath(path);
    const sourceNorm =
      pageDialog.mode === "rename"
        ? normalizePagePath(pageDialog.initialPath)
        : null;
    if (sourceNorm !== targetNorm && takenPaths.has(targetNorm)) {
      return `A page with path "${path}" already exists.`;
    }
    return null;
  };

  // ------------------ Section CRUD ------------------
  // Persist an edited available (raw manifest) section as a new global block.
  // `blockId` becomes both the decofile key and the `name`; the form data is
  // merged in. Throws on failure so the editor keeps its name dialog open.
  const handleCreateAvailableSection = async (
    resolveType: string,
    blockId: string,
    formValue: Record<string, unknown>,
  ) => {
    const created = await saveBlock.mutateAsync({
      blockKey: blockId,
      data: { ...formValue, name: blockId, __resolveType: resolveType },
      create: true,
    });
    // Kept the version someone else created first: the hook's toast says so.
    if (!keptTheirVersion(created)) {
      toast.success(
        t("sandbox.contentBrowser.createdSection", { name: blockId }),
      );
    }
    setSelection({ collection: "sections", key: blockId });
  };

  const handleDuplicateSection = async (section: GlobalSectionEntry) => {
    const prepare = (source: Record<string, unknown> | undefined) => {
      if (!source) {
        toast.error(t("sandbox.contentBrowser.sectionNotFound"));
        return null;
      }
      const newKey = nextUniqueBlockKey(decofile, section.key);
      const newName = nextUniqueName(takenSectionNames, section.name);
      const data: Record<string, unknown> = { ...source, name: newName };
      return { newKey, data };
    };
    const legacy = v8
      ? null
      : prepare(decofile[section.key] as Record<string, unknown> | undefined);
    try {
      const prepared = v8
        ? prepare(await loadBlock(decofile, section.key))
        : legacy;
      if (!prepared) return;
      const { newKey, data } = prepared;
      const copied = await saveBlock.mutateAsync({
        blockKey: newKey,
        data,
        create: true,
      });
      if (!keptTheirVersion(copied)) {
        toast.success(
          t("sandbox.contentBrowser.duplicatedSection", { name: section.name }),
        );
      }
      setSelection({ collection: "sections", key: newKey });
    } catch (err) {
      toast.error(
        err instanceof Error
          ? err.message
          : t("sandbox.contentBrowser.duplicateFailed"),
      );
    }
  };

  const handleRenameSection = async (newName: string) => {
    if (!renameSectionKey) return;
    const legacySource = v8
      ? undefined
      : (decofile[renameSectionKey] as Record<string, unknown> | undefined);
    if (!v8 && !legacySource) {
      toast.error(t("sandbox.contentBrowser.sectionNotFound"));
      return;
    }
    try {
      const source = v8
        ? await loadBlock(decofile, renameSectionKey)
        : legacySource;
      if (!source) {
        toast.error(t("sandbox.contentBrowser.sectionNotFound"));
        return;
      }
      const renamed = await saveBlock.mutateAsync({
        blockKey: renameSectionKey,
        data: { ...source, name: newName },
        ...(v8 ? { base: { value: source, fromCache: true } } : {}),
      });
      // Left as the draft holds it (hosted v8): its own toast said so.
      if (!keptTheirVersion(renamed)) {
        toast.success(t("sandbox.contentBrowser.sectionRenamed"));
      }
      setRenameSectionKey(null);
    } catch (err) {
      toast.error(
        err instanceof Error
          ? err.message
          : t("sandbox.contentBrowser.renameFailed"),
      );
    }
  };

  // ------------------ Redirect CRUD ------------------
  // Redirects are standalone `website/loaders/redirect.ts` blocks; the site's
  // routes auto-discover them, so create/delete is a plain block write.
  // Open the create dialog; the block is written only on submit.
  const openCreateRedirect = () => {
    setRedirectDialogError(undefined);
    setRedirectDialogOpen(true);
  };

  const submitRedirectDialog = async (values: RedirectPayload) => {
    const prepare = (
      holder: string | null,
      body: Record<string, unknown> | undefined,
    ) => {
      const rules =
        holder === null
          ? null
          : extractRedirectRules({ ...decofile, [holder]: body }, holder)
              .length;
      const key =
        holder === null
          ? generateRedirectBlockKey(decofile, values.from)
          : holder;
      const data =
        holder === null
          ? buildRedirectBlock(values)
          : appendRedirectRule(body, values);
      return { key, data, rules, body };
    };
    const legacy = v8 ? null : prepare(null, undefined);
    try {
      // Hosted v8 routes only the redirects block: a new rule is appended to
      // it (created when absent).
      let prepared = legacy;
      if (v8) {
        const holder = hostedDraft ? redirectsBlockName(decofile) : null;
        const body =
          holder === null ? undefined : await loadBlock(decofile, holder);
        if (holder !== null && decofile[holder] !== undefined && !body) {
          throw new Error(t("sectionsEditor.hosted.blockLoadFailed"));
        }
        prepared = prepare(holder, body);
      }
      if (!prepared) return;
      const { key, data, rules, body } = prepared;
      const created = await saveBlock.mutateAsync({
        blockKey: key,
        data,
        ...(v8 ? { base: { value: body, fromCache: true } } : {}),
        ...(v8 ? { create: body === undefined } : {}),
      });
      if (!keptTheirVersion(created)) toast.success("Created redirect");
      setRedirectDialogOpen(false);
      setSelection({
        collection: "redirects",
        key: rules === null ? key : `${key}#${rules}`,
      });
    } catch (err) {
      setRedirectDialogError(
        err instanceof Error ? err.message : "Could not create redirect",
      );
    }
  };

  // ------------------ Blog CRUD ------------------
  const handleCreateBlog = async (kind: BlogKind) => {
    const key = generateBlogKey(decofile, kind);
    const data = buildBlogBlock(
      key,
      kind,
      emptyBlogPayload(kind, { legacyContent }),
    );
    try {
      const created = await saveBlock.mutateAsync({
        blockKey: key,
        data,
        ...(v8 ? { create: true } : {}),
      });
      if (!keptTheirVersion(created)) {
        toast.success(`Created ${BLOG_SINGULAR[kind]}`);
      }
      setSelection({ collection: kind, key });
    } catch (err) {
      toast.error(err instanceof Error ? err.message : "Could not create");
    }
  };

  /** Calendar "+" on a day: a post scheduled for that day, opened to edit. */
  const handleCreateScheduledPost = async (day: Date) => {
    const key = generateBlogKey(decofile, "posts");
    const data = buildBlogBlock(
      key,
      "posts",
      scheduledPostPayload(day, { legacyContent }),
    );
    try {
      const created = await saveBlock.mutateAsync({
        blockKey: key,
        data,
        ...(v8 ? { create: true } : {}),
      });
      if (!keptTheirVersion(created)) {
        toast.success(t("sandbox.postCalendar.createdScheduledPost"));
      }
      setActiveCollection("posts");
      setPrevCollection("posts");
      setSelection({ collection: "posts", key });
      setOpenPageSeoKey(null);
    } catch (err) {
      toast.error(
        err instanceof Error
          ? err.message
          : t("sandbox.postCalendar.couldNotCreate"),
      );
    }
  };

  /** Calendar drag: move an already-scheduled post to another day. */
  const handleReschedulePost = async (key: string, day: Date) => {
    const prepare = (source: Record<string, unknown> | undefined) => {
      const payload = source
        ? rescheduleToDay(getBlogPayload(source, "posts"), day)
        : null;
      if (!payload) {
        toast.error(t("sandbox.postCalendar.onlyScheduledCanMove"));
        return null;
      }
      return { source, payload };
    };
    const legacy = v8
      ? null
      : prepare(decofile[key] as Record<string, unknown> | undefined);
    try {
      const prepared = v8 ? prepare(await loadBlock(decofile, key)) : legacy;
      if (!prepared) return;
      const { source, payload } = prepared;
      await saveBlock.mutateAsync({
        blockKey: key,
        data: buildBlogBlock(key, "posts", payload),
        ...(v8 ? { base: { value: source, fromCache: true } } : {}),
      });
    } catch (err) {
      toast.error(
        err instanceof Error
          ? err.message
          : t("sandbox.postCalendar.couldNotReschedule"),
      );
    }
  };

  const handleDuplicateBlog = async (entry: BlogEntry) => {
    const prepare = (source: Record<string, unknown> | undefined) => {
      if (!source) {
        toast.error("Record not found.");
        return null;
      }
      const key = generateBlogKey(decofile, entry.kind);
      const labelKey = entry.kind === "posts" ? "title" : "name";
      const payload: Record<string, unknown> = {
        ...structuredClone(getBlogPayload(source, entry.kind)),
        [labelKey]: `${entry.label} (copy)`,
      };
      // A clone keeping the slug would answer for the original. Categories
      // only: a duplicated post still carries the source slug.
      if (entry.kind === "categories") {
        const taken = allBlogEntries.categories
          .map((c) => c.slug ?? "")
          .filter(Boolean);
        payload.slug = uniqueCategorySlug(String(payload.slug ?? ""), taken);
      }
      return { key, payload };
    };
    const legacy = v8
      ? null
      : prepare(decofile[entry.key] as Record<string, unknown> | undefined);
    try {
      const prepared = v8
        ? prepare(await loadBlock(decofile, entry.key))
        : legacy;
      if (!prepared) return;
      const { key, payload } = prepared;
      const duplicated = await saveBlock.mutateAsync({
        blockKey: key,
        data: buildBlogBlock(key, entry.kind, payload),
        ...(v8 ? { create: true } : {}),
      });
      if (!keptTheirVersion(duplicated)) {
        toast.success(`Duplicated "${entry.label}"`);
      }
      setSelection({ collection: entry.kind, key });
    } catch (err) {
      toast.error(err instanceof Error ? err.message : "Duplicate failed");
    }
  };

  /** Jump to the posts workspace from a category's "Manage posts" action. */
  const handleManagePosts = () => {
    setActiveCollection("posts");
    setPrevCollection("posts");
    setSelection(null);
    setOpenPageSeoKey(null);
    setSearchQuery("");
  };

  // ------------------ Delete ------------------
  const confirmDelete = async () => {
    if (!deleteTarget) return;
    let deleted: unknown;
    try {
      const { kind, key, label } = deleteTarget;
      if (kind === "blog") {
        const source = v8
          ? await loadBlock(decofile, key)
          : deleteTarget.blogKind === "categories"
            ? (decofile[key] as Record<string, unknown> | undefined)
            : undefined;
        if (v8 && !source)
          throw new Error(t("sectionsEditor.hosted.blockLoadFailed"));
        // Deleting a category cascades to posts: they carry a denormalized
        // copy of the category slug, so drop it everywhere first — otherwise
        // posts keep a reference to a category that no longer exists. Posts
        // first, then the category, so a failed cascade leaves it recoverable.
        if (deleteTarget.blogKind === "categories") {
          const slugValue = getBlogPayload(source, "categories").slug;
          const slug = typeof slugValue === "string" ? slugValue : "";
          if (slug) {
            // Both forms: a draft denormalizes the category too, and
            // writing it back as a live block would publish it.
            const loaded = v8 ? { ...decofile } : decofile;
            if (v8) {
              const bodies = await Promise.all(
                typeListNames.map(
                  async (name) =>
                    [name, await loadBlock(decofile, name)] as const,
                ),
              );
              for (const [name, body] of bodies) {
                if (body) loaded[name] = body;
                else delete loaded[name];
              }
            }
            for (const { key: postKey, payload } of listAllPostPayloads(
              loaded,
            )) {
              const next = removeCategoryFromPost(payload, slug);
              if (next === payload) continue;
              await saveBlock.mutateAsync({
                blockKey: postKey,
                data: buildPostBlock(postKey, stampPostModified(next)),
                ...(v8
                  ? { base: { value: loaded[postKey], fromCache: true } }
                  : {}),
              });
            }
          }
        }
        deleted = await deleteBlock.mutateAsync({
          blockKey: key,
          ...(v8 ? { base: { value: source } } : {}),
        });
      } else if (!v8 && redirectRuleOf(key, decofile)) {
        const rule = redirectRuleOf(key, decofile)!;
        deleted = await saveBlock.mutateAsync({
          blockKey: rule.block,
          data: removeRedirectRule(decofile[rule.block], rule.index),
        });
      } else {
        const rule =
          v8 && deleteTarget.kind === "redirect" ? deleteTarget.rule : null;
        if (rule) {
          const body = rule.body;
          deleted = await saveBlock.mutateAsync({
            blockKey: rule.block,
            data: removeRedirectRule(body, rule.index),
            ...(v8 ? { base: { value: body, fromCache: true } } : {}),
          });
        } else {
          deleted = await deleteBlock.mutateAsync({ blockKey: key });
        }
      }
      setDeleteTarget(null);
      // The user kept their version (the hook said so in its own toast).
      if (keptTheirVersion(deleted)) return;
      toast.success(`Deleted "${label}"`);
      if (selection && "key" in selection && selection.key === key) {
        setSelection(null);
      }
      setDeleteTarget(null);
    } catch (err) {
      toast.error(err instanceof Error ? err.message : "Delete failed");
    }
  };

  // The open rule of a redirects block, when a redirect entry is one.
  const openRedirect =
    selectedKey === null ? null : redirectRuleOf(selectedKey, decofile);
  // The editor side, as every collection shows it (hosted v8: once the open
  // block is loaded; a load that failed says so and is tried again).
  const editorPane = editorLoad.failed ? (
    <div className="h-full w-full flex flex-col items-center justify-center gap-3 p-6 text-center">
      <EmptyMessage
        title={t("sectionsEditor.hosted.blockLoadFailed")}
        description={t("sectionsEditor.hosted.blockLoadFailedHint")}
      />
      <Button variant="outline" size="sm" onClick={editorLoad.retry}>
        {t("sectionsEditor.namedRules.tryAgain")}
      </Button>
    </div>
  ) : !editorLoad.ready ? (
    <div className="h-full w-full flex items-center justify-center">
      <Spinner className="size-5 text-muted-foreground" />
    </div>
  ) : (
    <>
      {activeCollection === "loaders" || activeCollection === "actions" ? (
        <RunnableBlocksBrowser
          key={typesMode ? `types:${openEntry?.key ?? ""}` : undefined}
          initialSavedKey={typesMode ? openEntry?.key : undefined}
          onBack={typesMode ? closeTypeEntry : undefined}
          orgSlug={orgSlug}
          virtualMcpId={virtualMcpId}
          branch={branch}
          previewUrl={previewUrl}
          meta={meta}
          decofile={decofile}
          kind={activeCollection}
        />
      ) : (
        <Suspense
          fallback={
            <div className="h-full flex items-center justify-center">
              <Spinner className="size-5 text-muted-foreground" />
            </div>
          }
        >
          {activeCollection === "calendar" ? (
            <VariantCalendar decofile={decofile} />
          ) : activeCollection === "post-schedule" ? (
            <PostCalendar
              decofile={decofile}
              isCreating={saveBlock.isPending}
              onCreate={(day) => void handleCreateScheduledPost(day)}
              onReschedule={(key, day) => void handleReschedulePost(key, day)}
              onSelect={(key) => {
                setActiveCollection("posts");
                setPrevCollection("posts");
                setSelection({ collection: "posts", key });
                setOpenPageSeoKey(null);
              }}
            />
          ) : activeCollection === "site" ? (
            siteApp ? (
              <AppEditor
                key={`site:${siteApp.key}`}
                schemaWaiting={schemaWaitOpen}
                orgSlug={orgSlug}
                virtualMcpId={virtualMcpId}
                branch={branch}
                blockKey={siteApp.key}
                block={decofile[siteApp.key] as Record<string, unknown>}
                decofile={decofile}
                meta={meta}
                title="Site"
                excludeFields={["seo"]}
                previewBaseUrl={previewUrl}
              />
            ) : (
              <EmptyMessage
                title="Site settings not found"
                description="This project doesn't have a site app block (site/apps/site.ts)."
              />
            )
          ) : activeCollection === "settings" ? (
            <CmsSettingsEditor
              orgSlug={orgSlug}
              virtualMcpId={virtualMcpId}
              branch={branch}
              decofile={decofile}
              meta={meta}
              // Hosted v8: looking at Settings never puts a change in the
              // draft; the defaults are saved with the first real change.
              persistDefaults={typesMode ? false : undefined}
            />
          ) : activeCollection === "context" ? (
            <BlogContext
              orgSlug={orgSlug}
              virtualMcpId={virtualMcpId}
              branch={branch}
              decofile={decofile}
              meta={meta}
            />
          ) : activeCollection === "seo" ? (
            <SeoEditor
              orgSlug={orgSlug}
              virtualMcpId={virtualMcpId}
              branch={branch}
              decofile={decofile}
              meta={meta}
              target={{ kind: "site" }}
              previewBaseUrl={sitePreviewUrl}
            />
          ) : activeCollection === "sections" ? (
            <SectionsRightPane
              selection={
                selection?.collection === "sections" ||
                selection?.collection === "available-section"
                  ? selection
                  : null
              }
              orgSlug={orgSlug}
              virtualMcpId={virtualMcpId}
              branch={branch}
              previewUrl={previewUrl}
              meta={meta}
              decofile={decofile}
              isCreating={saveBlock.isPending}
              onCreateAvailable={handleCreateAvailableSection}
              onSaveReferencedBlock={saveReferencedBlock}
              deepLinkField={
                selection?.collection === "sections"
                  ? fieldLinkFor(selection.key)?.field
                  : undefined
              }
              contentLink={contentLink}
            />
          ) : activeCollection === "posts" ? (
            <PostsWorkspace
              orgSlug={orgSlug}
              virtualMcpId={virtualMcpId}
              branch={branch}
              decofile={decofile}
              view={postsView}
              selectedKey={
                selection?.collection === "posts" ? selection.key : null
              }
              onViewChange={(next) => {
                setPostsView(next);
                setSelection(null);
              }}
              onClose={() => setSelection(null)}
              onOpen={(key) => {
                setSelection({ collection: "posts", key });
                setOpenPageSeoKey(null);
              }}
              move={postMove}
              meta={meta}
              renderDetail={(key, controls) => (
                <PostEditor
                  key={`post:${postIdOfKey(key)}`}
                  orgSlug={orgSlug}
                  virtualMcpId={virtualMcpId}
                  branch={branch}
                  blockKey={key}
                  block={decofile[key] as Record<string, unknown>}
                  decofile={decofile}
                  meta={meta}
                  previewBaseUrl={sitePreviewUrl}
                  move={postMove}
                  onClose={controls?.onClose}
                  expanded={controls?.expanded}
                  onToggleExpand={controls?.onToggleExpand}
                />
              )}
            />
          ) : selection?.collection === "available-app" ? (
            (() => {
              const entry = appCatalog.find(
                (candidate) => candidate.id === selection.id,
              );
              return entry ? (
                <AppInstallPanel
                  key={`available-app:${entry.id}`}
                  entry={entry}
                  technology={siteTechnology}
                  blocked={
                    installApp.isPending &&
                    installApp.variables?.blockKey !== entry.id
                      ? { reason: t("sandbox.appInstallPanel.oneAtATime") }
                      : installBlocked
                  }
                  isInstalling={
                    installApp.isPending &&
                    installApp.variables?.blockKey === entry.id
                  }
                  installError={
                    installApp.isError &&
                    installApp.variables?.blockKey === entry.id
                      ? installApp.error.message
                      : null
                  }
                  onInstall={() => handleInstallApp(entry)}
                />
              ) : (
                <EmptyMessage title="App not found in this catalogue." />
              );
            })()
          ) : selection && selection.collection !== "available-section" ? (
            selection.collection === "apps" ? (
              <AppEditor
                key={`app:${selection.key}`}
                schemaWaiting={schemaWaitOpen}
                orgSlug={orgSlug}
                virtualMcpId={virtualMcpId}
                branch={branch}
                blockKey={selection.key}
                block={decofile[selection.key] as Record<string, unknown>}
                decofile={decofile}
                meta={meta}
                previewBaseUrl={previewUrl}
                // Hosted v8: opening an entry never changes the draft, and
                // a type with several entries says which one is open.
                {...(typesMode
                  ? {
                      persistDefaults: false,
                      title: openEntryTitle(selection.key),
                      deepLinkField: fieldLinkFor(selection.key)?.field,
                      blockLink: blockLink(selection.key),
                    }
                  : {})}
              />
            ) : selection.collection === "categories" ? (
              <CategoryEditor
                key={`category:${selection.key}`}
                orgSlug={orgSlug}
                virtualMcpId={virtualMcpId}
                branch={branch}
                blockKey={selection.key}
                block={decofile[selection.key] as Record<string, unknown>}
                decofile={decofile}
                meta={meta}
                onManagePosts={() => handleManagePosts()}
                onOpenPost={(key) => {
                  setActiveCollection("posts");
                  setPrevCollection("posts");
                  setSelection({ collection: "posts", key });
                  setOpenPageSeoKey(null);
                }}
                previewBaseUrl={sitePreviewUrl}
              />
            ) : selection.collection === "authors" ? (
              <RecordEditor
                key={`authors:${selection.key}`}
                orgSlug={orgSlug}
                virtualMcpId={virtualMcpId}
                branch={branch}
                kind="authors"
                blockKey={selection.key}
                block={decofile[selection.key] as Record<string, unknown>}
                meta={meta}
                decofile={decofile}
              />
            ) : selection.collection === "redirects" ? (
              <RedirectEditor
                key={`redirect:${selection.key}`}
                orgSlug={orgSlug}
                virtualMcpId={virtualMcpId}
                branch={branch}
                blockKey={openRedirect?.block ?? selection.key}
                rule={openRedirect?.index ?? null}
                block={
                  decofile[openRedirect?.block ?? selection.key] as
                    | Record<string, unknown>
                    | undefined
                }
              />
            ) : (
              <NamedRuleViewsProvider value={namedRuleViews}>
                <SectionsEditor
                  key={
                    selection.collection === "pages"
                      ? `page:${selection.key}`
                      : `section:${selection.key}`
                  }
                  orgSlug={orgSlug}
                  virtualMcpId={virtualMcpId}
                  branch={branch}
                  previewReady
                  previewUrl={previewUrl ?? undefined}
                  currentPath={
                    selection.collection === "pages" ? selection.path : "/"
                  }
                  activePageBlockKey={
                    selection.collection === "pages" ? selection.key : null
                  }
                  activeGlobalBlockKey={
                    selection.collection === "sections" ? selection.key : null
                  }
                  deepLink={fieldLinkFor(selection.key)}
                  contentLink={contentLink}
                  initialEditSeo={
                    selection.collection === "pages" &&
                    openPageSeoKey === selection.key
                  }
                  onExitSeo={() => setOpenPageSeoKey(null)}
                  onSelectRoot={() => {
                    setSelection(null);
                    setOpenPageSeoKey(null);
                  }}
                />
              </NamedRuleViewsProvider>
            )
          ) : (
            <EmptyMessage
              title={`Select ${
                isBlogKind(activeCollection)
                  ? `a ${BLOG_SINGULAR[activeCollection]}`
                  : activeCollection === "pages"
                    ? "a page"
                    : activeCollection === "apps"
                      ? "an app"
                      : activeCollection === "redirects"
                        ? "a redirect"
                        : "a section"
              } to edit`}
              description={
                activeCollection === "apps"
                  ? "Browse all apps: select an installed one to edit its settings, or any other to install it."
                  : 'Pick an item from the list, or click "+" to create one.'
              }
            />
          )}
        </Suspense>
      )}
    </>
  );

  // ------------------ Render ------------------
  // `saveBlock` too: a category delete rewrites its posts before unlinking it.
  const isDeleting = deleteBlock.isPending || saveBlock.isPending;
  return (
    <BlocksSiteEditorProvider value={!runsSiteCode}>
      <div className="flex h-full w-full">
        {typeTree ? (
          <ContentTypesSidebar
            tree={typeTree}
            view={shownTypesView}
            openTypeId={typesEditorOpen ? (openEntry?.typeId ?? null) : null}
            onSelect={(view) => {
              setTypesView(view);
              closeTypeEntry();
              if (view.kind === "seo") setActiveCollection("seo");
            }}
            onOpenEntry={(type, entry) => openTypeEntry(type, entry, null)}
            settings={
              showSettings
                ? { changed: (typeTree.settings?.changed ?? 0) > 0 }
                : null
            }
          />
        ) : (
          <CollectionsSidebar
            active={activeCollection}
            counts={counts}
            hidden={hiddenCollections}
            showBlog={showBlog}
            showContext={blogAi && !blogView}
            onSelect={(id) => {
              setActiveCollection(id);
              setSelection(null);
              setOpenPageSeoKey(null);
            }}
          />
        )}
        {!typeTree &&
          activeCollection !== "seo" &&
          activeCollection !== "site" &&
          activeCollection !== "settings" &&
          activeCollection !== "context" &&
          activeCollection !== "calendar" &&
          activeCollection !== "post-schedule" &&
          activeCollection !== "posts" &&
          activeCollection !== "loaders" &&
          activeCollection !== "actions" && (
            <ItemList
              activeCollection={activeCollection}
              pages={pages}
              redirects={redirects}
              sections={globalSections}
              availableSections={availableSections}
              appCatalog={appCatalog}
              canInstallApps={canInstallApps}
              installingAppId={
                installApp.isPending
                  ? (installApp.variables?.blockKey ?? null)
                  : null
              }
              blogEntries={blogEntries}
              decofile={decofile}
              searchQuery={searchQuery}
              onSearchChange={setSearchQuery}
              selection={selection}
              onSelect={selectItem}
              onCreate={() => {
                if (activeCollection === "pages") {
                  openCreatePage();
                } else if (activeCollection === "redirects") {
                  openCreateRedirect();
                } else if (isBlogKind(activeCollection)) {
                  void handleCreateBlog(activeCollection);
                }
              }}
              onDuplicatePage={openDuplicatePage}
              onRenamePage={openRenamePage}
              onAddPageVariant={handleAddPageVariant}
              onDeletePage={(page) =>
                setDeleteTarget({
                  kind: "page",
                  key: page.key,
                  label: page.name,
                })
              }
              onEditPageSeo={(page) => {
                const target = {
                  collection: "pages",
                  key: page.key,
                  path: page.path,
                } as const;
                setSelection(target);
                setOpenPageSeoKey(page.key);
              }}
              onViewPageJson={(page) => setJsonPageKey(page.key)}
              onDuplicateSection={handleDuplicateSection}
              onRenameSection={(s) => setRenameSectionKey(s.key)}
              onDeleteSection={(s) =>
                setDeleteTarget({ kind: "section", key: s.key, label: s.name })
              }
              onDeleteRedirect={(entry) =>
                requestRedirectDeletion(entry.key, entry.from || entry.key)
              }
              onDuplicateBlog={handleDuplicateBlog}
              onDeleteBlog={(e) =>
                setDeleteTarget({
                  kind: "blog",
                  blogKind: e.kind,
                  key: e.key,
                  label: e.label,
                })
              }
            />
          )}
        {typeTree && shownTypesView.kind === "settings" && !typesEditorOpen ? (
          <div className="flex-1 min-w-0">
            <Suspense
              fallback={
                <div className="h-full flex items-center justify-center">
                  <Spinner className="size-5 text-muted-foreground" />
                </div>
              }
            >
              <CmsSettingsEditor
                orgSlug={orgSlug}
                virtualMcpId={virtualMcpId}
                branch={branch}
                decofile={decofile}
                meta={meta}
                standalone
                // Looking at Settings never puts a change in the draft.
                persistDefaults={false}
              />
            </Suspense>
          </div>
        ) : typeTree && shownTypesView.kind !== "seo" && !typesEditorOpen ? (
          <div className="flex-1 min-w-0">
            <ContentTypesTable
              key={
                shownTypesView.kind === "type" ? shownTypesView.id : "changes"
              }
              tree={typeTree}
              type={viewType}
              onOpen={(type, entry) =>
                openTypeEntry(type, entry, shownTypesView)
              }
              onRestore={(entry) => void restoreTypeEntry(entry)}
              restoring={restoring}
              createLabel={createForType(viewType)?.label}
              onCreate={createForType(viewType)?.onCreate}
              rowMenu={typeRowMenu}
            />
          </div>
        ) : typesEditorOpen && backView ? (
          <div className="flex-1 min-w-0 flex flex-col">
            <SiteDraftViewHeader
              back={{
                label: t("siteEditor.contentTypes.back", {
                  type:
                    backView.kind === "seo"
                      ? t("siteEditor.contentTypes.seo")
                      : backView.kind === "settings"
                        ? t("siteEditor.contentTypes.settings")
                        : backView.kind === "changes"
                          ? t("siteEditor.contentTypes.changesInDraft")
                          : typeLabel(
                              findType(backView) ?? { id: "", title: "" },
                            ),
                }),
                onClick: () => {
                  setTypesView(backView);
                  closeTypeEntry();
                },
              }}
            />
            <div className="flex-1 min-h-0">{editorPane}</div>
          </div>
        ) : (
          <div className="flex-1 min-w-0">{editorPane}</div>
        )}

        {/* Page create/duplicate/rename dialog */}
        {pageDialog && (
          <PageFormDialog
            open={!!pageDialog}
            mode={pageDialog.mode}
            initialName={pageDialog.initialName}
            initialPath={pageDialog.initialPath}
            isPending={saveBlock.isPending}
            error={pageDialogError}
            templates={pages}
            validate={validatePageValues}
            onSubmit={submitPageDialog}
            onOpenChange={(next) => {
              if (!next) {
                setPageDialog(null);
                setPageDialogError(undefined);
              }
            }}
          />
        )}

        {/* Redirect create dialog */}
        <RedirectFormDialog
          open={redirectDialogOpen}
          isPending={saveBlock.isPending}
          error={redirectDialogError}
          onSubmit={submitRedirectDialog}
          onOpenChange={(next) => {
            if (!next) {
              setRedirectDialogOpen(false);
              setRedirectDialogError(undefined);
            }
          }}
        />

        {/* Section rename dialog */}
        {renameSectionKey && (
          <SectionRenameDialog
            open={!!renameSectionKey}
            blockKey={renameSectionKey}
            initialName={
              globalSections.find((s) => s.key === renameSectionKey)?.name ??
              renameSectionKey
            }
            isPending={saveBlock.isPending}
            onSubmit={handleRenameSection}
            onOpenChange={(next) => {
              if (!next) setRenameSectionKey(null);
            }}
          />
        )}

        {/* Page JSON dialog */}
        {jsonPageKey && (
          <CmsBlockBoundary
            listing={decofile}
            scope={fetchParams}
            names={[jsonPageKey]}
          >
            <SavedPageJsonDialog
              open={!!jsonPageKey}
              onOpenChange={(open) => {
                if (!open) setJsonPageKey(null);
              }}
              pageKey={jsonPageKey}
              decofile={decofile}
              params={fetchParams}
            />
          </CmsBlockBoundary>
        )}

        {/* Delete confirmation */}
        <AlertDialog
          open={!!deleteTarget}
          onOpenChange={(next) => {
            if (!next && !isDeleting) setDeleteTarget(null);
          }}
        >
          <AlertDialogContent>
            <AlertDialogHeader>
              <AlertDialogTitle>
                {deleteWords?.title ?? deleteTitle}
              </AlertDialogTitle>
              <AlertDialogDescription>
                {deleteWords?.description ?? null}
              </AlertDialogDescription>
            </AlertDialogHeader>
            <AlertDialogFooter>
              <AlertDialogCancel disabled={isDeleting}>
                {t("sandbox.contentBrowser.deleteDialog.cancel")}
              </AlertDialogCancel>
              <AlertDialogAction
                onClick={(e) => {
                  e.preventDefault();
                  void confirmDelete();
                }}
                disabled={isDeleting}
                className={cn(buttonVariants({ variant: "destructive" }))}
              >
                {isDeleting ? (
                  <>
                    <Spinner className="size-3.5" />
                    {t("sandbox.contentBrowser.deleteDialog.deleting")}
                  </>
                ) : (
                  t("sandbox.contentBrowser.deleteDialog.delete")
                )}
              </AlertDialogAction>
            </AlertDialogFooter>
          </AlertDialogContent>
        </AlertDialog>

        <AlertDialog
          open={discardOpen}
          onOpenChange={(next) => {
            if (!next && !isDiscarding) setDiscardOpen(false);
          }}
        >
          <AlertDialogContent>
            <AlertDialogHeader>
              <AlertDialogTitle>
                {discardTarget &&
                  t("siteEditor.contentTypes.discardTitle", {
                    name: entryName(discardTarget),
                  })}
              </AlertDialogTitle>
              <AlertDialogDescription>
                {t("siteEditor.contentTypes.discardDescription")}
              </AlertDialogDescription>
            </AlertDialogHeader>
            <AlertDialogFooter>
              <AlertDialogCancel disabled={isDiscarding}>
                {t("sandbox.contentBrowser.deleteDialog.cancel")}
              </AlertDialogCancel>
              <AlertDialogAction
                onClick={(e) => {
                  e.preventDefault();
                  void confirmDiscard();
                }}
                disabled={isDiscarding}
                className={cn(buttonVariants({ variant: "destructive" }))}
              >
                {isDiscarding && <Spinner className="size-3.5" />}
                {t("sandbox.itemActions.discardChanges")}
              </AlertDialogAction>
            </AlertDialogFooter>
          </AlertDialogContent>
        </AlertDialog>
      </div>
    </BlocksSiteEditorProvider>
  );
}

function ItemList({
  activeCollection,
  pages,
  redirects,
  sections,
  availableSections,
  appCatalog,
  canInstallApps,
  installingAppId,
  blogEntries,
  decofile,
  searchQuery,
  onSearchChange,
  selection,
  onSelect,
  onCreate,
  onDuplicatePage,
  onRenamePage,
  onAddPageVariant,
  onDeletePage,
  onEditPageSeo,
  onViewPageJson,
  onDuplicateSection,
  onRenameSection,
  onDeleteSection,
  onDeleteRedirect,
  onDuplicateBlog,
  onDeleteBlog,
}: {
  activeCollection: CollectionId;
  pages: PageEntry[];
  redirects: RedirectEntry[];
  sections: GlobalSectionEntry[];
  availableSections: AvailableSectionEntry[];
  appCatalog: AppCatalogEntry[];
  /** Whether this project has a stack to install FOR — see ContentBrowser. */
  canInstallApps: boolean;
  /** Catalogue id of the app being installed right now, if any. */
  installingAppId: string | null;
  blogEntries: BlogEntry[];
  decofile: Record<string, unknown>;
  searchQuery: string;
  onSearchChange: (q: string) => void;
  selection: Selection;
  onSelect: (next: Selection) => void;
  onCreate: () => void;
  onDuplicatePage: (page: PageEntry) => void;
  onRenamePage: (page: PageEntry) => void;
  onAddPageVariant: (page: PageEntry) => void;
  onDeletePage: (page: PageEntry) => void;
  onEditPageSeo: (page: PageEntry) => void;
  onViewPageJson: (page: PageEntry) => void;
  onDuplicateSection: (section: GlobalSectionEntry) => void;
  onRenameSection: (section: GlobalSectionEntry) => void;
  onDeleteSection: (section: GlobalSectionEntry) => void;
  onDeleteRedirect: (entry: RedirectEntry) => void;
  onDuplicateBlog: (entry: BlogEntry) => void;
  onDeleteBlog: (entry: BlogEntry) => void;
}) {
  const t = useT();
  const q = searchQuery.toLowerCase();
  const filteredPages = pages.filter(
    (p) =>
      !q ||
      p.name.toLowerCase().includes(q) ||
      p.path.toLowerCase().includes(q),
  );
  const filteredRedirects = redirects.filter(
    (r) =>
      !q || r.from.toLowerCase().includes(q) || r.to.toLowerCase().includes(q),
  );
  const filteredSections = sections.filter(
    (s) =>
      !q ||
      s.name.toLowerCase().includes(q) ||
      s.key.toLowerCase().includes(q) ||
      s.resolveType.toLowerCase().includes(q),
  );
  const filteredAvailableSections = availableSections.filter(
    (s) =>
      !q ||
      s.title.toLowerCase().includes(q) ||
      s.resolveType.toLowerCase().includes(q) ||
      (s.description?.toLowerCase().includes(q) ?? false),
  );
  // Group saved sections by their underlying resolveType (the section's
  // component), so the list reads as families of the same kind.
  const savedSectionGroups = groupSavedSectionsByResolveType(filteredSections);
  const filteredApps = appCatalog.filter(
    (entry) =>
      !q ||
      entry.title.toLowerCase().includes(q) ||
      entry.app.toLowerCase().includes(q) ||
      entry.vendor.toLowerCase().includes(q) ||
      entry.category.toLowerCase().includes(q),
  );
  const filteredBlog = blogEntries.filter(
    (e) =>
      !q ||
      e.label.toLowerCase().includes(q) ||
      e.subtitle.toLowerCase().includes(q),
  );
  // Flat while searching: a match under a filtered-out parent would hide.
  const blogRows: CategoryTreeRow[] =
    activeCollection === "categories" && !q
      ? orderCategoryTree(filteredBlog)
      : filteredBlog.map((entry) => ({ entry, depth: 0 }));

  const placeholder = `Search ${activeCollection}…`;
  const createTooltip = isBlogKind(activeCollection)
    ? `Create new ${BLOG_SINGULAR[activeCollection]}`
    : activeCollection === "redirects"
      ? "Create new redirect"
      : "Create new page";
  // Sections are created by saving an available section, not via the "+".
  const showCreateButton =
    activeCollection !== "apps" && activeCollection !== "sections";

  return (
    <div className="shrink-0 border-r flex flex-col min-h-0 w-[300px]">
      <div className="px-2 h-12 flex items-center gap-1 border-b shrink-0">
        <div className="flex flex-1 items-center gap-2 pl-1">
          <SearchLg
            size={14}
            className="shrink-0 text-muted-foreground"
            aria-hidden
          />
          <input
            type="text"
            value={searchQuery}
            onChange={(e) => onSearchChange(e.target.value)}
            placeholder={placeholder}
            aria-label={placeholder}
            className="w-full bg-transparent text-sm outline-none placeholder:text-muted-foreground"
          />
        </div>
        {showCreateButton && (
          <Tooltip>
            <TooltipTrigger asChild>
              <Button
                variant="ghost"
                size="icon"
                onClick={onCreate}
                aria-label={createTooltip}
              >
                <Plus size={14} />
              </Button>
            </TooltipTrigger>
            <TooltipContent side="bottom">{createTooltip}</TooltipContent>
          </Tooltip>
        )}
      </div>
      {/* Force Radix's inner `display:table` content wrapper back to block so
          long titles truncate instead of widening the viewport. */}
      <ScrollArea className="flex-1 min-h-0 [&_[data-slot=scroll-area-viewport]>div]:!block">
        <div className="flex flex-col gap-1 p-1.5">
          {activeCollection === "pages" ? (
            filteredPages.length === 0 ? (
              <ListEmpty
                hasItems={pages.length > 0}
                emptyLabel="No pages yet."
                emptyHint='Click "+" to create your first page.'
              />
            ) : (
              filteredPages.map((page) => {
                const isActive =
                  selection?.collection === "pages" &&
                  selection.key === page.key;
                const variantCount = getPageVariantCount(decofile, page.key);
                return (
                  <ItemRow
                    key={page.key}
                    icon={LayoutAlt01}
                    title={page.name}
                    subtitle={page.path}
                    active={isActive}
                    variantCount={variantCount}
                    onClick={() =>
                      onSelect({
                        collection: "pages",
                        key: page.key,
                        path: page.path,
                      })
                    }
                    menu={
                      <ItemActions
                        onDuplicate={() => onDuplicatePage(page)}
                        onRename={() => onRenamePage(page)}
                        onAddVariant={() => onAddPageVariant(page)}
                        onEditSeo={() => onEditPageSeo(page)}
                        onViewJson={() => onViewPageJson(page)}
                        onDelete={() => onDeletePage(page)}
                      />
                    }
                  />
                );
              })
            )
          ) : activeCollection === "sections" ? (
            filteredSections.length === 0 &&
            filteredAvailableSections.length === 0 ? (
              <ListEmpty
                hasItems={sections.length > 0 || availableSections.length > 0}
                emptyLabel="No sections yet."
                emptyHint="Save a section from a page, or start the preview dev server."
              />
            ) : (
              <>
                {savedSectionGroups.length > 0 && (
                  <>
                    <GroupHeader icon={Globe01} label="Saved sections" />
                    {savedSectionGroups.map((group) => (
                      <div key={group.label} className="flex flex-col gap-1">
                        <div className="px-2.5 pt-1 pb-0.5 text-2xs font-medium text-muted-foreground/60">
                          {group.label}
                        </div>
                        {group.sections.map((section) => {
                          const isActive =
                            selection?.collection === "sections" &&
                            selection.key === section.key;
                          return (
                            <ItemRow
                              key={section.key}
                              icon={Globe01}
                              accent="global"
                              title={section.name}
                              subtitle={group.label}
                              active={isActive}
                              onClick={() =>
                                onSelect({
                                  collection: "sections",
                                  key: section.key,
                                })
                              }
                              menu={
                                <ItemActions
                                  onDuplicate={() =>
                                    onDuplicateSection(section)
                                  }
                                  onRename={() => onRenameSection(section)}
                                  onDelete={() => onDeleteSection(section)}
                                />
                              }
                            />
                          );
                        })}
                      </div>
                    ))}
                  </>
                )}
                {filteredAvailableSections.length > 0 && (
                  <>
                    <GroupHeader
                      icon={Cube01}
                      label="Available sections"
                      className={cn(savedSectionGroups.length > 0 && "mt-3")}
                    />
                    {filteredAvailableSections.map((section) => {
                      const isActive =
                        selection?.collection === "available-section" &&
                        selection.resolveType === section.resolveType;
                      const typeLabel = section.resolveType
                        .split("/")
                        .pop()
                        ?.replace(/\.tsx?$/, "");
                      return (
                        <ItemRow
                          key={section.resolveType}
                          icon={Cube01}
                          title={section.title}
                          subtitle={typeLabel ?? section.resolveType}
                          active={isActive}
                          onClick={() =>
                            onSelect({
                              collection: "available-section",
                              resolveType: section.resolveType,
                              title: section.title,
                            })
                          }
                        />
                      );
                    })}
                  </>
                )}
              </>
            )
          ) : activeCollection === "apps" ? (
            filteredApps.length === 0 ? (
              <ListEmpty
                hasItems={appCatalog.length > 0}
                emptyLabel="No apps found."
                emptyHint="Try a different search term."
              />
            ) : (
              filteredApps.map((entry) => {
                const isActive =
                  (selection?.collection === "apps" &&
                    entry.blockKey !== null &&
                    selection.key === entry.blockKey) ||
                  (selection?.collection === "available-app" &&
                    selection.id === entry.id);
                const isInstalling = installingAppId === entry.id;
                return (
                  <ItemRow
                    key={entry.id}
                    icon={Grid01}
                    logoUrl={entry.logo}
                    title={entry.title}
                    subtitle={entry.category}
                    active={isActive}
                    trailing={
                      entry.installed ? (
                        <span className="shrink-0 rounded-full bg-success/15 px-1.5 py-0.5 text-2xs font-medium text-success">
                          Installed
                        </span>
                      ) : isInstalling ? (
                        <Spinner className="size-3.5 shrink-0 text-muted-foreground" />
                      ) : entry.installable && canInstallApps ? (
                        <span className="shrink-0 rounded-full bg-muted px-1.5 py-0.5 text-2xs font-medium text-muted-foreground">
                          Install
                        </span>
                      ) : undefined
                    }
                    // Selecting only: what the app is, and whether it can be
                    // installed, is the panel's answer to give.
                    onClick={() =>
                      onSelect(
                        entry.installed && entry.blockKey
                          ? { collection: "apps", key: entry.blockKey }
                          : { collection: "available-app", id: entry.id },
                      )
                    }
                  />
                );
              })
            )
          ) : activeCollection === "redirects" ? (
            filteredRedirects.length === 0 ? (
              <ListEmpty
                hasItems={redirects.length > 0}
                emptyLabel="No redirects yet."
                emptyHint='Click "+" to create your first redirect.'
              />
            ) : (
              filteredRedirects.map((entry) => (
                <ItemRow
                  key={entry.key}
                  icon={CornerUpRight}
                  title={entry.from || "(no source)"}
                  subtitle={`→ ${entry.to || "(no target)"}`}
                  active={
                    selection?.collection === "redirects" &&
                    selection.key === entry.key
                  }
                  trailing={<RedirectTypeBadge redirect={entry} />}
                  onClick={() =>
                    onSelect({ collection: "redirects", key: entry.key })
                  }
                  menu={
                    <ItemActions onDelete={() => onDeleteRedirect(entry)} />
                  }
                />
              ))
            )
          ) : filteredBlog.length === 0 ? (
            <ListEmpty
              hasItems={blogEntries.length > 0}
              emptyLabel={`No ${activeCollection} yet.`}
              emptyHint={`Click "+" to create your first ${
                isBlogKind(activeCollection)
                  ? BLOG_SINGULAR[activeCollection]
                  : "item"
              }.`}
            />
          ) : (
            blogRows.map(({ entry, depth }) => {
              const isActive =
                selection?.collection === entry.kind &&
                selection.key === entry.key;
              return (
                <div key={entry.key} style={{ paddingLeft: depth * 16 }}>
                  <ItemRow
                    icon={
                      entry.kind === "posts"
                        ? File02
                        : entry.kind === "authors"
                          ? Users01
                          : Tag01
                    }
                    title={entry.label}
                    invalid={entry.missing.length > 0}
                    invalidReason={
                      entry.missing.length > 0
                        ? t("sandbox.itemRow.missingFields", {
                            fields: missingFieldsLabel(entry.missing, t),
                          })
                        : undefined
                    }
                    warning={entry.duplicateName}
                    warningReason={t("sandbox.itemRow.duplicateName")}
                    subtitle={
                      depth > 0
                        ? categoryAncestors(entry.slug ?? "", filteredBlog)
                            .map((c) => c.slug)
                            .join(" / ")
                        : entry.subtitle
                    }
                    active={isActive}
                    onClick={() =>
                      onSelect({ collection: entry.kind, key: entry.key })
                    }
                    menu={
                      <ItemActions
                        onDuplicate={() => onDuplicateBlog(entry)}
                        onDelete={() => onDeleteBlog(entry)}
                      />
                    }
                  />
                </div>
              );
            })
          )}
        </div>
      </ScrollArea>
    </div>
  );
}
