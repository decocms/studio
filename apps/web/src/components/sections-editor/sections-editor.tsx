import { cachedProductionVersion } from "./draft-version";
import { useOptionalChatTask } from "@/components/chat/chat-context";
import { useNewBlocksEditor } from "@/hooks/use-new-blocks-editor";
import { BlockBreadcrumbs } from "./block-breadcrumbs";
import { Spinner } from "@decocms/ui/components/spinner.tsx";
import { useState, useRef } from "react";
import { useQueryClient } from "@tanstack/react-query";
import { useT } from "@/i18n/use-t";
import { KEYS } from "@/lib/query-keys";
import { useClockTick } from "@/lib/use-clock-tick.ts";
import { useVirtualMCPNonBlocking } from "@/sdk";
import {
  ChevronDown,
  ChevronUp,
  ChevronLeft,
  Code01,
  Globe01,
  CreditCardSearch,
} from "@untitledui/icons";
import { Button } from "@decocms/ui/components/button.tsx";
import { ScrollArea } from "@decocms/ui/components/scroll-area.tsx";
import {
  Tooltip,
  TooltipContent,
  TooltipTrigger,
} from "@decocms/ui/components/tooltip.tsx";
import { cn } from "@decocms/ui/lib/utils.ts";
import { VariantRenameDialog } from "./variant-rename-dialog";
import { toast } from "sonner";
import {
  useDecofile,
  useDecofileCacheKey,
  useEnsureDecofileBlocks,
} from "./use-decofile";
import { useLiveMeta } from "./use-live-meta";
import { useDeleteBlock } from "./use-delete-block";
import { autosaveDelay } from "./autosave-delay";
import {
  keptTheirVersion,
  useDebouncedSaveBlock,
  useSaveBlock,
} from "./use-save-block";
import { extractPages, findPageForPath, globalSectionLabel } from "./page-list";
import { AddSectionButton, SectionList, parseSections } from "./section-list";
import { newSectionIndex } from "./parse-sections";
import { isLazyResolveType } from "./section-lazy";
import { savedBlockKey, unwrapSection } from "./unwrap-section";
import { protocolBlockVersion } from "@/cms/content-protocol-api";
import {
  findSectionMovedTo,
  focusInside,
  conflictRetry,
  formSaveExpects,
  formSaveGuard,
  formSourceMovedOn,
  isOwnVersion,
  rememberOwnVersion,
  sectionFormSource,
  sectionTypeChanged,
  showMergeInForm,
  trackFormChange,
  type FormBase,
  formSaveChoice,
} from "./form-base";
import {
  type ConflictChoices,
  type ConflictFreshness,
  carryConflictChoices,
  conflictFields,
  defaultConflictChoices,
  type FormConflictPlan,
  markTheirsChanged,
  planFormConflict,
  refreshWaitingChoice,
  keptOnlyTheirs,
  resolveFormConflict,
} from "./form-conflict";
import { FormConflictDialog } from "./form-conflict-dialog";
import {
  conflictAuthorDraft,
  useConflictAuthor,
  heldBlockTag,
} from "./conflict-author";
import { BlockConflictError } from "./decofile-api";
import { canonicalBlockJson } from "@decocms/shared/decofile";
import { arrayMove } from "@dnd-kit/sortable";
import type { ParsedSection } from "./section-list";
import type { SchemaProperty } from "./resolve-schema";
import { cachedResolveSchema } from "./fields/resolved-schema-cache";
import {
  type ContentLinkSearch,
  FieldLinkProvider,
  useCopyContentLink,
} from "./content-link";
import { fieldDeepLinkTarget, revealField } from "./field-deep-link";
import { findSiteSeoEntry, resolveSeoTarget } from "./seo-block";
import { useEnsureSiteSeoBlocks } from "./seo-editor";
import { defaultPageSeoResolveType } from "./seo-schema";
import {
  activeSeoResolveType,
  buildSeoSavePayload,
  withPageSeo,
} from "./seo-save";
import { isSeoEnabled, unwrapSeoConfig } from "./seo-lazy-render";
import { PageSeoForm } from "./page-seo-form";
import { extractMatcherGlobals, extractMatchers } from "./matcher-picker";
import { PageVariantTabs, VariantTabIcon } from "./page-variant-tabs";
import { MakeReusableModal } from "./make-reusable-modal";
import {
  errorDetail,
  errorDetailsDescription,
  SAVE_TOAST,
  toastKeptTheirs,
} from "./site-editor-toast";
import {
  inlineDateWindow,
  type NamedRulePick,
  namedRulePickerKinds,
  namedRuleRowState,
  planNamedRulePick,
} from "./named-rule-picker";
import type { NamedRulePickerProps } from "./matcher-picker";
import { planCampaignForCopy } from "./named-rule-edits";
import { copyScope, useCopyEpochs } from "./held-copy";
import {
  type CampaignDatesSupport,
  type NamedRuleBlocksLoad,
  NamedRuleFieldProvider,
  type NamedRuleFieldSupport,
} from "./named-rule-step";
import { RootVariantFocusProvider } from "./fields/multivariate-field-wrapper";
import {
  NAMED_RULE_BLOCKS,
  namedRule,
  namedRuleKindInfo,
  namedRuleKindOfMatcher,
  namedRuleOf,
  readNamedRuleBlock,
  readNamedRuleValues,
} from "./named-rules";
import { liveScheduledVariantIndex, variantSchedule } from "./variant-schedule";
import { useApplyNamedRule } from "./use-apply-named-rule";
import { AddSectionModal } from "./add-section-modal";
import { useSectionPreviewBase } from "./use-section-preview-base";
import { useContentBackend } from "@/cms/use-content-backend";
import { isProtocolProject } from "./content-backend";
import { useContentDiscardListener, useContentSyncState } from "./content-sync";
import type { SectionCatalogEntry } from "./section-catalog";
import { SectionVariantList } from "./section-variant-list";
import type { Crumb } from "./schema-form-breadcrumb";
import { crumbLabel, headerBackTargetIndex } from "./schema-form-breadcrumb";
import {
  alwaysMatcherResolveType,
  defaultVariantRule,
  type RawSection,
} from "./section-types";
import {
  buildMatcherBlockData,
  buildMatcherBlockReference,
  getSavedMatcherBlockKey,
  inlineMatcherRule,
  isSavedMatcherBlockReference,
  readMatcherRuleFormState,
  resolveEffectiveMatcherRule,
  resolveVariantRuleLabel,
  seedMatcherRule,
  unwrapMatcherRule,
} from "./matcher-rules";
import {
  appendPageVariantSections,
  buildPageSectionsFromVariants,
  duplicatePageVariantEntry,
  isMultivariateArrayWrapper,
  type PageVariant,
  shouldDeleteOrphanMatcherBlock,
} from "./page-variants";
import {
  buildPageDataWithSections,
  cloneSection,
  suggestBlockId,
  validateBlockId,
} from "./page-sections";
import {
  planVariantMatcherRename,
  type VariantMatcherOps,
} from "./variant-matcher-rename";
import {
  appendSectionVariant,
  canAddSectionVariant,
  deleteMultivariateSectionVariant,
  isDefaultVariantRule,
  pickVariantToKeepIndex,
  duplicateMultivariateSectionVariant,
  duplicateVariantIndex,
  flattenMultivariateSection,
  getMultivariateSectionObject,
  hideSection,
  parseSectionFlagVariants,
  rebuildSectionWithMultivariate,
  reorderMultivariateSectionVariant,
  showSection,
  toggleSectionLazyRender,
  unwrapVariantSectionValue,
  updateMultivariateSectionVariantRule,
  updateMultivariateSectionVariantValue,
} from "./section-variants";
import {
  buildPageVariantOverrideParams,
  buildSectionVariantOverrideParams,
  type PageVariantInfo,
} from "./variant-matcher-override";
import {
  buildPageForcedVariants,
  buildSectionForcedVariants,
  combineForcedVariants,
} from "./variant-draft-pointer";
import { PageJsonDialog } from "./page-json-dialog";
import { useReferencedBlockSaver } from "./save-referenced-block";
import { matcherFormatter } from "./format-matcher";
import {
  type ObjectFieldExpansionStore,
  togglePath,
} from "./object-field-expansion";
import {
  AddVariantButton,
  PageHeaderInputs,
  parsePageVariantsForEditor,
  SchemaFormPanel,
  VariantRuleSection,
  VariantSelect,
  VariantsManagerScreen,
  VARIANT_TAB_ACTIVE_CLASS,
} from "./sections-editor-panels";
import { VariantRuleEditor } from "./variant-rule-editor";
import { withVariantValue } from "./variant-shape";
import { isLazyWrapper } from "./lazy-value";
import { HeaderSlotProvider, HeaderSlotTarget } from "./header-slot";
import { BlocksSiteEditorProvider } from "./blocks-site-editor";

/** One toast for a section form's save outcome, however many saves it took. */
const STALE_FORM_TOAST = "section-form-stale-save";

/**
 * Side panel for editing deco.cx page sections.
 * Renders sections for the currently active page and a schema-driven form.
 * The active page is determined by `currentPath` (from the iframe URL).
 * Changes auto-save after a debounce.
 */
/** Refused saves the form rebuilds and retries before reloading. */
const CONFLICT_RETRIES = 3;

/**
 * Where a section form's save goes, fixed when the save is scheduled: the
 * form's record, the page (or global block) and the variants it was on. A
 * save that runs later (a retry, a choice made after the user moved on)
 * still writes there.
 */
interface FormSaveTarget {
  formBase: FormBase | null;
  pageKey: string | null;
  global: boolean;
  pageVariantIndex: number;
  sectionVariantIndex: number;
  /** The section's schema, for the fields' labels. */
  schema: SchemaProperty | null;
}

/** The sections of a save target's page as stored in `decofile`. */
function sectionsAtTarget(
  decofile: Record<string, unknown>,
  target: FormSaveTarget,
  /** A Blocks v8 site (`parseSections`). */
  v8: boolean,
) {
  const pageVariants: PageVariant[] =
    target.global && target.pageKey
      ? [
          {
            label: "Default",
            sections: [{ __resolveType: target.pageKey } as RawSection],
          },
        ]
      : parsePageVariantsForEditor(
          target.pageKey
            ? (decofile[target.pageKey] as Record<string, unknown> | undefined)
                ?.sections
            : undefined,
          decofile,
          v8,
        );
  const variantIndex = Math.max(
    0,
    Math.min(target.pageVariantIndex, pageVariants.length - 1),
  );
  const rawSections: RawSection[] = pageVariants[variantIndex]?.sections ?? [];
  return {
    pageVariants,
    variantIndex,
    rawSections,
    parsedSections: parseSections(rawSections, decofile, v8),
  };
}

/**
 * A save that found the user and someone else changed the same values of a
 * section: it waits, with the form's other saves, for the user to choose
 * (FormConflictDialog).
 */
interface PendingFormConflict {
  plan: FormConflictPlan;
  formBase: FormBase;
  target: FormSaveTarget;
  sectionIndex: number;
  choices: ConflictChoices;
  /** Their version changed again since the dialog first showed it. */
  changedAgain: boolean;
  /** The block the save writes (a saved block, else the page): whose change the dialog names. */
  blockKey: string | null;
  /** Which values' "their" version changed while it was shown, and how often. */
  fresh: ConflictFreshness;
}

/** One dialog per waiting choice: its steps start over for the next one. */
const conflictDialogKeys = new WeakMap<FormBase, number>();
let lastConflictDialogKey = 0;
function conflictDialogKey(formBase: FormBase): number {
  let key = conflictDialogKeys.get(formBase);
  if (key === undefined) {
    key = ++lastConflictDialogKey;
    conflictDialogKeys.set(formBase, key);
  }
  return key;
}

export function SectionsEditor({
  orgSlug,
  virtualMcpId,
  branch,
  previewReady = true,
  previewUrl,
  currentPath,
  activePageBlockKey = null,
  activeGlobalBlockKey = null,
  externalSelection,
  deepLink = null,
  contentLink = null,
  onSaved,
  initialEditSeo = false,
  onExitSeo,
  onSelectRoot,
  onViewJsonFile,
  onFocusedBlockChange,
  onSectionPicked,
  onVariantPreviewOverride,
}: {
  orgSlug: string;
  virtualMcpId: string;
  branch: string;
  /** When false, waits for the sandbox dev server before fetching metadata. */
  previewReady?: boolean;
  /** Sandbox preview base URL used for section gallery previews. */
  previewUrl?: string;
  currentPath: string;
  /** When set, identifies the page by its unique decofile block key. Takes
   * precedence over `currentPath` for selection — required when multiple
   * pages share the same `path`. */
  activePageBlockKey?: string | null;
  /** When set, edits a saved global block instead of a page. */
  activeGlobalBlockKey?: string | null;
  /** Section index selected via click-through from the preview iframe. */
  /** Click-through from the preview iframe; `seq` distinguishes repeat clicks. */
  externalSelection?: { index: number; seq: number } | null;
  /**
   * A content link's target, read on mount: the page section to open
   * (ignored for a global block, which opens on its own) and the field path
   * inside it to reveal.
   */
  deepLink?: { section?: number; field?: string } | null;
  /** Builds content links (see `useContentLink`); unset, nothing offers one. */
  contentLink?: ((search: ContentLinkSearch) => string) | null;
  /** Called after a successful auto-save so the parent can reload the preview. */
  onSaved?: () => void;
  /** Open the inline page SEO form on mount (e.g. after "Edit SEO" from a host menu). */
  initialEditSeo?: boolean;
  /** Called when the user leaves inline SEO via the breadcrumb bar. */
  onExitSeo?: () => void;
  onSelectRoot?: () => void;
  /**
   * When provided, "View JSON" opens the page's block file in the host's file
   * view (passing the decofile block key) instead of the built-in JSON modal.
   * Hosts without a file surface (Content tab) omit this and get the modal.
   */
  onViewJsonFile?: () => void;
  /** Publishes the block whose form is open, for the JSON view to follow. */
  onFocusedBlockChange?: (blockKey: string | null) => void;
  /**
   * A section picked in the list (not by a click in the preview, which shows
   * it already): the preview scrolls it into view.
   */
  onSectionPicked?: (index: number) => void;
  /**
   * Called when the selected section variant changes so the host can force the
   * preview iframe to render that variant: `x-deco-matchers-override` params on
   * a legacy (v7) site, forced variants for the `?__draft=` pointer on a
   * content-protocol (v8) site (see variant-draft-pointer). Passes `null` when
   * no variant override should be applied (non-multivariate section, or
   * nothing selected).
   */
  onVariantPreviewOverride?: (params: string[] | null) => void;
}) {
  const t = useT();
  const task = useOptionalChatTask();
  const threadId = task?.taskId ?? null;
  const previewFetchParams = previewReady
    ? { orgSlug, virtualMcpId, branch, threadId, previewUrl }
    : null;
  // See formConflictsRef; the dialog shows the first, one at a time, and
  // stays open until the user saves a choice.
  const [formConflicts, setFormConflictsState] = useState<
    PendingFormConflict[]
  >([]);
  // While it is open, the stored blocks are read again every few seconds, so
  // "their version" refreshes in place (the re-plan below, on render).
  const { data: decofile, isLoading: decofileLoading } = useDecofile(
    previewFetchParams,
    { pollWhile: formConflicts.length > 0 },
  );
  const { data: meta, isLoading: metaLoading } =
    useLiveMeta(previewFetchParams);
  // Classic keeps the breadcrumb shape it has always had; the merged
  // section-and-variant crumb is a compact-layout change.
  const compact = useNewBlocksEditor();
  const sessionAgentId = task?.virtualMcpId;
  const agent = useVirtualMCPNonBlocking(
    sessionAgentId === virtualMcpId ? virtualMcpId : null,
  );
  const agentSiteSlug = agent?.metadata?.siteSlug ?? null;
  // Section-gallery previews render against the sandbox dev server, falling
  // back to the Fast Preview production deployment while the sandbox boots.
  const sectionPreviewBase = useSectionPreviewBase({
    virtualMcpId,
    branch,
    sandboxUrl: previewUrl,
  });
  // The content protocol never runs site code: no rendered gallery (cards show
  // the schema's name, description and image) and no loader-backed pickers.
  const contentBackend = useContentBackend(virtualMcpId, branch);
  const protocolProject = isProtocolProject(contentBackend);
  // Rule labels: a Blocks v8 site's short built-in names; v7's as before.
  const formatMatcher = matcherFormatter(protocolProject);
  // v8 has no async rendering (migration strips Lazy wrappers): hidden once
  // the site is known to be v8, shown as before otherwise.
  const asyncRenderAvailable = !protocolProject;
  const galleryAvailable = !!sectionPreviewBase || protocolProject;

  const [selectedSectionIndex, setSelectedSectionIndex] = useState<
    number | null
  >(null);
  const [formValue, setFormValue] = useState<Record<string, unknown> | null>(
    null,
  );
  const [activeResolveType, setActiveResolveType] = useState<string | null>(
    null,
  );
  const [activeVariantIndex, setActiveVariantIndex] = useState(0);
  /** The page last opened on its running campaign: done once per visit. */
  const [scheduleOpenedPageKey, setScheduleOpenedPageKey] = useState<
    string | null
  >(null);
  const [prevExternalSeq, setPrevExternalSeq] = useState<
    number | null | undefined
  >(undefined);
  // A saved section's variant to open its form on: the one last shown, so a
  // rebuilt form stays on it.
  const [globalVariantFocus, setGlobalVariantFocus] = useState<number | null>(
    null,
  );
  const rootVariantFocus = {
    index: globalVariantFocus,
    remember: setGlobalVariantFocus,
  };
  const [ruleFormValue, setRuleFormValue] = useState<Record<
    string,
    unknown
  > | null>(null);
  const [ruleResolveType, setRuleResolveType] = useState<string | null>(null);
  const [fieldBreadcrumbs, setFieldBreadcrumbs] = useState<Crumb[]>([]);
  // Move the form panel's scroll when the drill-down DEPTH changes. Entering an
  // item starts its form at the top instead of inheriting the parent's offset;
  // leaving it goes back to where the parent was, so adding list items one
  // after another doesn't send the user to the top of the form each time.
  // Keyed on depth, not the full trail, so editing a field that syncs its own
  // crumb label (ArrayField.updateItem) doesn't yank the scroll mid-typing.
  const fieldScrollRef = useRef<HTMLDivElement>(null);
  const [prevFieldDepth, setPrevFieldDepth] = useState(fieldBreadcrumbs.length);
  const [formResetKey, setFormResetKey] = useState(0);
  // Each open level's scroll offset, saved as a deeper level opens; only for
  // the form they were saved in (`formResetKey`).
  const [levelScrolls, setLevelScrolls] = useState<{
    resetKey: number;
    offsets: readonly number[];
  }>({ resetKey: 0, offsets: [] });
  if (prevFieldDepth !== fieldBreadcrumbs.length) {
    const depth = fieldBreadcrumbs.length;
    const offsets =
      levelScrolls.resetKey === formResetKey ? levelScrolls.offsets : [];
    let restore = 0;
    if (depth > prevFieldDepth) {
      // oxlint-disable-next-line ban-ref-current-assignment/ban-ref-current-assignment -- read once as the level is left: the DOM still shows it
      const leaving = fieldScrollRef.current?.scrollTop ?? 0;
      setLevelScrolls({
        resetKey: formResetKey,
        offsets: [...offsets.slice(0, prevFieldDepth), leaving],
      });
    } else {
      restore = offsets[depth] ?? 0;
      setLevelScrolls({
        resetKey: formResetKey,
        offsets: offsets.slice(0, depth),
      });
    }
    setPrevFieldDepth(depth);
    requestAnimationFrame(() => {
      if (fieldScrollRef.current) fieldScrollRef.current.scrollTop = restore;
    });
  }
  // The section form's open groups, for the `formResetKey` they were opened
  // under: every other remount (another section, variant or block) starts
  // with all groups closed. A re-read of the open form carries them over
  // (remountOpenForm), so the form keeps its height and its scroll position.
  const [formExpansion, setFormExpansion] = useState<{
    resetKey: number;
    open: ReadonlySet<string>;
  }>({ resetKey: 0, open: new Set() });
  const formExpansionStore: ObjectFieldExpansionStore = {
    isExpanded: (path) =>
      formExpansion.resetKey === formResetKey && formExpansion.open.has(path),
    toggle: (path) =>
      setFormExpansion((prev) => ({
        resetKey: formResetKey,
        open: togglePath(
          prev.resetKey === formResetKey ? prev.open : new Set(),
          path,
        ),
      })),
  };
  /**
   * Remounts the open form (a re-read of its block, a crumb back to its top)
   * as the same form: its open groups and saved scroll offsets carry over.
   */
  const remountOpenForm = () => {
    const next = formResetKey + 1;
    setFormResetKey(next);
    setFormExpansion((prev) =>
      prev.resetKey === formResetKey ? { ...prev, resetKey: next } : prev,
    );
    setLevelScrolls((prev) =>
      prev.resetKey === formResetKey ? { ...prev, resetKey: next } : prev,
    );
  };
  // A content link's target still to open (see the deep link block below).
  const [pendingDeepLink, setPendingDeepLink] = useState<{
    section?: number;
    field?: string;
    /** The section it opened; the field applies to that section only. */
    opened?: number;
  } | null>(deepLink);
  const copyContentLink = useCopyContentLink();
  const [makeReusableIndex, setMakeReusableIndex] = useState<number | null>(
    null,
  );
  const [renameVariantIndex, setRenameVariantIndex] = useState<number | null>(
    null,
  );
  const [renameSectionVariantIndex, setRenameSectionVariantIndex] = useState<
    number | null
  >(null);
  const [addSectionOpen, setAddSectionOpen] = useState(false);
  const [jsonOpen, setJsonOpen] = useState(false);
  // When the section picker is opened from an array-of-sections field (rather
  // than the page's section list), the field hands us an `append` callback here.
  // A non-null ref routes the modal selection to that field instead of the page.
  const pendingAppendRef = useRef<((item: unknown) => void) | null>(null);

  /** Which panel accordion item is open when no drill-down owns the panel.
   *  SEO is not tracked here — `editingSeo` already is that item's open state,
   *  and every SEO derivation below keys off it. */
  /** Variant management is its own destination, reached from the header's
   *  variant select. Switching variants stays inline; reordering, renaming and
   *  the rule editor live here. */
  /** Classic only: its variant rule sits inline above the section list and
   *  collapses so the list can reclaim the space. */
  const [isVariantRuleOpen, setIsVariantRuleOpen] = useState(true);
  const [managingVariants, setManagingVariants] = useState(false);
  /** The same drill-down one level down: the open section's own variants.
   *  Separate state because it keeps the section selected, where the page's
   *  manager clears it. */
  const [managingSectionVariants, setManagingSectionVariants] = useState(false);

  // Inline SEO editing mode — same breadcrumb UX as editing a section
  const [editingSeo, setEditingSeo] = useState(initialEditSeo);
  const [prevInitialEditSeo, setPrevInitialEditSeo] = useState(initialEditSeo);
  if (initialEditSeo && !prevInitialEditSeo) {
    setPrevInitialEditSeo(true);
    setEditingSeo(true);
    setSelectedSectionIndex(null);
    setFormValue(null);
    setActiveResolveType(null);
    setFieldBreadcrumbs([]);
  }
  if (!initialEditSeo && prevInitialEditSeo) {
    setPrevInitialEditSeo(false);
  }
  const [seoFormValue, setSeoFormValue] = useState<Record<
    string,
    unknown
  > | null>(null);
  const [seoRawOverride, setSeoRawOverride] = useState<
    Record<string, unknown> | null | undefined
  >(undefined);
  const [seoFieldBreadcrumbs, setSeoFieldBreadcrumbs] = useState<Crumb[]>([]);
  const [seoFormResetKey, setSeoFormResetKey] = useState(0);
  const [activeSectionVariantIndex, setActiveSectionVariantIndex] = useState(0);
  const [sectionRuleFormValue, setSectionRuleFormValue] = useState<Record<
    string,
    unknown
  > | null>(null);
  const [sectionRuleResolveType, setSectionRuleResolveType] = useState<
    string | null
  >(null);
  const [prevAutoGlobalKey, setPrevAutoGlobalKey] = useState<string | null>(
    null,
  );

  const queryClient = useQueryClient();
  const decofileCacheKey = useDecofileCacheKey(
    { orgSlug, virtualMcpId, branch },
    { tunnel: false },
  );
  const pageBlockSave = useDebouncedSaveBlock({
    orgSlug,
    virtualMcpId,
    branch,
  });

  // Reset form state when the active page or global block changes
  const [prevPath, setPrevPath] = useState(currentPath);
  const [prevPageBlockKey, setPrevPageBlockKey] = useState(activePageBlockKey);
  const [prevGlobalBlockKey, setPrevGlobalBlockKey] =
    useState(activeGlobalBlockKey);
  const pageChanged =
    prevPath !== currentPath ||
    prevPageBlockKey !== activePageBlockKey ||
    prevGlobalBlockKey !== activeGlobalBlockKey;
  if (pageChanged) {
    queueMicrotask(() => pageBlockSave.flush());
    setPrevPath(currentPath);
    setPrevPageBlockKey(activePageBlockKey);
    setPrevGlobalBlockKey(activeGlobalBlockKey);
    setSelectedSectionIndex(null);
    setFormValue(null);
    setActiveResolveType(null);
    setActiveVariantIndex(0);
    setScheduleOpenedPageKey(null);
    setRuleFormValue(null);
    setRuleResolveType(null);
    setActiveSectionVariantIndex(0);
    setSectionRuleFormValue(null);
    setSectionRuleResolveType(null);
    setFieldBreadcrumbs([]);
    setFormResetKey((key) => key + 1);
    setEditingSeo(false);
    setSeoFormValue(null);
    setSeoRawOverride(undefined);
    setSeoFieldBreadcrumbs([]);
    setSeoFormResetKey((key) => key + 1);
  }

  const saveBlock = useSaveBlock({ orgSlug, virtualMcpId, branch });
  const referencedBlockSave = useReferencedBlockSaver(
    { orgSlug, virtualMcpId, branch },
    decofile ?? {},
    { onSaved },
  );
  const saveReferencedBlock = referencedBlockSave.save;
  const deleteBlock = useDeleteBlock({ orgSlug, virtualMcpId, branch });
  const applyNamedRule = useApplyNamedRule({ orgSlug, virtualMcpId, branch });
  const campaignsCopyEpoch = useCopyEpochs(
    copyScope({ orgSlug, virtualMcpId, branch }),
  )(namedRuleKindInfo("campaigns").blockKey);
  const [renameVariantPending, setRenameVariantPending] = useState(false);
  const debounceRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const pendingSectionSaveRef = useRef<{
    sectionIndex: number;
    sectionVariantIndex: number;
    write: () => void;
  } | null>(null);
  const ruleDebounceRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const sectionRuleDebounceRef = useRef<ReturnType<typeof setTimeout> | null>(
    null,
  );
  // Accumulates pending page header field changes to avoid losing edits
  const pendingPageFieldsRef = useRef<Record<string, string>>({});
  // What the open section form's edits are relative to (see trackFormChange).
  const formBaseRef = useRef<FormBase | null>(null);
  // A section form sends one save at a time: the next is built once the one
  // on the wire has landed or been refused, so it starts from what is stored
  // rather than from a copy that may never land (see scheduleAutoSave).
  const formSaveInFlightRef = useRef(false);
  // A refused save waiting out its backoff before it is retried: the form's
  // next saves wait behind it, as behind a save on the wire.
  const formSaveRetryPendingRef = useRef(false);
  const waitingFormSavesRef = useRef(new Map<string, () => void>());
  // The open form re-reads the stored section once the user leaves it: a
  // change it can't show under their cursor (see reloadStaleForm).
  const formRefreshOnLeaveRef = useRef(false);
  // Saves waiting for the user to choose between their version and someone
  // else's (FormConflictDialog), first one shown. Mirrors `formConflicts`
  // for the timers.
  const formConflictsRef = useRef<PendingFormConflict[]>([]);
  // Forms whose choice was applied and not yet saved: asked again, their
  // version changed again meanwhile.
  const choiceAppliedRef = useRef(new WeakSet<FormBase>());

  // A discard of the block an armed autosave would write drops that autosave
  // (content-sync.ts): fired after the discard, it would bring the discarded
  // edit back. The open page and the section's saved block are what this
  // form's timers write; any of them discarded drops them all.
  useContentDiscardListener(orgSlug, virtualMcpId, (keys) => {
    const { activePageKey, rawSections, parsedSections, selectedSectionIndex } =
      latestRef.current;
    const targets = new Set<string>();
    if (activePageKey) targets.add(activePageKey);
    for (const index of [
      pendingSectionSaveRef.current?.sectionIndex,
      selectedSectionIndex,
    ]) {
      const raw = index == null ? undefined : rawSections[index];
      const parsed = index == null ? undefined : parsedSections[index];
      const saved =
        raw && parsed?.isSavedBlock ? savedBlockKey(raw, parsed) : null;
      if (saved) targets.add(saved);
    }
    if (![...targets].some((key) => keys.has(key))) return;
    for (const timer of [
      debounceRef,
      ruleDebounceRef,
      sectionRuleDebounceRef,
    ]) {
      if (timer.current) clearTimeout(timer.current);
      timer.current = null;
    }
    pendingSectionSaveRef.current = null;
    waitingFormSavesRef.current.clear();
    if (activePageKey && keys.has(activePageKey)) {
      pendingPageFieldsRef.current = {};
    }
  });

  // Keep a ref to the latest render-scope values so debounced callbacks
  // always read fresh data instead of a stale closure.
  const latestRef = useRef<{
    rawSections: RawSection[];
    parsedSections: ParsedSection[];
    decofile: Record<string, unknown>;
    activePageKey: string | null;
    pageVariants: PageVariant[];
    variantIndex: number;
    sectionVariantIndex: number;
    selectedSectionIndex: number | null;
  }>({
    rawSections: [],
    parsedSections: [],
    decofile: {} as Record<string, unknown>,
    activePageKey: null,
    pageVariants: [],
    variantIndex: 0,
    sectionVariantIndex: 0,
    selectedSectionIndex: null,
  });

  // A request to re-seed the open form from the stored section (see reloadStaleForm).
  const [formReloadRequest, setFormReloadRequest] = useState(0);
  const [formReloadHandled, setFormReloadHandled] = useState(0);
  // Who made the change the dialog shows (hosted v8 drafts only): read
  // again when theirs changes.
  const hostedConflictDraft = conflictAuthorDraft(contentBackend, {
    orgSlug,
    virtualMcpId,
    branch,
  });
  // Their version is tagged as the block the save writes, whole, as the
  // refusal recorded who changed it: the dialog's values are only the
  // section's.
  const conflictAuthor = useConflictAuthor(
    hostedConflictDraft,
    formConflicts[0]?.blockKey ?? null,
    heldBlockTag(decofile, formConflicts[0]?.blockKey ?? null),
  );

  // Declared above the early returns below: a hook after a conditional return
  // is skipped on the loading render, so the next render calls one more hook
  // than the last and React throws "Rendered more hooks than during the
  // previous render". Its guard stays down with the values it compares.
  const [prevPageVariantSeedKey, setPrevPageVariantSeedKey] = useState<
    string | null
  >(null);
  // Whether each dated variant is running, refreshed as time passes. The tick
  // can predate this mount when nothing else listened to it.
  const [mountedAt] = useState(() => Date.now());
  const clockNow = Math.max(useClockTick(), mountedAt);
  // Bumped by a content change this form didn't make (content-sync.ts).
  const contentEpoch = useContentSyncState(orgSlug, virtualMcpId).epoch;
  const [seenContentEpoch, setSeenContentEpoch] = useState(contentEpoch);

  // Hosted v8: the site's SEO block is loaded while the page's SEO is open.
  useEnsureSiteSeoBlocks(
    editingSeo ? { orgSlug, virtualMcpId, branch } : null,
    decofile ?? undefined,
    meta ?? undefined,
  );

  // Hosted v8: the decofile holds only the index's stubs until a view loads
  // the bodies it opens. The open page (or global block) and the blocks it
  // references directly are loaded here, so every way into the editor (the
  // site editor's panel as well as the content browser) shows its sections.
  const hostedOpenKey =
    activeGlobalBlockKey ??
    (decofile && meta
      ? (findPageForPath(
          extractPages(decofile, meta),
          currentPath,
          activePageBlockKey,
        )?.key ?? null)
      : null);
  const hostedOpenLoad = useEnsureDecofileBlocks(
    { orgSlug, virtualMcpId, branch },
    hostedOpenKey ? [hostedOpenKey] : [],
    { withRefs: true },
  );
  // Hosted v8: the rule picker loads the tests and campaigns blocks when it
  // first opens (they stay loaded, and follow the index, from then on), so
  // it lists the names that exist and never offers one of them as new.
  const [namedRuleBlocksWanted, setNamedRuleBlocksWanted] = useState(false);
  const namedRuleBlocksLoad = useEnsureDecofileBlocks(
    { orgSlug, virtualMcpId, branch },
    namedRuleBlocksWanted ? NAMED_RULE_BLOCKS : [],
  );
  const namedRuleLoad: NamedRuleBlocksLoad = {
    ready:
      !(contentBackend.kind === "protocol" && contentBackend.hosted) ||
      (namedRuleBlocksWanted && namedRuleBlocksLoad.ready),
    failed: namedRuleBlocksLoad.failed,
    retry: namedRuleBlocksLoad.retry,
    request: () => setNamedRuleBlocksWanted(true),
  };

  if (hostedOpenLoad.failed) {
    return (
      <div className="h-full w-full flex flex-col items-center justify-center gap-3 p-6 text-center text-sm text-muted-foreground">
        <p>{t("sectionsEditor.hosted.blockLoadFailed")}</p>
        <p>{t("sectionsEditor.hosted.blockLoadFailedHint")}</p>
        <Button variant="outline" size="sm" onClick={hostedOpenLoad.retry}>
          {t("sectionsEditor.namedRules.tryAgain")}
        </Button>
      </div>
    );
  }

  if (
    !previewReady ||
    decofileLoading ||
    metaLoading ||
    !hostedOpenLoad.ready
  ) {
    return (
      <div className="h-full w-full flex items-center justify-center">
        <Spinner className="size-5 text-muted-foreground" />
      </div>
    );
  }

  if (!decofile || !meta) {
    return (
      <div className="h-full w-full flex items-center justify-center text-sm text-muted-foreground">
        {t("sectionsEditor.sectionsEditor.couldNotLoadSiteData")}
      </div>
    );
  }

  const pages = extractPages(decofile, meta);
  const isGlobalBlockMode = !!activeGlobalBlockKey;
  const activePage = isGlobalBlockMode
    ? null
    : findPageForPath(pages, currentPath, activePageBlockKey);
  const activePageKey = isGlobalBlockMode
    ? activeGlobalBlockKey
    : (activePage?.key ?? null);
  const globalBlockData =
    isGlobalBlockMode && activeGlobalBlockKey
      ? (decofile[activeGlobalBlockKey] as Record<string, unknown> | undefined)
      : undefined;
  const globalBlockName =
    isGlobalBlockMode && activeGlobalBlockKey && globalBlockData
      ? globalSectionLabel(activeGlobalBlockKey, globalBlockData)
      : isGlobalBlockMode && activeGlobalBlockKey
        ? activeGlobalBlockKey
        : "";

  const pageData =
    !isGlobalBlockMode && activePageKey && decofile[activePageKey]
      ? (decofile[activePageKey] as Record<string, unknown>)
      : null;

  // SEO computed values — only while inline SEO is open
  const inlineSeoResolved =
    editingSeo && decofile && meta && activePageKey && activePage
      ? resolveSeoTarget(
          decofile,
          {
            kind: "page",
            pageKey: activePageKey,
            pageName: String(activePage.name ?? ""),
            path: String(activePage.path ?? ""),
          },
          meta,
        )
      : null;
  const savedRawSeo = editingSeo ? pageData?.seo : undefined;
  const displayRawSeo =
    seoRawOverride !== undefined ? seoRawOverride : savedRawSeo;
  const innerFromSaved = editingSeo
    ? unwrapSeoConfig(displayRawSeo)
    : undefined;
  const seoTypeOptions = inlineSeoResolved?.seoTypeOptions ?? [];
  const defaultResolveType =
    editingSeo && meta ? defaultPageSeoResolveType(meta) : "";
  const effectiveInner = (seoFormValue ?? innerFromSaved ?? {}) as Record<
    string,
    unknown
  >;
  const activeSeoType =
    editingSeo && inlineSeoResolved
      ? activeSeoResolveType(effectiveInner, inlineSeoResolved)
      : null;
  const seoSchema =
    editingSeo && activeSeoType && isSeoEnabled(displayRawSeo)
      ? cachedResolveSchema(activeSeoType, meta)
      : null;
  const siteDefaultSeo = editingSeo
    ? findSiteSeoEntry(decofile, meta)?.seoData
    : undefined;

  const pageVariants = isGlobalBlockMode
    ? [
        {
          label: "Default",
          sections: [{ __resolveType: activeGlobalBlockKey! } as RawSection],
        },
      ]
    : parsePageVariantsForEditor(
        pageData?.sections,
        decofile ?? {},
        protocolProject,
      );
  const hasMultipleVariants = pageVariants.length > 1;
  const safeVariantIndex = Math.min(
    activeVariantIndex,
    pageVariants.length - 1,
  );
  const activeVariant = pageVariants[safeVariantIndex];
  const rawSections: RawSection[] = activeVariant?.sections ?? [];
  const parsedSections = parseSections(rawSections, decofile, protocolProject);
  // Page is page-level multivariate when `sections` is a multivariate wrapper.
  const pageIsMultivariate =
    !isGlobalBlockMode &&
    isMultivariateArrayWrapper(pageData?.sections, protocolProject);

  // Global blocks open directly into the section form (single saved block).
  if (
    isGlobalBlockMode &&
    activeGlobalBlockKey &&
    prevAutoGlobalKey !== activeGlobalBlockKey
  ) {
    setPrevAutoGlobalKey(activeGlobalBlockKey);
    const rawSection = rawSections[0];
    const parsed = parsedSections[0];
    if (rawSection && parsed) {
      setSelectedSectionIndex(0);
      setActiveSectionVariantIndex(0);
      setFieldBreadcrumbs([]);
      const unwrapped = unwrapSection(
        rawSection,
        parsed,
        decofile,
        protocolProject,
      );
      if (unwrapped) {
        setFormValue(unwrapped.data);
        setActiveResolveType(unwrapped.resolveType);
        setSectionRuleResolveType(null);
        setSectionRuleFormValue(null);
      }
    }
  }
  if (!isGlobalBlockMode && prevAutoGlobalKey !== null) {
    setPrevAutoGlobalKey(null);
  }

  // Sync ref so debounced callbacks always see the latest values.
  // oxlint-disable-next-line ban-ref-current-assignment/ban-ref-current-assignment -- ref is only read in setTimeout callbacks, not during render
  latestRef.current = {
    rawSections,
    parsedSections,
    decofile: decofile ?? ({} as Record<string, unknown>),
    activePageKey,
    pageVariants,
    variantIndex: safeVariantIndex,
    sectionVariantIndex: activeSectionVariantIndex,
    selectedSectionIndex,
  };

  // Force the preview iframe to render the selected variant via the deco
  // runtime's `x-deco-matchers-override`. `null` clears any prior override.
  const currentPageVariantInfo = (): PageVariantInfo => ({
    multivariate: pageIsMultivariate,
    index: safeVariantIndex,
    variants: pageVariants.map((v) => ({ rule: v.rule })),
    // v8's `multivariate` keeps each page variant's sections in a `lazy` block.
    lazyValues:
      protocolProject &&
      pageIsMultivariate &&
      isLazyWrapper(
        (
          (pageData?.sections as Record<string, unknown> | undefined)
            ?.variants as Array<{ value?: unknown }> | undefined
        )?.[safeVariantIndex]?.value,
      ),
  });

  // Force the preview to render a specific *page* variant. Pass the target
  // index/variants explicitly so callers can drive the override before the
  // render-scope `safeVariantIndex` reflects a pending state change.
  const emitPageVariantOverride = (
    variants: Array<{ rule?: Record<string, unknown> }>,
    index: number,
  ) => {
    if (!onVariantPreviewOverride) return;
    if (!activePageKey || !pageIsMultivariate || variants.length <= 1) {
      onVariantPreviewOverride(null);
      return;
    }
    const page = { multivariate: true, index, variants };
    const params = protocolProject
      ? buildPageForcedVariants(activePageKey, page)
      : buildPageVariantOverrideParams(activePageKey, page, decofile, meta);
    onVariantPreviewOverride(params.length > 0 ? params : null);
  };

  const namedRuleValues = readNamedRuleValues(decofile);
  const effectivePageRules = pageVariants.map((variant) =>
    resolveEffectiveMatcherRule(variant.rule, decofile, meta),
  );
  const pageVariantSchedules = effectivePageRules.map((rule, index) =>
    variantSchedule(
      rule,
      namedRuleValues,
      protocolProject,
      clockNow,
      getSavedMatcherBlockKey(pageVariants[index]?.rule, decofile, meta),
    ),
  );
  // A campaign's dates and a test's share live in the site's campaigns and
  // experiments blocks, which a hosted site loads on demand.
  const pageNamesNamedRules =
    protocolProject &&
    hasMultipleVariants &&
    effectivePageRules.some(
      (rule) =>
        rule?.__resolveType === "campaign" ||
        rule?.__resolveType === "experiment",
    );
  if (pageNamesNamedRules && !namedRuleBlocksWanted) {
    setNamedRuleBlocksWanted(true);
  }

  // A page opens on the variant visitors see now when that is a running
  // campaign; its first variant is often one that has ended. Not in the
  // render that resets the previous page's state: it still reads that page's.
  let openVariantIndex = safeVariantIndex;
  // A preview click-through opens a section of the variant already shown.
  const externalSelectionPending =
    externalSelection !== undefined &&
    (externalSelection?.seq ?? null) !== prevExternalSeq;
  if (
    !pageChanged &&
    activePageKey &&
    scheduleOpenedPageKey !== activePageKey &&
    (!pageNamesNamedRules || namedRuleLoad.ready || namedRuleLoad.failed) &&
    !externalSelectionPending
  ) {
    setScheduleOpenedPageKey(activePageKey);
    const liveIndex = hasMultipleVariants
      ? liveScheduledVariantIndex(pageVariantSchedules)
      : null;
    // Not over a variant or section the user opened while campaigns loaded.
    if (
      liveIndex !== null &&
      safeVariantIndex === 0 &&
      selectedSectionIndex === null
    ) {
      openVariantIndex = liveIndex;
      setActiveVariantIndex(liveIndex);
      setRuleResolveType(null);
      setRuleFormValue(null);
      // The preview may have been seeded before the campaigns loaded.
      const variantRules = pageVariants.map((v) => ({ rule: v.rule }));
      queueMicrotask(() => emitPageVariantOverride(variantRules, liveIndex));
    }
  }

  // Seed the override on page load so the iframe opens on the selected variant.
  const pageVariantSeedKey =
    onVariantPreviewOverride &&
    activePageKey &&
    pageIsMultivariate &&
    hasMultipleVariants &&
    !decofileLoading &&
    !metaLoading
      ? activePageKey
      : null;
  if (pageVariantSeedKey !== prevPageVariantSeedKey) {
    setPrevPageVariantSeedKey(pageVariantSeedKey);
    if (pageVariantSeedKey) {
      const seedVariants = pageVariants.map((v) => ({ rule: v.rule }));
      const seedIndex = openVariantIndex;
      queueMicrotask(() => emitPageVariantOverride(seedVariants, seedIndex));
    }
  }

  const syncVariantPreviewOverride = (
    mvObj: Record<string, unknown> | null,
    sectionIndex: number,
    variantIndex: number,
  ) => {
    if (!onVariantPreviewOverride) return;
    if (!activePageKey) {
      onVariantPreviewOverride(null);
      return;
    }
    const pageInfo = currentPageVariantInfo();
    const pageParams = protocolProject
      ? buildPageForcedVariants(activePageKey, pageInfo)
      : buildPageVariantOverrideParams(activePageKey, pageInfo, decofile, meta);
    if (!mvObj || sectionIndex < 0) {
      onVariantPreviewOverride(pageParams.length > 0 ? pageParams : null);
      return;
    }
    const section = {
      pageKey: activePageKey,
      page: pageInfo,
      sectionIndex,
      sectionLazy: parsedSections[sectionIndex]?.isLazy ?? false,
      mvObj,
      selectedVariantIndex: variantIndex,
    };
    const sectionParams = protocolProject
      ? buildSectionForcedVariants(section)
      : buildSectionVariantOverrideParams({ ...section, decofile, meta });
    const params = protocolProject
      ? combineForcedVariants(pageParams, sectionParams)
      : [...pageParams, ...sectionParams];
    onVariantPreviewOverride(params.length > 0 ? params : null);
  };

  const applySectionVariant = (
    rawSection: RawSection,
    parsed: ParsedSection,
    variantIndex: number,
    sectionIndex: number = selectedSectionIndex ?? -1,
    // Only force the preview to this variant on an explicit variant-row click.
    // Merely entering/auto-selecting a section must not re-navigate the iframe.
    syncPreview = false,
  ) => {
    const mvObj = getMultivariateSectionObject(rawSection, parsed);
    if (!mvObj) {
      setFormValue(null);
      setActiveResolveType(null);
      setSectionRuleResolveType(null);
      setSectionRuleFormValue(null);
      if (syncPreview)
        syncVariantPreviewOverride(null, sectionIndex, variantIndex);
      return;
    }

    const variants = parseSectionFlagVariants(mvObj, formatMatcher);
    const variant = variants[variantIndex];
    if (!variant) {
      setFormValue(null);
      setActiveResolveType(null);
      setSectionRuleResolveType(null);
      setSectionRuleFormValue(null);
      if (syncPreview)
        syncVariantPreviewOverride(null, sectionIndex, variantIndex);
      return;
    }

    const unwrapped = unwrapVariantSectionValue(variant.value, decofile);
    setFormValue(unwrapped?.data ?? null);
    setActiveResolveType(unwrapped?.resolveType ?? null);

    const { resolveType, formValue } = readMatcherRuleFormState(
      variant.rule,
      decofile,
      meta ?? undefined,
    );
    setSectionRuleResolveType(resolveType);
    setSectionRuleFormValue(formValue);
    if (syncPreview)
      syncVariantPreviewOverride(mvObj, sectionIndex, variantIndex);
  };

  const selectPageVariant = (index: number) => {
    setRenameVariantIndex(null);
    setActiveVariantIndex(index);
    setSelectedSectionIndex(null);
    setFormValue(null);
    setActiveResolveType(null);
    setFieldBreadcrumbs([]);
    const variantRule = pageVariants[index]?.rule;
    const { resolveType, formValue } = readMatcherRuleFormState(
      variantRule,
      decofile ?? {},
      meta ?? undefined,
    );
    setRuleResolveType(resolveType);
    setRuleFormValue(formValue);
    emitPageVariantOverride(
      pageVariants.map((v) => ({ rule: v.rule })),
      index,
    );
  };

  /**
   * Opens section `sectionIndex` of the current page variant on its variant
   * `variantIndex` (the first when it has no such variant). `false` when the
   * section isn't there.
   */
  const openSectionAt = (sectionIndex: number, variantIndex: number) => {
    const rawSection = rawSections[sectionIndex];
    const parsed = parsedSections[sectionIndex];
    if (!rawSection || !parsed) return false;
    const variantCount = parsed.isMultivariate
      ? ((
          getMultivariateSectionObject(rawSection, parsed)?.variants as
            | unknown[]
            | undefined
        )?.length ?? 0)
      : 0;
    const variant = variantIndex < variantCount ? variantIndex : 0;
    setSelectedSectionIndex(sectionIndex);
    setActiveSectionVariantIndex(variant);
    setFieldBreadcrumbs([]);
    setFormResetKey((key) => key + 1);
    if (parsed.isMultivariate) {
      applySectionVariant(rawSection, parsed, variant, sectionIndex);
    } else {
      const unwrapped = unwrapSection(
        rawSection,
        parsed,
        decofile,
        protocolProject,
      );
      if (!unwrapped) {
        setFormValue(null);
        setActiveResolveType(null);
      } else {
        setFormValue(unwrapped.data);
        setActiveResolveType(unwrapped.resolveType);
      }
      setSectionRuleResolveType(null);
      setSectionRuleFormValue(null);
    }
    return true;
  };

  // Auto-select on preview click-through, keyed on `seq` so repeat clicks count.
  const externalSelectedIndex = externalSelection?.index;
  if (
    externalSelection !== undefined &&
    (externalSelection?.seq ?? null) !== prevExternalSeq
  ) {
    setPrevExternalSeq(externalSelection?.seq ?? null);
    if (typeof externalSelectedIndex === "number") {
      openSectionAt(externalSelectedIndex, 0);
    }
  }

  // A discard, a publish or someone else's change rewrote the content: the
  // open form re-reads its block, or its next autosave would send the old
  // values back. Not while its own save is pending: that save is newer.
  if (contentEpoch !== seenContentEpoch) {
    setSeenContentEpoch(contentEpoch);
    const ownSavePending =
      // oxlint-disable-next-line ban-ref-current-assignment/ban-ref-current-assignment -- read once per content change: is an autosave timer armed
      debounceRef.current !== null ||
      // oxlint-disable-next-line ban-ref-current-assignment/ban-ref-current-assignment -- same, a form save waiting for the one on the wire
      waitingFormSavesRef.current.size > 0 ||
      // oxlint-disable-next-line ban-ref-current-assignment/ban-ref-current-assignment -- same, the section rule's timer
      sectionRuleDebounceRef.current !== null ||
      // oxlint-disable-next-line ban-ref-current-assignment/ban-ref-current-assignment -- same, the page rule's timer
      ruleDebounceRef.current !== null ||
      saveBlock.isPending ||
      referencedBlockSave.isPending ||
      pageBlockSave.isPending ||
      // The form's edits wait for the user's choice between two versions.
      formConflicts.length > 0;
    // Not under the user's cursor either: their next keystrokes would land
    // after the new text. Their saves merge onto the stored section, and the
    // form re-reads it once they leave it.
    const userInForm =
      selectedSectionIndex !== null &&
      // oxlint-disable-next-line ban-ref-current-assignment/ban-ref-current-assignment -- read once per content change: is focus in the form
      focusInside(fieldScrollRef.current, document.activeElement);
    if (!ownSavePending && userInForm) {
      // oxlint-disable-next-line ban-ref-current-assignment/ban-ref-current-assignment -- marks the re-read for when the user leaves the form
      formRefreshOnLeaveRef.current = true;
    }
    if (!ownSavePending && !userInForm && selectedSectionIndex !== null) {
      const rawSection = rawSections[selectedSectionIndex];
      const parsed = parsedSections[selectedSectionIndex];
      setFieldBreadcrumbs([]);
      remountOpenForm();
      if (!rawSection || !parsed) {
        setSelectedSectionIndex(null);
        setFormValue(null);
        setActiveResolveType(null);
      } else if (parsed.isMultivariate) {
        applySectionVariant(
          rawSection,
          parsed,
          activeSectionVariantIndex,
          selectedSectionIndex,
        );
      } else {
        const unwrapped = unwrapSection(
          rawSection,
          parsed,
          decofile,
          protocolProject,
        );
        setFormValue(unwrapped?.data ?? null);
        setActiveResolveType(unwrapped?.resolveType ?? null);
      }
    }
    if (!ownSavePending && editingSeo) {
      setSeoFormValue(null);
      setSeoRawOverride(undefined);
      setSeoFormResetKey((key) => key + 1);
    }
  }

  // A save refused as stale (or a section replaced under the form) asks for
  // the form to start over from the stored section (see reloadStaleForm).
  if (formReloadRequest !== formReloadHandled) {
    setFormReloadHandled(formReloadRequest);
    const rawSection =
      selectedSectionIndex !== null ? rawSections[selectedSectionIndex] : null;
    const parsed =
      selectedSectionIndex !== null
        ? parsedSections[selectedSectionIndex]
        : null;
    if (rawSection && parsed && selectedSectionIndex !== null) {
      setFieldBreadcrumbs([]);
      remountOpenForm();
      if (parsed.isMultivariate) {
        applySectionVariant(
          rawSection,
          parsed,
          activeSectionVariantIndex,
          selectedSectionIndex,
        );
      } else {
        const unwrapped = unwrapSection(
          rawSection,
          parsed,
          decofile,
          protocolProject,
        );
        setFormValue(unwrapped?.data ?? null);
        setActiveResolveType(unwrapped?.resolveType ?? null);
      }
    }
  }

  // Their version changed again while the user's choice waits (the editor
  // read a newer copy, polled while the dialog is open): the dialog shows
  // that one, keeping the choices that still apply. Nothing is written until
  // they apply.
  const waitingChoice = formConflicts[0];
  if (waitingChoice) {
    const { formBase: waitingBase, target: waitingTarget } = waitingChoice;
    const at = sectionsAtTarget(decofile, waitingTarget, protocolProject);
    const index = waitingBase.sectionIndex;
    const nowStored =
      at.rawSections.length === waitingBase.sectionCount
        ? sectionFormSource(
            at.rawSections[index],
            at.parsedSections[index],
            waitingTarget.sectionVariantIndex,
            decofile,
            protocolProject,
          )
        : null;
    const refreshed = refreshWaitingChoice(waitingChoice, nowStored, (stored) =>
      isOwnVersion(waitingBase, stored),
    );
    if (refreshed) {
      const updated: PendingFormConflict = {
        ...waitingChoice,
        ...refreshed,
        changedAgain: true,
      };
      const next = [updated, ...formConflicts.slice(1)];
      // oxlint-disable-next-line ban-ref-current-assignment/ban-ref-current-assignment -- mirrors the state set below for the save timers
      formConflictsRef.current = next;
      setFormConflictsState(next);
    }
  }

  const sandbox = {
    orgSlug,
    virtualMcpId,
    branch,
    threadId,
    previewUrl: protocolProject ? undefined : (previewUrl ?? undefined),
    siteSlug: agentSiteSlug,
  };

  const activeSchema =
    activeResolveType && meta
      ? cachedResolveSchema(activeResolveType, meta)
      : null;

  // Content link: open its section once the page's sections are read, then
  // drill to its field once that section's form has a schema and a value.
  const consumeDeepLink = () => setPendingDeepLink(null);
  if (pendingDeepLink && pendingDeepLink.opened === undefined) {
    if (isGlobalBlockMode && pendingDeepLink.field) {
      setPendingDeepLink({ field: pendingDeepLink.field, opened: 0 });
    } else if (isGlobalBlockMode || pendingDeepLink.section === undefined) {
      consumeDeepLink();
    } else if (parsedSections.length > 0) {
      const section = pendingDeepLink.section;
      if (openSectionAt(section, 0) && pendingDeepLink.field) {
        setPendingDeepLink({ field: pendingDeepLink.field, opened: section });
      } else {
        consumeDeepLink();
      }
    }
  } else if (
    pendingDeepLink?.field &&
    selectedSectionIndex !== null &&
    selectedSectionIndex !== pendingDeepLink.opened
  ) {
    // Someone opened another section before the linked one's form was ready.
    consumeDeepLink();
  } else if (
    pendingDeepLink?.field &&
    selectedSectionIndex !== null &&
    activeSchema &&
    formValue
  ) {
    const field = pendingDeepLink.field;
    const target = fieldDeepLinkTarget(field, activeSchema, formValue, meta);
    const formKey = formResetKey + 1;
    consumeDeepLink();
    setFieldBreadcrumbs(target.crumbs);
    // The link's groups open through the form's own store, so they stay
    // open across re-reads like the ones the user opens.
    setFormExpansion({
      resetKey: formKey,
      open: new Set(target.expandedPaths),
    });
    setFormResetKey(formKey);
    revealField(
      () =>
        fieldScrollRef.current?.querySelector<HTMLElement>(
          "[data-section-form]",
        ) ?? null,
      field,
    );
  }

  // Links to what is open: a page's section (on the page's and the section's
  // first variant, which is what a link opens) or a global block.
  const linkedBlock = !contentLink
    ? null
    : isGlobalBlockMode
      ? { contentCollection: "sections", contentItem: activeGlobalBlockKey }
      : activePageKey && safeVariantIndex === 0
        ? { contentPageId: activePageKey }
        : null;
  const sectionLink =
    contentLink && linkedBlock && !isGlobalBlockMode
      ? (index: number) =>
          contentLink({ ...linkedBlock, contentSection: index })
      : null;
  const fieldLink =
    contentLink &&
    linkedBlock &&
    selectedSectionIndex !== null &&
    activeSectionVariantIndex === 0
      ? (path: string) =>
          contentLink({
            ...linkedBlock,
            ...(isGlobalBlockMode
              ? {}
              : { contentSection: selectedSectionIndex }),
            contentField: path,
          })
      : null;

  const savePageSections = (
    updatedSections: RawSection[],
    options?: {
      onSuccess?: () => void;
      onError?: () => void;
      /** Created in the same save (a duplicated variant's own campaign). */
      campaign?: NamedRulePick | null;
    },
  ) => {
    if (!activePageKey) return;
    // Cancel pending field/rule autosave timers — they capture a section index
    // at schedule time and write into `rawSections[index]` (read fresh via
    // latestRef) when they fire. Restructuring the array here (delete,
    // duplicate, reorder, hide/show, ...) shifts what's at that index, so a
    // still-pending timer would land its stale write on the wrong section.
    if (debounceRef.current) {
      clearTimeout(debounceRef.current);
      debounceRef.current = null;
    }
    waitingFormSavesRef.current.clear();
    if (sectionRuleDebounceRef.current) {
      clearTimeout(sectionRuleDebounceRef.current);
      sectionRuleDebounceRef.current = null;
    }
    // Cancel a pending page-variant rule autosave too — it rebuilds the whole
    // page's `sections` from a `decofile` snapshot read at fire time, which
    // may still predate this save's result, so a stale timer would revert
    // the restructuring committed here.
    if (ruleDebounceRef.current) {
      clearTimeout(ruleDebounceRef.current);
      ruleDebounceRef.current = null;
    }
    const fullPageData = buildPageDataWithSections(
      decofile,
      activePageKey,
      updatedSections,
      safeVariantIndex,
      pageVariants,
    );
    if (options?.campaign) {
      void saveNamedRulePick(options.campaign, decofile, () => ({
        blockKey: activePageKey,
        data: fullPageData,
      })).then((saved) => {
        if (saved) options.onSuccess?.() ?? onSaved?.();
      });
      return;
    }
    saveBlock.mutate(
      { blockKey: activePageKey, data: fullPageData },
      {
        onSuccess: () => options?.onSuccess?.() ?? onSaved?.(),
        onError: (err) => {
          options?.onError?.();
          saveBlock.reportError(err);
        },
      },
    );
  };

  const clearSectionEditing = () => {
    onFocusedBlockChange?.(null);
    setSelectedSectionIndex(null);
    setManagingSectionVariants(false);
    setFormValue(null);
    setActiveResolveType(null);
    setActiveSectionVariantIndex(0);
    setSectionRuleFormValue(null);
    setSectionRuleResolveType(null);
    setFieldBreadcrumbs([]);
    setFormResetKey((key) => key + 1);
  };

  /** Focus is in the open form: the user is typing or about to. */
  const editingForm = () =>
    focusInside(fieldScrollRef.current, document.activeElement);

  /**
   * Last resort when a save keeps colliding with newer stored content: drop
   * the pending edit and re-seed the form from the stored section, rather
   * than write the form's older copy over it.
   */
  const reloadStaleForm = (
    message: string = t("sectionsEditor.sectionsEditor.blockChangedElsewhere"),
  ) => {
    if (debounceRef.current) {
      clearTimeout(debounceRef.current);
      debounceRef.current = null;
    }
    waitingFormSavesRef.current.clear();
    pendingSectionSaveRef.current = null;
    toast.error(message, { id: STALE_FORM_TOAST });
    if (editingForm()) {
      formRefreshOnLeaveRef.current = true;
      return;
    }
    setFormReloadRequest((n) => n + 1);
  };

  /**
   * Re-read the stored section into the form, when one waits for the user to
   * leave it (see reloadStaleForm): once they have and the form's own saves
   * have settled, so it shows what those saves stored.
   */
  const refreshFormIfLeft = () => {
    if (!formRefreshOnLeaveRef.current || editingForm()) return;
    // Not while the form's edits wait for the user's choice.
    if (formConflictsRef.current.length > 0) return;
    if (
      debounceRef.current !== null ||
      formSaveInFlightRef.current ||
      formSaveRetryPendingRef.current ||
      waitingFormSavesRef.current.size > 0
    ) {
      return;
    }
    formRefreshOnLeaveRef.current = false;
    setFormReloadRequest((n) => n + 1);
  };

  /** Focus left an element of the form: maybe it left the form. */
  const handleFormBlur = () => {
    if (!formRefreshOnLeaveRef.current) return;
    // Focus has moved by the next task; within the form, it stays put.
    setTimeout(refreshFormIfLeft, 0);
  };

  /**
   * Studio's hosted v8 draft: a form save's guard is the version of the copy
   * it was built on (formSaveGuard), never the index's.
   */
  const hostedDraft =
    contentBackend.kind === "protocol" && contentBackend.source === "github";

  /** A block's content-protocol version in the cache (v8 saves' `ifMatch`). */
  const protocolVersionOf = (blockKey: string) =>
    protocolBlockVersion(
      queryClient,
      decofileCacheKey,
      blockKey,
      contentBackend.kind === "protocol" ? contentBackend : null,
    );

  /** Run the form saves that waited for the one on the wire, after `delay`. */
  const runWaitingFormSaves = (delay: number) => {
    if (waitingFormSavesRef.current.size === 0) return;
    setTimeout(() => {
      // A save sent meanwhile runs them when it settles.
      if (formSaveInFlightRef.current || formSaveRetryPendingRef.current) {
        return;
      }
      const waiting = [...waitingFormSavesRef.current.values()];
      waitingFormSavesRef.current.clear();
      for (const write of waiting) write();
    }, delay);
  };

  /** Where a save of the open form's section goes (see FormSaveTarget). */
  const openFormTarget = (sectionIndex: number): FormSaveTarget => {
    const { activePageKey, variantIndex, sectionVariantIndex } =
      latestRef.current;
    const tracked = formBaseRef.current;
    return {
      formBase:
        tracked?.sectionIndex === sectionIndex &&
        tracked.variantIndex === sectionVariantIndex
          ? tracked
          : null,
      pageKey: activePageKey,
      global: isGlobalBlockMode,
      pageVariantIndex: variantIndex,
      sectionVariantIndex,
      schema: activeSchema,
    };
  };

  const setFormConflicts = (next: PendingFormConflict[]) => {
    formConflictsRef.current = next;
    setFormConflictsState(next);
  };

  /**
   * A form's save found the user and someone else changed the same values:
   * ask them (one dialog, the first waiting choice). Asked again for the same
   * form, the dialog shows the new versions and keeps the choices that still
   * apply.
   */
  const waitForChoice = (conflict: PendingFormConflict) => {
    const list = formConflictsRef.current;
    const i = list.findIndex((item) => item.formBase === conflict.formBase);
    const previous = i >= 0 ? list[i] : undefined;
    const next = previous
      ? list.with(i, {
          ...conflict,
          choices: carryConflictChoices(
            previous.plan,
            previous.choices,
            conflict.plan,
          ),
          fresh: markTheirsChanged(
            previous.plan,
            conflict.plan,
            previous.fresh,
          ),
          changedAgain:
            previous.changedAgain ||
            canonicalBlockJson(previous.plan.theirs) !==
              canonicalBlockJson(conflict.plan.theirs),
        })
      : [
          ...list,
          {
            ...conflict,
            changedAgain: choiceAppliedRef.current.has(conflict.formBase),
          },
        ];
    setFormConflicts(next);
  };

  /**
   * True while `formBase` waits for the user's choice; `mine`, the form's
   * value now, becomes their version. When it no longer clashes with theirs
   * (they typed back what is stored), the choice is dropped and the save goes
   * ahead.
   */
  const waitsForChoice = (
    formBase: FormBase,
    mine: Record<string, unknown>,
  ): boolean => {
    const list = formConflictsRef.current;
    const i = list.findIndex((item) => item.formBase === formBase);
    const waiting = list[i];
    if (!waiting) return false;
    if (canonicalBlockJson(waiting.plan.mine) === canonicalBlockJson(mine)) {
      return true;
    }
    const plan = planFormConflict({ ...waiting.plan, mine });
    if (plan.pointers.length === 0) {
      const rest = list.filter((item) => item !== waiting);
      setFormConflicts(rest);
      return false;
    }
    setFormConflicts(
      list.with(i, {
        ...waiting,
        plan,
        choices: carryConflictChoices(waiting.plan, waiting.choices, plan),
      }),
    );
    return true;
  };

  /** The open form is on the section a waiting choice is about. */
  const formShowsTarget = (conflict: PendingFormConflict) => {
    const latest = latestRef.current;
    return (
      latest.selectedSectionIndex === conflict.formBase.sectionIndex &&
      latest.activePageKey === conflict.target.pageKey &&
      latest.variantIndex === conflict.target.pageVariantIndex &&
      latest.sectionVariantIndex === conflict.target.sectionVariantIndex
    );
  };

  /**
   * The first waiting choice with the form's latest value as the user's
   * version: what they typed since it was asked, saved or not yet. Drops the
   * form's armed and queued saves, which held older copies of that value.
   */
  const latestWaitingChoice = (): PendingFormConflict | null => {
    const first = formConflictsRef.current[0];
    if (!first) return null;
    const { formBase, target } = first;
    if (
      debounceRef.current &&
      pendingSectionSaveRef.current?.sectionIndex === formBase.sectionIndex &&
      pendingSectionSaveRef.current.sectionVariantIndex ===
        target.sectionVariantIndex
    ) {
      clearTimeout(debounceRef.current);
      debounceRef.current = null;
      pendingSectionSaveRef.current = null;
    }
    waitingFormSavesRef.current.delete(
      `${target.pageKey}:${formBase.sectionIndex}:${target.sectionVariantIndex}`,
    );
    const mine = formBase.emitted;
    if (
      mine &&
      typeof mine === "object" &&
      !waitsForChoice(formBase, mine as Record<string, unknown>)
    ) {
      // No clash left: the form's edit is saved like any other.
      scheduleAutoSave(
        mine as Record<string, unknown>,
        formBase.sectionIndex,
        0,
        target,
      );
    }
    return formConflictsRef.current[0] ?? null;
  };

  /**
   * The user chose: save their pick, value by value, over their version (the
   * stored section the dialog showed). The save expects that version; one
   * stored meanwhile refuses it, and the same choice is asked again with the
   * newer version.
   */
  const applyFormConflict = () => {
    const shown = formConflictsRef.current[0];
    const conflict = latestWaitingChoice();
    // Nothing left to choose (the user typed back what is stored): that save
    // went ahead on its own.
    if (!conflict || !shown || conflict.formBase !== shown.formBase) return;
    // What they typed just before the dialog opened clashes on another
    // value: the dialog now shows it, on "yours", for them to save.
    if (
      conflict.plan.pointers.some(
        (pointer) => !shown.plan.pointers.includes(pointer),
      )
    ) {
      return;
    }
    const resolved = resolveFormConflict(conflict.plan, conflict.choices);
    // Their version kept as it is (hosted v8): the one calm toast every
    // other reconcile window shows.
    if (
      contentBackend.kind === "protocol" &&
      contentBackend.source === "github" &&
      keptOnlyTheirs(conflict.plan, conflict.choices)
    ) {
      toastKeptTheirs(t, false);
    }
    setFormConflicts(formConflictsRef.current.slice(1));
    const { formBase, target } = conflict;
    formBase.base = conflict.plan.theirs;
    formBase.version = undefined;
    formBase.emitted = resolved;
    choiceAppliedRef.current.add(formBase);
    if (formBaseRef.current === formBase || formShowsTarget(conflict)) {
      formBaseRef.current = formBase;
      setFormValue(resolved);
      remountOpenForm();
    }
    scheduleAutoSave(resolved, formBase.sectionIndex, 0, target);
  };

  const setConflictChoices = (choices: ConflictChoices) => {
    const [first, ...rest] = formConflictsRef.current;
    if (first) setFormConflicts([{ ...first, choices }, ...rest]);
  };

  const scheduleAutoSave = (
    /** The form's value, or a getter read when the save runs (a retry). */
    nextInput: Record<string, unknown> | (() => Record<string, unknown>),
    sectionIndex: number,
    /** Saves already refused for building on an outdated copy. */
    conflicts = 0,
    /** Where it goes; by default the open form's section. */
    given?: FormSaveTarget,
    /** Run now, with no typing pause (a retry built on a copy in hand). */
    immediate = false,
  ) => {
    const target: FormSaveTarget = given ?? openFormTarget(sectionIndex);
    const targetSectionVariantIndex = target.sectionVariantIndex;
    const formBase = target.formBase;
    // v8: a choice waits for this section: nothing is saved until it is
    // made, and what the user types meanwhile is their version in the
    // dialog at once ("You (not saved yet)"), with no typing pause.
    const runNow =
      immediate ||
      formSaveChoice(
        formConflictsRef.current,
        formBase,
        target,
        sectionIndex,
        protocolProject,
      ).runNow;
    const pending = pendingSectionSaveRef.current;
    if (debounceRef.current) {
      clearTimeout(debounceRef.current);
      debounceRef.current = null;
      // Opening another section writes its defaults; flush the previous section's edit instead of dropping it.
      if (
        pending &&
        (pending.sectionIndex !== sectionIndex ||
          pending.sectionVariantIndex !== targetSectionVariantIndex)
      ) {
        pending.write();
      }
    }

    const waitingKey = `${target.pageKey}:${sectionIndex}:${targetSectionVariantIndex}`;
    const write = () => {
      // Built now, this save would assume the one on the wire lands; it runs
      // once that one settles instead (runWaitingFormSaves).
      if (formSaveInFlightRef.current || formSaveRetryPendingRef.current) {
        waitingFormSavesRef.current.set(waitingKey, write);
        return;
      }
      const nextValue =
        typeof nextInput === "function" ? nextInput() : nextInput;
      // The form waits for the user's choice between their version and
      // someone else's: nothing of it is saved until then, and what they
      // change meanwhile is part of their version.
      // v8: a save of a section whose choice waits, built from another
      // record of the form (queued before the re-read, or started again
      // since), waits for it too. v7: the form's own record only.
      const waitingBase = formSaveChoice(
        formConflictsRef.current,
        formBase,
        target,
        sectionIndex,
        protocolProject,
      ).base;
      if (waitingBase && waitsForChoice(waitingBase, nextValue)) return;
      const latestDecofile = latestRef.current.decofile;
      const {
        rawSections: latestRawSections,
        parsedSections: latestParsedSections,
        pageVariants: latestVariants,
        variantIndex: latestVariantIndex,
      } = sectionsAtTarget(latestDecofile, target, protocolProject);
      const latestPageKey = target.pageKey;
      const rawSection = latestRawSections[sectionIndex];
      if (!rawSection) return;
      const parsed = latestParsedSections[sectionIndex];
      if (!parsed) return;

      const startedFrom = formBase?.base;
      const stored = sectionFormSource(
        rawSection,
        parsed,
        targetSectionVariantIndex,
        latestDecofile,
        protocolProject,
      );
      // An older version this form saved itself, read back while the
      // provider still served the previous head, is not someone else's
      // change; the server's version check still guards the write.
      const movedOn =
        !!startedFrom &&
        !!stored &&
        formSourceMovedOn(startedFrom, stored) &&
        !(formBase && isOwnVersion(formBase, stored));
      if (movedOn && startedFrom && stored) {
        // A different kind of section now sits where the form points: its
        // edits can't be applied there, so start over from what is stored.
        if (sectionTypeChanged(startedFrom, stored)) {
          reloadStaleForm(
            t("sectionsEditor.sectionsEditor.sectionReplacedElsewhere"),
          );
          return;
        }
        // Sections were inserted or removed: follow the form's section to its
        // new position and save there, or start over when it can't be found.
        const movedTo = parsed.isSavedBlock
          ? "here"
          : findSectionMovedTo(
              startedFrom,
              latestRawSections.map((raw, j) =>
                sectionFormSource(
                  raw,
                  latestParsedSections[j],
                  targetSectionVariantIndex,
                  latestDecofile,
                  protocolProject,
                ),
              ),
              sectionIndex,
              formBase?.sectionCount ?? latestRawSections.length,
            );
        if (movedTo === "unknown") {
          reloadStaleForm(
            t("sectionsEditor.sectionsEditor.sectionReplacedElsewhere"),
          );
          return;
        }
        if (typeof movedTo === "number" && formBase) {
          formBase.sectionCount = latestRawSections.length;
          formBase.sectionIndex = movedTo;
          if (formBaseRef.current === formBase)
            setSelectedSectionIndex(movedTo);
          scheduleAutoSave(nextValue, movedTo, conflicts, target);
          return;
        }
      }
      // The section changed since the form last saved it (a publish, a sync,
      // another editor): apply the form's own edits on top of what is stored.
      const plan =
        movedOn && startedFrom && stored
          ? planFormConflict({
              ancestor: startedFrom,
              mine: nextValue,
              theirs: stored,
            })
          : null;
      // Both changed some of the same values: nothing is written until the
      // user chooses whose version to keep, value by value.
      if (plan && plan.pointers.length > 0 && formBase) {
        formBase.sectionCount = latestRawSections.length;
        waitForChoice({
          plan,
          formBase,
          target,
          sectionIndex,
          choices: defaultConflictChoices(plan),
          changedAgain: false,
          blockKey: parsed.isSavedBlock
            ? savedBlockKey(rawSection, parsed)
            : latestPageKey,
          fresh: {},
        });
        return;
      }
      const rebased = plan ? plan.merged : null;
      const value = rebased ?? nextValue;
      // Show the merged section while the form is still on it and has not
      // moved past `nextValue`. The merge kept every value the user changed,
      // so nothing under their cursor changes.
      const showRebased = showMergeInForm({
        merged: !!rebased,
        tracked: formBase,
        current: formBaseRef.current,
        saved: nextValue,
      });
      if (rebased) {
        toast.info(t("sectionsEditor.sectionsEditor.blockMergedWithOthers"), {
          id: STALE_FORM_TOAST,
        });
      }
      if (showRebased && formBase) {
        formBase.emitted = rebased;
        setFormValue(rebased);
      }
      // The stored copy becomes this value; a failed write puts it back.
      const savedBase = showRebased || !rebased ? value : nextValue;
      if (formBase) {
        formBase.base = savedBase;
        formBase.sectionCount = latestRawSections.length;
        rememberOwnVersion(formBase, savedBase);
      }
      const saveCallbacks = {
        onSuccess: () => {
          if (formBase) choiceAppliedRef.current.delete(formBase);
          onSaved?.();
        },
        onError: (err: Error) => {
          if (formBase?.base === savedBase && startedFrom) {
            formBase.base = startedFrom;
          }
          if (err instanceof BlockConflictError) {
            // The version is read again with the block the save re-read.
            if (formBase) formBase.version = undefined;
            // The save re-read the branch; build on that copy again. Right
            // after a commit the provider can keep answering with the
            // previous head for a few seconds, so back off between tries
            // before giving up. The retry carries whatever the form holds
            // when it runs, so a save that waited behind this one has
            // nothing left to add, and later saves wait behind the retry.
            if (conflicts < CONFLICT_RETRIES) {
              waitingFormSavesRef.current.delete(waitingKey);
              formSaveRetryPendingRef.current = true;
              // The refusal carried the stored copy (hosted v8): rebuilt at
              // once, so the reconcile dialog opens with no pause.
              const retry = conflictRetry(conflicts, err.carriedStored);
              setTimeout(() => {
                formSaveRetryPendingRef.current = false;
                scheduleAutoSave(
                  () => {
                    const latest = formBase?.emitted;
                    return latest && typeof latest === "object"
                      ? (latest as Record<string, unknown>)
                      : nextValue;
                  },
                  sectionIndex,
                  conflicts + 1,
                  target,
                  retry.immediate,
                );
                // Saves of this form made meanwhile are in the retry; the
                // others run behind it (or now, when it sends nothing).
                waitingFormSavesRef.current.delete(waitingKey);
                runWaitingFormSaves(autosaveDelay(protocolProject));
              }, retry.delay);
            } else {
              reloadStaleForm();
            }
            return;
          }
          saveBlock.reportError(err);
        },
      };
      // mutateAsync, not mutate: mutate's callbacks run only for the latest
      // call, and this form must hear how each of its saves ended.
      const sendFormSave = (
        variables: Parameters<typeof saveBlock.mutateAsync>[0],
      ) => {
        formSaveInFlightRef.current = true;
        let refused = false;
        void saveBlock
          .mutateAsync(variables)
          .then(
            () => saveCallbacks.onSuccess(),
            (err: Error) => {
              refused = true;
              saveCallbacks.onError(err);
            },
          )
          .finally(() => {
            formSaveInFlightRef.current = false;
            // After a refusal the stored copy is re-read first; give the
            // editor a render to show it before building on it.
            runWaitingFormSaves(refused ? autosaveDelay(protocolProject) : 0);
            refreshFormIfLeft();
          });
      };

      // Saved block: write the block entry directly (savedBlockKey unwraps hidden wrappers).
      if (parsed.isSavedBlock) {
        const blockKey = savedBlockKey(rawSection, parsed);
        if (!blockKey) return;
        sendFormSave({
          blockKey,
          data: value,
          // The version this write builds on, for the server's stale check.
          ...(startedFrom
            ? {
                base: {
                  value: formSaveExpects({
                    startedFrom,
                    stored,
                    rebased: !!rebased,
                    refused: conflicts > 0,
                  }),
                },
              }
            : {}),
          // A refused save comes back here and goes through the checks above.
          rebaseOnConflict: false,
          guard: formSaveGuard({
            formBase,
            rebased: !!rebased,
            versionOf: protocolVersionOf,
            productionVersionOf: (key) =>
              cachedProductionVersion(queryClient, decofileCacheKey, key),
            // The saved block as the check above read it.
            ...(hostedDraft
              ? { copy: { value: latestDecofile[blockKey] } }
              : {}),
          }),
        });
        return;
      }

      // Inline section (possibly wrapped): rebuild the full wrapper structure
      if (!latestPageKey) return;
      const fullPageData = {
        ...(latestDecofile[latestPageKey] as Record<string, unknown>),
      };
      const updatedSections = [...latestRawSections];

      if (parsed.isMultivariate) {
        const mvObj = getMultivariateSectionObject(rawSection, parsed);
        if (!mvObj || !latestPageKey) return;

        const updatedMvObj = updateMultivariateSectionVariantValue(
          mvObj,
          targetSectionVariantIndex,
          value,
        );
        updatedSections[sectionIndex] = rebuildSectionWithMultivariate(
          rawSection,
          parsed,
          updatedMvObj,
        );
      } else if (parsed.isHidden) {
        // Re-wrap into multivariate+never structure
        const isLazy = isLazyResolveType(rawSection.__resolveType);
        const mvObj = isLazy
          ? { ...(rawSection.section as Record<string, unknown>) }
          : { ...rawSection };
        const variants = Array.isArray(mvObj.variants)
          ? [...(mvObj.variants as Array<Record<string, unknown>>)]
          : [];
        if (variants[0]) {
          variants[0] = withVariantValue(
            mvObj.__resolveType,
            variants[0],
            value,
          );
        }
        mvObj.variants = variants;
        if (isLazy) {
          updatedSections[sectionIndex] = {
            ...rawSection,
            section: mvObj,
          } as RawSection;
        } else {
          updatedSections[sectionIndex] = mvObj as RawSection;
        }
      } else if (parsed.isLazy) {
        // Re-wrap into lazy structure
        updatedSections[sectionIndex] = {
          ...rawSection,
          section: value,
        } as RawSection;
      } else {
        updatedSections[sectionIndex] = value as RawSection;
      }

      // Write back into the correct variant or directly
      if (latestVariants.length > 1) {
        // Multivariate page: update the specific variant's value
        const currentSections = fullPageData.sections as Record<
          string,
          unknown
        >;
        const variants = [
          ...((currentSections?.variants as Array<Record<string, unknown>>) ??
            []),
        ];
        if (variants[latestVariantIndex]) {
          variants[latestVariantIndex] = withVariantValue(
            currentSections?.__resolveType,
            variants[latestVariantIndex],
            updatedSections,
          );
        }
        fullPageData.sections = { ...currentSections, variants };
      } else {
        fullPageData.sections = updatedSections;
      }
      sendFormSave({
        blockKey: latestPageKey,
        data: fullPageData,
        rebaseOnConflict: false,
        guard: formSaveGuard({
          formBase: null,
          rebased: false,
          versionOf: protocolVersionOf,
          productionVersionOf: (key) =>
            cachedProductionVersion(queryClient, decofileCacheKey, key),
          // The page as it was rebuilt from.
          ...(hostedDraft
            ? { copy: { value: latestDecofile[latestPageKey] } }
            : {}),
        }),
      });
    };
    pendingSectionSaveRef.current = {
      sectionIndex,
      sectionVariantIndex: targetSectionVariantIndex,
      write,
    };
    if (runNow) {
      pendingSectionSaveRef.current = null;
      write();
      return;
    }
    debounceRef.current = setTimeout(() => {
      debounceRef.current = null;
      write();
    }, autosaveDelay(protocolProject));
  };

  const handleSelectSection = (index: number) => {
    formRefreshOnLeaveRef.current = false;
    setSelectedSectionIndex(index);
    setActiveSectionVariantIndex(0);
    setFieldBreadcrumbs([]);
    setFormResetKey((key) => key + 1);
    const rawSection = rawSections[index];
    const parsed = parsedSections[index];
    // A saved block's resolveType is its decofile key.
    onFocusedBlockChange?.(
      parsed?.isSavedBlock ? (parsed.resolveType ?? null) : null,
    );
    if (!rawSection || !parsed) return;

    if (parsed.isMultivariate) {
      applySectionVariant(rawSection, parsed, 0, index);
      return;
    }

    const unwrapped = unwrapSection(
      rawSection,
      parsed,
      decofile,
      protocolProject,
    );
    if (!unwrapped) {
      setFormValue(null);
      setActiveResolveType(null);
      setSectionRuleResolveType(null);
      setSectionRuleFormValue(null);
      syncVariantPreviewOverride(null, index, 0);
      return;
    }

    setFormValue(unwrapped.data);
    setActiveResolveType(unwrapped.resolveType);
    setSectionRuleResolveType(null);
    setSectionRuleFormValue(null);
    syncVariantPreviewOverride(null, index, 0);
  };

  const handleFormChange = (val: unknown) => {
    const next = val as Record<string, unknown>;
    if (selectedSectionIndex !== null) {
      formBaseRef.current = trackFormChange(formBaseRef.current, {
        sectionIndex: selectedSectionIndex,
        variantIndex: latestRef.current.sectionVariantIndex,
        shown: formValue,
        next,
        sectionCount: latestRef.current.rawSections.length,
      });
    }
    setFormValue(next);
    if (selectedSectionIndex !== null) {
      scheduleAutoSave(next, selectedSectionIndex);
    }
  };

  const schedulePageBlockWrite = (seoPatch?: {
    inner?: Record<string, unknown>;
    raw?: Record<string, unknown> | null;
  }) => {
    if (!activePageKey || !decofile || !meta || !activePage) return;
    const target = {
      kind: "page" as const,
      pageKey: activePageKey,
      pageName: String(activePage.name ?? ""),
      path: String(activePage.path ?? ""),
    };
    const resolved = resolveSeoTarget(decofile, target, meta);
    if (!resolved) return;

    pageBlockSave.save(activePageKey, () => {
      const latest = queryClient.getQueryData<Record<string, unknown>>(
        KEYS.decofile(decofileCacheKey),
      )?.[activePageKey];
      if (
        !latest ||
        typeof latest !== "object" ||
        latest === null ||
        Array.isArray(latest)
      ) {
        return null;
      }
      const block = {
        ...(latest as Record<string, unknown>),
        ...pendingPageFieldsRef.current,
      };
      pendingPageFieldsRef.current = {};

      if (seoPatch?.raw !== undefined) {
        return withPageSeo(block, seoPatch.raw, meta);
      }
      if (seoPatch?.inner !== undefined) {
        return buildSeoSavePayload(target, resolved, block, seoPatch.inner);
      }
      return block;
    });
  };

  const savePageField = (field: "name" | "path", value: string) => {
    if (!activePageKey) return;
    pendingPageFieldsRef.current[field] = value;
    schedulePageBlockWrite();
  };

  const handleReorder = (fromIndex: number, toIndex: number) => {
    if (!activePageKey) return;
    const reordered = arrayMove([...rawSections], fromIndex, toIndex);

    if (selectedSectionIndex !== null) {
      if (selectedSectionIndex === fromIndex) {
        setSelectedSectionIndex(toIndex);
      } else if (
        fromIndex < selectedSectionIndex &&
        toIndex >= selectedSectionIndex
      ) {
        setSelectedSectionIndex(selectedSectionIndex - 1);
      } else if (
        fromIndex > selectedSectionIndex &&
        toIndex <= selectedSectionIndex
      ) {
        setSelectedSectionIndex(selectedSectionIndex + 1);
      }
    }

    savePageSections(reordered);
  };

  const handleDeleteSection = (index: number) => {
    if (!activePageKey) return;
    const updatedSections = rawSections.filter((_, i) => i !== index);
    if (selectedSectionIndex === index) {
      clearSectionEditing();
    } else if (selectedSectionIndex !== null && selectedSectionIndex > index) {
      setSelectedSectionIndex(selectedSectionIndex - 1);
    }
    savePageSections(updatedSections);
  };

  const handleDuplicateSection = (index: number) => {
    if (!activePageKey) return;
    const section = rawSections[index];
    if (!section) return;
    const updatedSections = [...rawSections];
    updatedSections.splice(index + 1, 0, cloneSection(section));
    if (selectedSectionIndex !== null && selectedSectionIndex > index) {
      setSelectedSectionIndex(selectedSectionIndex + 1);
    }
    savePageSections(updatedSections);
  };

  // Hide/show any section via the multivariate+never wrapper (see hideSection / showSection).
  const handleToggleHidden = (index: number) => {
    if (!activePageKey) return;
    const rawSection = rawSections[index];
    const parsed = parsedSections[index];
    if (!rawSection || !parsed) return;

    const next = parsed.isHidden
      ? showSection(rawSection, protocolProject)
      : hideSection(rawSection, meta);
    if (!next) return;

    const updatedSections = [...rawSections];
    updatedSections[index] = next;
    if (selectedSectionIndex === index) clearSectionEditing();
    savePageSections(updatedSections);
  };

  const handleToggleLazy = (index: number) => {
    if (!activePageKey) return;
    const rawSection = rawSections[index];
    const parsed = parsedSections[index];
    if (!rawSection || !parsed || parsed.isMultivariate) return;

    const next = toggleSectionLazyRender(rawSection);
    if (!next) return;

    const updatedSections = [...rawSections];
    updatedSections[index] = next;
    if (selectedSectionIndex === index) clearSectionEditing();
    savePageSections(updatedSections);
  };

  const handleDetachSection = (index: number) => {
    if (!activePageKey) return;
    const rawSection = rawSections[index];
    const parsed = parsedSections[index];
    if (!rawSection || !parsed?.isSavedBlock) return;

    const unwrapped = unwrapSection(
      rawSection,
      parsed,
      decofile,
      protocolProject,
    );
    if (!unwrapped?.data) return;

    // Remove the `name` field — it belongs to the saved block, not the inline copy
    const { name: _name, ...inlineData } = unwrapped.data;

    const updatedSections = [...rawSections];
    if (parsed.isLazy) {
      // Preserve the lazy wrapper, replace the inner saved-block reference
      updatedSections[index] = {
        ...rawSection,
        section: inlineData,
      } as RawSection;
    } else {
      updatedSections[index] = inlineData as RawSection;
    }

    if (selectedSectionIndex === index) clearSectionEditing();
    savePageSections(updatedSections);
  };

  const handleAddSection = (entry: SectionCatalogEntry) => {
    if (!activePageKey) return;

    const newIndex = newSectionIndex(parsedSections);
    const updatedSections = [
      ...rawSections.slice(0, newIndex),
      { __resolveType: entry.resolveType } as RawSection,
      ...rawSections.slice(newIndex),
    ];

    // The save updates the decofile cache optimistically; no need to await it.
    savePageSections(updatedSections, {
      onError: () => {
        if (latestRef.current.selectedSectionIndex === newIndex) {
          clearSectionEditing();
        }
      },
    });

    setAddSectionOpen(false);
    setSelectedSectionIndex(newIndex);
    setActiveSectionVariantIndex(0);
    setFieldBreadcrumbs([]);
    setFormResetKey((key) => key + 1);

    const rawSection = updatedSections[newIndex];
    const parsed = parseSections(updatedSections, decofile, protocolProject)[
      newIndex
    ];
    if (!rawSection || !parsed) return;

    if (parsed.isMultivariate) {
      applySectionVariant(rawSection, parsed, 0);
      return;
    }

    const unwrapped = unwrapSection(
      rawSection,
      parsed,
      decofile,
      protocolProject,
    );
    if (!unwrapped) {
      setFormValue(null);
      setActiveResolveType(null);
      setSectionRuleResolveType(null);
      setSectionRuleFormValue(null);
      return;
    }

    setFormValue(unwrapped.data);
    setActiveResolveType(unwrapped.resolveType);
    setSectionRuleResolveType(null);
    setSectionRuleFormValue(null);
  };

  // An array-of-sections field asks to open the picker; stash its `append`
  // callback so the shared AddSectionModal routes the selection back to it.
  const handleRequestAddSection = (context: {
    append: (item: unknown) => void;
  }) => {
    pendingAppendRef.current = context.append;
    setAddSectionOpen(true);
  };

  // Dispatches an AddSectionModal selection: when an array-of-sections field
  // requested the picker, append an inline section reference to it (the same
  // `{ __resolveType }` shape `handleAddSection` uses for the page list, and
  // that `ArrayField.addItem` uses for block-ref items). Otherwise fall back to
  // adding a section to the page's section list.
  const handleSelectSectionFromModal = (entry: SectionCatalogEntry) => {
    const append = pendingAppendRef.current;
    if (!append) {
      handleAddSection(entry);
      return;
    }
    append({ __resolveType: entry.resolveType });
    setAddSectionOpen(false);
    pendingAppendRef.current = null;
  };

  const handleSelectSectionVariant = (variantIndex: number) => {
    if (selectedSectionIndex === null) return;
    const rawSection = rawSections[selectedSectionIndex];
    const parsed = parsedSections[selectedSectionIndex];
    if (!rawSection || !parsed?.isMultivariate) return;

    setActiveSectionVariantIndex(variantIndex);
    setFieldBreadcrumbs([]);
    setFormResetKey((key) => key + 1);
    applySectionVariant(
      rawSection,
      parsed,
      variantIndex,
      selectedSectionIndex,
      true,
    );
  };

  const handleDeleteSectionVariant = (variantIndex: number) => {
    if (selectedSectionIndex === null || !activePageKey) return;
    const rawSection = rawSections[selectedSectionIndex];
    const parsed = parsedSections[selectedSectionIndex];
    if (!rawSection || !parsed?.isMultivariate) return;

    const mvObj = getMultivariateSectionObject(rawSection, parsed);
    if (!mvObj) return;

    const updatedMvObj = deleteMultivariateSectionVariant(mvObj, variantIndex);
    if (!updatedMvObj) {
      toast.error(t("sectionsEditor.sectionsEditor.cannotDeleteOnlyVariant"));
      return;
    }

    const updatedSections = [...rawSections];
    updatedSections[selectedSectionIndex] = rebuildSectionWithMultivariate(
      rawSection,
      parsed,
      updatedMvObj,
    );

    const variants = updatedMvObj.variants as unknown[];
    let nextIndex = activeSectionVariantIndex;
    if (variantIndex === activeSectionVariantIndex) {
      nextIndex = Math.min(variantIndex, variants.length - 1);
    } else if (variantIndex < activeSectionVariantIndex) {
      nextIndex = activeSectionVariantIndex - 1;
    }

    setActiveSectionVariantIndex(nextIndex);
    setFieldBreadcrumbs([]);
    setFormResetKey((key) => key + 1);
    applySectionVariant(
      updatedSections[selectedSectionIndex],
      parsed,
      nextIndex,
    );
    savePageSections(updatedSections);
  };

  const handleDuplicateSectionVariant = (variantIndex: number) => {
    if (selectedSectionIndex === null || !activePageKey) return;
    const rawSection = rawSections[selectedSectionIndex];
    const parsed = parsedSections[selectedSectionIndex];
    if (!rawSection || !parsed?.isMultivariate) return;

    const mvObj = getMultivariateSectionObject(rawSection, parsed);
    if (!mvObj) return;

    const campaign = campaignForCopy(
      parseSectionFlagVariants(mvObj, formatMatcher)[variantIndex]?.rule,
    );
    if (campaign === "loading") return;

    const nextIndex = duplicateVariantIndex(
      (mvObj.variants as unknown[]) ?? [],
      variantIndex,
      protocolProject,
    );
    let updatedMvObj = duplicateMultivariateSectionVariant(
      mvObj,
      variantIndex,
      protocolProject,
    );
    if (campaign) {
      updatedMvObj = updateMultivariateSectionVariantRule(
        updatedMvObj,
        nextIndex,
        namedRule(campaign.kind, campaign.name),
      );
    }
    const updatedSection = rebuildSectionWithMultivariate(
      rawSection,
      parsed,
      updatedMvObj,
    );
    const updatedSections = [...rawSections];
    updatedSections[selectedSectionIndex] = updatedSection;

    const showCopy = () => {
      setActiveSectionVariantIndex(nextIndex);
      setFieldBreadcrumbs([]);
      setFormResetKey((key) => key + 1);
      // v8: the copy is now the variant being edited, so the preview shows it
      // (a v7 preview stays where it is).
      applySectionVariant(
        updatedSection,
        parsed,
        nextIndex,
        selectedSectionIndex,
        protocolProject,
      );
    };
    if (campaign) {
      // The copy is opened once its save landed: refused, there is none.
      savePageSections(updatedSections, {
        campaign,
        onSuccess: () => {
          if (latestRef.current.selectedSectionIndex === selectedSectionIndex) {
            showCopy();
          }
        },
      });
      return;
    }
    showCopy();
    savePageSections(updatedSections);
  };

  const handleReorderSectionVariant = (fromIndex: number, toIndex: number) => {
    if (selectedSectionIndex === null || !activePageKey) return;
    if (fromIndex === toIndex) return;
    const rawSection = rawSections[selectedSectionIndex];
    const parsed = parsedSections[selectedSectionIndex];
    if (!rawSection || !parsed?.isMultivariate) return;

    const mvObj = getMultivariateSectionObject(rawSection, parsed);
    if (!mvObj) return;

    const updatedMvObj = reorderMultivariateSectionVariant(
      mvObj,
      fromIndex,
      toIndex,
    );

    const updatedSections = [...rawSections];
    updatedSections[selectedSectionIndex] = rebuildSectionWithMultivariate(
      rawSection,
      parsed,
      updatedMvObj,
    );

    // Keep the selected variant pointing at the same variant after the move.
    let nextIndex = activeSectionVariantIndex;
    if (activeSectionVariantIndex === fromIndex) {
      nextIndex = toIndex;
    } else if (
      fromIndex < activeSectionVariantIndex &&
      toIndex >= activeSectionVariantIndex
    ) {
      nextIndex = activeSectionVariantIndex - 1;
    } else if (
      fromIndex > activeSectionVariantIndex &&
      toIndex <= activeSectionVariantIndex
    ) {
      nextIndex = activeSectionVariantIndex + 1;
    }

    setActiveSectionVariantIndex(nextIndex);
    // v8: the preview follows the edited variant to its new place in the
    // list (a v7 preview stays where it is).
    applySectionVariant(
      updatedSections[selectedSectionIndex],
      parsed,
      nextIndex,
      selectedSectionIndex,
      protocolProject,
    );
    savePageSections(updatedSections);
  };

  const handleAddSectionVariant = (index?: number) => {
    const sectionIndex = index ?? selectedSectionIndex;
    if (sectionIndex === null || !activePageKey) return;

    const rawSection = rawSections[sectionIndex];
    const parsed = parsedSections[sectionIndex];
    if (!rawSection || !parsed) return;

    const result = appendSectionVariant(
      rawSection,
      parsed,
      undefined,
      meta,
      protocolProject,
    );
    if (!result) {
      toast.error(t("sectionsEditor.sectionsEditor.sectionCannotHaveVariants"));
      return;
    }

    const updatedSections = [...rawSections];
    updatedSections[sectionIndex] = result.section;
    const nextParsed = parseSections(
      updatedSections,
      decofile,
      protocolProject,
    )[sectionIndex];
    if (!nextParsed?.isMultivariate) {
      toast.error(t("sectionsEditor.sectionsEditor.couldNotAddVariant"));
      return;
    }

    setSelectedSectionIndex(sectionIndex);
    setActiveSectionVariantIndex(result.newVariantIndex);
    setFieldBreadcrumbs([]);
    setFormResetKey((key) => key + 1);
    // v8: the new variant is the one being edited, so the preview shows it
    // and an edit to it shows there even while an earlier variant's rule
    // matches (a v7 preview stays where it is).
    applySectionVariant(
      result.section,
      nextParsed,
      result.newVariantIndex,
      sectionIndex,
      protocolProject,
    );
    savePageSections(updatedSections);
  };

  const handleRemoveAllSectionVariants = () => {
    if (selectedSectionIndex === null || !activePageKey) return;
    const rawSection = rawSections[selectedSectionIndex];
    const parsed = parsedSections[selectedSectionIndex];
    if (!rawSection || !parsed?.isMultivariate) return;

    const mvObj = getMultivariateSectionObject(rawSection, parsed);
    if (!mvObj) return;

    const flattened = flattenMultivariateSection(rawSection, parsed, mvObj);
    if (!flattened) {
      toast.error(t("sectionsEditor.sectionsEditor.couldNotRemoveVariants"));
      return;
    }

    const updatedSections = [...rawSections];
    updatedSections[selectedSectionIndex] = flattened;

    const nextParsed = parseSections(
      updatedSections,
      decofile,
      protocolProject,
    )[selectedSectionIndex];
    if (!nextParsed) return;

    setActiveSectionVariantIndex(0);
    setSectionRuleResolveType(null);
    setSectionRuleFormValue(null);
    setFieldBreadcrumbs([]);
    setFormResetKey((key) => key + 1);

    const unwrapped = unwrapSection(
      flattened,
      nextParsed,
      decofile,
      protocolProject,
    );
    if (!unwrapped) {
      setFormValue(null);
      setActiveResolveType(null);
    } else {
      setFormValue(unwrapped.data);
      setActiveResolveType(unwrapped.resolveType);
    }

    syncVariantPreviewOverride(null, selectedSectionIndex, 0);
    savePageSections(updatedSections);
  };

  const handleMakeReusableSubmit = async (blockId: string) => {
    if (makeReusableIndex === null || !activePageKey) return;

    const validationError = validateBlockId(blockId, decofile, meta);
    if (validationError) {
      toast.error(validationError);
      return;
    }

    const rawSection = rawSections[makeReusableIndex];
    const parsed = parsedSections[makeReusableIndex];
    if (!rawSection || !parsed) return;

    const unwrapped = unwrapSection(
      rawSection,
      parsed,
      decofile,
      protocolProject,
    );
    if (!unwrapped) {
      toast.error(
        t("sectionsEditor.sectionsEditor.sectionCannotBeSavedAsGlobal"),
      );
      return;
    }

    const blockData = {
      ...unwrapped.data,
      name: blockId,
    };

    try {
      const created = await saveBlock.mutateAsync({
        blockKey: blockId,
        data: blockData,
        create: true,
      });

      const updatedSections = [...rawSections];
      updatedSections[makeReusableIndex] = { __resolveType: blockId };

      await saveBlock.mutateAsync({
        blockKey: activePageKey,
        data: buildPageDataWithSections(
          decofile,
          activePageKey,
          updatedSections,
          safeVariantIndex,
          pageVariants,
        ),
      });

      if (selectedSectionIndex === makeReusableIndex) {
        clearSectionEditing();
      }

      setMakeReusableIndex(null);
      // Kept the block someone else created first: the save's toast says so.
      if (!keptTheirVersion(created)) {
        toast.success(
          t("sectionsEditor.sectionsEditor.savedGlobalBlock", { blockId }),
        );
      }
      onSaved?.();
    } catch (err) {
      toast.error(t("sectionsEditor.sectionsEditor.failedToSaveGlobalBlock"), {
        description: errorDetailsDescription(t, errorDetail(err)),
      });
    }
  };

  // Sync rule form state when variant changes
  const activeRule = activeVariant?.rule;
  // Initialize rule form state when switching variants
  if (
    hasMultipleVariants &&
    selectedSectionIndex === null &&
    ruleResolveType === null &&
    activeRule &&
    // A jump to the running campaign this render: init from it on the next.
    openVariantIndex === safeVariantIndex
  ) {
    const { resolveType, formValue } = readMatcherRuleFormState(
      activeRule,
      decofile ?? {},
      meta ?? undefined,
    );
    setRuleResolveType(resolveType);
    setRuleFormValue(formValue);
  }

  const availableMatchers = meta ? extractMatchers(meta) : [];
  const availableMatcherGlobals =
    meta && decofile ? extractMatcherGlobals(meta, decofile) : [];
  // v8: the picker's "A/B test" and "Campaign" (none on v7 or an older schema).
  const namedRuleKinds =
    protocolProject && meta && decofile
      ? namedRulePickerKinds(meta, decofile)
      : [];
  /** A variant's rule, with a saved rule it refers to in its place. */
  const effectiveRule = (rule: Record<string, unknown> | undefined) =>
    resolveEffectiveMatcherRule(rule, decofile ?? {}, meta ?? undefined);
  /**
   * The campaign the copy of a variant gets (`planCampaignForCopy`), or `null`
   * when the copy keeps the variant's rule. `"loading"`: nothing may be copied
   * yet, and the user is told.
   */
  const campaignForCopy = (
    rule: Record<string, unknown> | undefined,
  ): NamedRulePick | null | "loading" => {
    const effective = effectiveRule(rule);
    if (
      namedRuleOf(effective)?.kind !== "campaigns" ||
      !namedRuleKinds.some((k) => k.kind === "campaigns")
    ) {
      return null;
    }
    // Hosted v8: until the campaigns are loaded, every name looks missing.
    if (!namedRuleLoad.ready) {
      namedRuleLoad.request();
      toast.info(t("sectionsEditor.namedRulePicker.duplicateLoading"));
      return "loading";
    }
    return planCampaignForCopy(decofile, effective);
  };
  const campaignDates: CampaignDatesSupport = {
    pending: applyNamedRule.isPending,
    holdsCopy: applyNamedRule.holdsCopy,
    copyEpoch: campaignsCopyEpoch,
    onSave: async (change) => {
      if (!change) return false;
      const outcome = await applyNamedRule.apply(change);
      if (!outcome.ok) return false;
      if (outcome.keptTheirs) toastKeptTheirs(t, false);
      else {
        toast.success(t("sectionsEditor.namedRules.saved"), {
          ...SAVE_TOAST,
          description: t("sectionsEditor.namedRules.savedHint"),
        });
      }
      onSaved?.();
      return true;
    },
  };
  const namedRulePropsFor = (
    rule: unknown,
    onPick: (pick: NamedRulePick) => Promise<void>,
  ): NamedRulePickerProps | undefined => {
    if (namedRuleKinds.length === 0) return undefined;
    const named = namedRuleOf(rule);
    return {
      kinds: namedRuleKinds,
      selected: named,
      campaignPrefill: inlineDateWindow(rule),
      onPick,
      load: namedRuleLoad,
      dates: campaignDates,
    };
  };
  const canAddSection =
    !isGlobalBlockMode && !!(galleryAvailable && meta && decofile);

  const ruleSchema =
    ruleResolveType && meta ? cachedResolveSchema(ruleResolveType, meta) : null;

  const cancelPendingRuleSaves = () => {
    if (ruleDebounceRef.current) {
      clearTimeout(ruleDebounceRef.current);
      ruleDebounceRef.current = null;
    }
    if (sectionRuleDebounceRef.current) {
      clearTimeout(sectionRuleDebounceRef.current);
      sectionRuleDebounceRef.current = null;
    }
  };

  /**
   * v7: deletes the saved matcher block `blockKey` once nothing in the
   * projected decofile references it. A v8 site keeps its saved rules, used
   * or not.
   */
  const cleanupOrphanMatcherBlock = async (
    blockKey: string,
    projectedDecofile: Record<string, unknown>,
  ) => {
    if (
      !shouldDeleteOrphanMatcherBlock(
        projectedDecofile,
        blockKey,
        meta,
        protocolProject,
      )
    ) {
      return;
    }
    try {
      await deleteBlock.mutateAsync({ blockKey });
    } catch (err) {
      toast.error(
        t("sectionsEditor.sectionsEditor.couldNotDeleteMatcherBlock"),
        {
          description: errorDetailsDescription(t, errorDetail(err)),
        },
      );
    }
  };

  const scheduleRuleSave = (newRule: Record<string, unknown>) => {
    if (ruleDebounceRef.current) clearTimeout(ruleDebounceRef.current);
    ruleDebounceRef.current = setTimeout(() => {
      const {
        activePageKey: latestPageKey,
        decofile: latestDecofile,
        variantIndex: latestVariantIndex,
      } = latestRef.current;
      if (!latestPageKey) return;

      const fullPageData = {
        ...(latestDecofile[latestPageKey] as Record<string, unknown>),
      };
      const mv = {
        ...(fullPageData.sections as Record<string, unknown>),
      };
      const variants = [
        ...((mv.variants as Array<Record<string, unknown>>) ?? []),
      ];
      const currentVariant = variants[latestVariantIndex];
      const currentRule = currentVariant?.rule as
        | Record<string, unknown>
        | undefined;

      if (isSavedMatcherBlockReference(currentRule, latestDecofile, meta)) {
        const blockKey = (currentRule?.__resolveType as string) ?? "";
        const existingBlock = latestDecofile[blockKey] as
          | Record<string, unknown>
          | undefined;
        const displayName =
          typeof existingBlock?.name === "string"
            ? existingBlock.name
            : blockKey;
        const { __resolveType: matcherRt, ...matcherData } = newRule;
        saveBlock.mutate(
          {
            blockKey,
            data: buildMatcherBlockData(
              (matcherRt as string) ?? "",
              matcherData,
              displayName,
            ),
          },
          {
            onSuccess: () => onSaved?.(),
            onError: saveBlock.reportError,
          },
        );
        return;
      }

      if (currentVariant) {
        variants[latestVariantIndex] = {
          ...currentVariant,
          rule: newRule,
        };
      }
      fullPageData.sections = { ...mv, variants };

      saveBlock.mutate(
        { blockKey: latestPageKey, data: fullPageData },
        {
          onSuccess: () => onSaved?.(),
          onError: saveBlock.reportError,
        },
      );
    }, autosaveDelay(protocolProject));
  };

  const handleMatcherTypeChange = (newRt: string) => {
    setRuleResolveType(newRt);
    // Seed union-matcher discriminants so accepting the default branch still
    // persists a valid rule (see seedMatcherRule).
    const newRule: Record<string, unknown> = newRt
      ? seedMatcherRule(newRt, meta)
      : { __resolveType: alwaysMatcherResolveType(meta) };
    setRuleFormValue(newRt ? newRule : {});
    scheduleRuleSave(newRule);
  };

  const handleRuleFormChange = (val: unknown) => {
    const next = val as Record<string, unknown>;
    setRuleFormValue(next);
    const newRule: Record<string, unknown> = ruleResolveType
      ? { __resolveType: ruleResolveType, ...next }
      : { ...next };
    scheduleRuleSave(newRule);
  };

  /**
   * Writes a pick from the rule picker's "A/B test" or "Campaign": the block that
   * carries the variant (built by `withRule`) and, for a new name, the
   * `experiments`/`campaigns` block, in ONE guarded save to the draft. A
   * refused save says so in one toast and changes nothing.
   */
  const saveNamedRulePick = async (
    pick: NamedRulePick,
    latestDecofile: Record<string, unknown>,
    /** The carrier with the rule; `undefined` when the caller places it. */
    withRule:
      | ((
          rule: Record<string, unknown>,
        ) => { blockKey: string; data: Record<string, unknown> } | null)
      | undefined,
  ): Promise<{
    rule: Record<string, unknown>;
    projected: Record<string, unknown>;
  } | null> => {
    const plan = planNamedRulePick(latestDecofile, pick);
    if (!plan.ok) {
      if (plan.reason === "conflict") {
        toast.info(
          pick.kind === "experiments"
            ? t("sectionsEditor.namedRulePicker.conflictTests")
            : t("sectionsEditor.namedRulePicker.conflictCampaigns"),
          SAVE_TOAST,
        );
      }
      return null;
    }
    const writes: Record<string, Record<string, unknown>> = {};
    if (withRule) {
      const target = withRule(plan.rule);
      if (!target) return null;
      writes[target.blockKey] = target.data;
    }
    if (plan.blockWrite) {
      writes[plan.blockWrite.blockKey] = plan.blockWrite.block;
    }
    if (Object.keys(writes).length > 0) {
      const outcome = await applyNamedRule.apply({ writes });
      if (!outcome.ok) return null;
    }
    if (plan.blockWrite) {
      toast.success(
        pick.kind === "experiments"
          ? t("sectionsEditor.namedRulePicker.createdTest", {
              name: pick.name.trim(),
            })
          : t("sectionsEditor.namedRulePicker.createdCampaign", {
              name: pick.name.trim(),
            }),
        {
          ...SAVE_TOAST,
          description: t("sectionsEditor.namedRulePicker.createdHint"),
        },
      );
    }
    return { rule: plan.rule, projected: { ...latestDecofile, ...writes } };
  };

  /**
   * A variant inside a section's field: a new name's block is saved first
   * (guarded); the rule then goes into the field and is saved with the form.
   */
  const namedRuleFieldSupport: NamedRuleFieldSupport | null =
    namedRuleKinds.length > 0
      ? {
          kinds: namedRuleKinds,
          load: namedRuleLoad,
          dates: campaignDates,
          campaignForCopy,
          prepare: async (pick) => {
            const saved = await saveNamedRulePick(
              pick,
              latestRef.current.decofile,
              undefined,
            );
            return saved?.rule ?? null;
          },
          ensureBlock: async (kind) => {
            const block = readNamedRuleBlock(latestRef.current.decofile, kind);
            if (block.kind === "saved") return true;
            if (block.kind === "conflict") return false;
            const outcome = await applyNamedRule.apply({
              writes: { [namedRuleKindInfo(kind).blockKey]: block.block },
            });
            return outcome.ok;
          },
        }
      : null;

  /** The active page variant's rule names a test or campaign (picked or created). */
  const handlePageVariantPickNamedRule = async (pick: NamedRulePick) => {
    cancelPendingRuleSaves();
    const {
      activePageKey: pageKey,
      decofile: latestDecofile,
      variantIndex,
    } = latestRef.current;
    if (!pageKey) return;
    const saved = await saveNamedRulePick(pick, latestDecofile, (rule) => {
      const fullPageData = latestDecofile[pageKey] as Record<string, unknown>;
      const current = fullPageData?.sections;
      if (!current || typeof current !== "object" || Array.isArray(current)) {
        return null;
      }
      const mv = current as Record<string, unknown>;
      if (!Array.isArray(mv.variants)) return null;
      const variants = [...(mv.variants as Array<Record<string, unknown>>)];
      const target = variants[variantIndex];
      if (!target) return null;
      variants[variantIndex] = { ...target, rule };
      return {
        blockKey: pageKey,
        data: { ...fullPageData, sections: { ...mv, variants } },
      };
    });
    if (!saved) return;
    const { resolveType, formValue } = readMatcherRuleFormState(
      saved.rule,
      saved.projected,
      meta ?? undefined,
    );
    setRuleResolveType(resolveType);
    setRuleFormValue(formValue);
    onSaved?.();
  };

  /**
   * Point the active page variant at an existing saved matcher block (global
   * rule). Writes the page with a reference (`{ __resolveType: blockKey }`).
   * On v7 the previously-referenced block is deleted if it becomes orphaned;
   * on v8 the saved rule it used before stays, used or not.
   */
  const handlePageVariantSelectGlobal = async (blockKey: string) => {
    cancelPendingRuleSaves();
    const {
      activePageKey: pageKey,
      decofile: latestDecofile,
      variantIndex,
    } = latestRef.current;
    if (!pageKey) return;

    const fullPageData = latestDecofile[pageKey] as Record<string, unknown>;
    const current = fullPageData?.sections;
    if (!current || typeof current !== "object" || Array.isArray(current)) {
      return;
    }
    const mv = current as Record<string, unknown>;
    if (!Array.isArray(mv.variants)) return;

    const variants = [...(mv.variants as Array<Record<string, unknown>>)];
    const target = variants[variantIndex];
    if (!target) return;

    const prevBlockKey = getSavedMatcherBlockKey(
      target.rule as Record<string, unknown> | undefined,
      latestDecofile,
      meta,
    );
    const rule = buildMatcherBlockReference(blockKey);
    variants[variantIndex] = { ...target, rule };

    const projectedDecofile = {
      ...latestDecofile,
      [pageKey]: { ...fullPageData, sections: { ...mv, variants } },
    };

    const { resolveType, formValue } = readMatcherRuleFormState(
      rule,
      projectedDecofile,
      meta ?? undefined,
    );
    setRuleResolveType(resolveType);
    setRuleFormValue(formValue);

    try {
      await saveBlock.mutateAsync({
        blockKey: pageKey,
        data: projectedDecofile[pageKey] as Record<string, unknown>,
      });
      if (prevBlockKey && prevBlockKey !== blockKey) {
        await cleanupOrphanMatcherBlock(prevBlockKey, projectedDecofile);
      }
      onSaved?.();
    } catch (err) {
      toast.error(t("sectionsEditor.sectionsEditor.couldNotApplySavedRule"), {
        description: errorDetailsDescription(t, errorDetail(err)),
      });
    }
  };

  const scheduleSectionRuleSave = (newRule: Record<string, unknown>) => {
    if (sectionRuleDebounceRef.current) {
      clearTimeout(sectionRuleDebounceRef.current);
    }
    const {
      selectedSectionIndex: targetSectionIndex,
      sectionVariantIndex: targetSectionVariantIndex,
    } = latestRef.current;
    if (targetSectionIndex === null) return;

    sectionRuleDebounceRef.current = setTimeout(() => {
      const {
        rawSections: latestRawSections,
        parsedSections: latestParsedSections,
        decofile: latestDecofile,
        activePageKey: latestPageKey,
        pageVariants: latestVariants,
        variantIndex: latestVariantIndex,
      } = latestRef.current;
      if (!latestPageKey) return;

      const rawSection = latestRawSections[targetSectionIndex];
      const parsed = latestParsedSections[targetSectionIndex];
      if (!rawSection || !parsed?.isMultivariate) return;

      const mvObj = getMultivariateSectionObject(rawSection, parsed);
      if (!mvObj) return;

      // When the variant references a saved matcher block (global rule), edits
      // to the rule form update the shared block, not the inline section rule —
      // mirrors the page-variant path in scheduleRuleSave.
      const currentSectionVariants =
        (mvObj.variants as Array<Record<string, unknown>>) ?? [];
      const currentSectionRule = currentSectionVariants[
        targetSectionVariantIndex
      ]?.rule as Record<string, unknown> | undefined;
      if (
        isSavedMatcherBlockReference(currentSectionRule, latestDecofile, meta)
      ) {
        const blockKey = (currentSectionRule?.__resolveType as string) ?? "";
        const existingBlock = latestDecofile[blockKey] as
          | Record<string, unknown>
          | undefined;
        const displayName =
          typeof existingBlock?.name === "string"
            ? existingBlock.name
            : blockKey;
        const { __resolveType: matcherRt, ...matcherData } = newRule;
        saveBlock.mutate(
          {
            blockKey,
            data: buildMatcherBlockData(
              (matcherRt as string) ?? "",
              matcherData,
              displayName,
            ),
          },
          {
            onSuccess: () => onSaved?.(),
            onError: saveBlock.reportError,
          },
        );
        return;
      }

      const updatedMvObj = updateMultivariateSectionVariantRule(
        mvObj,
        targetSectionVariantIndex,
        newRule,
      );
      const updatedSections = [...latestRawSections];
      updatedSections[targetSectionIndex] = rebuildSectionWithMultivariate(
        rawSection,
        parsed,
        updatedMvObj,
      );

      const fullPageData = buildPageDataWithSections(
        latestDecofile,
        latestPageKey,
        updatedSections,
        latestVariantIndex,
        latestVariants,
      );

      saveBlock.mutate(
        { blockKey: latestPageKey, data: fullPageData },
        {
          onSuccess: () => onSaved?.(),
          onError: saveBlock.reportError,
        },
      );
    }, autosaveDelay(protocolProject));
  };

  const handleSectionMatcherTypeChange = (newRt: string) => {
    setSectionRuleResolveType(newRt);
    const newRule: Record<string, unknown> = newRt
      ? seedMatcherRule(newRt, meta)
      : { __resolveType: alwaysMatcherResolveType(meta) };
    setSectionRuleFormValue(newRt ? newRule : {});
    scheduleSectionRuleSave(newRule);
  };

  const handleSectionRuleFormChange = (val: unknown) => {
    const next = val as Record<string, unknown>;
    setSectionRuleFormValue(next);
    const newRule: Record<string, unknown> = sectionRuleResolveType
      ? { __resolveType: sectionRuleResolveType, ...next }
      : { ...next };
    scheduleSectionRuleSave(newRule);
  };

  /** The active section variant's rule names a test or campaign. */
  const handleSectionVariantPickNamedRule = async (pick: NamedRulePick) => {
    cancelPendingRuleSaves();
    const {
      selectedSectionIndex: targetSectionIndex,
      sectionVariantIndex: targetSectionVariantIndex,
      rawSections: latestRawSections,
      parsedSections: latestParsedSections,
      decofile: latestDecofile,
      activePageKey: pageKey,
      pageVariants: latestVariants,
      variantIndex: latestVariantIndex,
    } = latestRef.current;
    if (targetSectionIndex === null || !pageKey) return;
    const saved = await saveNamedRulePick(pick, latestDecofile, (rule) => {
      const rawSection = latestRawSections[targetSectionIndex];
      const parsed = latestParsedSections[targetSectionIndex];
      if (!rawSection || !parsed?.isMultivariate) return null;
      const mvObj = getMultivariateSectionObject(rawSection, parsed);
      if (!mvObj) return null;
      const updatedSections = [...latestRawSections];
      updatedSections[targetSectionIndex] = rebuildSectionWithMultivariate(
        rawSection,
        parsed,
        updateMultivariateSectionVariantRule(
          mvObj,
          targetSectionVariantIndex,
          rule,
        ),
      );
      return {
        blockKey: pageKey,
        data: buildPageDataWithSections(
          latestDecofile,
          pageKey,
          updatedSections,
          latestVariantIndex,
          latestVariants,
        ),
      };
    });
    if (!saved) return;
    const { resolveType, formValue } = readMatcherRuleFormState(
      saved.rule,
      saved.projected,
      meta ?? undefined,
    );
    setSectionRuleResolveType(resolveType);
    setSectionRuleFormValue(formValue);
    onSaved?.();
  };

  /**
   * Point the active section variant at an existing saved matcher block (global
   * rule). Writes the page with a reference. On v7 the previously-referenced
   * block is deleted if it becomes orphaned; on v8 the saved rule it used
   * before stays, used or not.
   */
  const handleSectionVariantSelectGlobal = async (blockKey: string) => {
    cancelPendingRuleSaves();
    const {
      selectedSectionIndex: targetSectionIndex,
      sectionVariantIndex: targetSectionVariantIndex,
      rawSections: latestRawSections,
      parsedSections: latestParsedSections,
      decofile: latestDecofile,
      activePageKey: pageKey,
      pageVariants: latestVariants,
      variantIndex: latestVariantIndex,
    } = latestRef.current;
    if (targetSectionIndex === null || !pageKey) return;

    const rawSection = latestRawSections[targetSectionIndex];
    const parsed = latestParsedSections[targetSectionIndex];
    if (!rawSection || !parsed?.isMultivariate) return;

    const mvObj = getMultivariateSectionObject(rawSection, parsed);
    if (!mvObj) return;

    const variants = (mvObj.variants as Array<Record<string, unknown>>) ?? [];
    const prevBlockKey = getSavedMatcherBlockKey(
      variants[targetSectionVariantIndex]?.rule as
        | Record<string, unknown>
        | undefined,
      latestDecofile,
      meta,
    );
    const rule = buildMatcherBlockReference(blockKey);
    const updatedMvObj = updateMultivariateSectionVariantRule(
      mvObj,
      targetSectionVariantIndex,
      rule,
    );
    const updatedSections = [...latestRawSections];
    updatedSections[targetSectionIndex] = rebuildSectionWithMultivariate(
      rawSection,
      parsed,
      updatedMvObj,
    );

    const fullPageData = buildPageDataWithSections(
      latestDecofile,
      pageKey,
      updatedSections,
      latestVariantIndex,
      latestVariants,
    );
    const projectedDecofile = { ...latestDecofile, [pageKey]: fullPageData };

    const { resolveType, formValue } = readMatcherRuleFormState(
      rule,
      projectedDecofile,
      meta ?? undefined,
    );
    setSectionRuleResolveType(resolveType);
    setSectionRuleFormValue(formValue);

    try {
      await saveBlock.mutateAsync({ blockKey: pageKey, data: fullPageData });
      if (prevBlockKey && prevBlockKey !== blockKey) {
        await cleanupOrphanMatcherBlock(prevBlockKey, projectedDecofile);
      }
      onSaved?.();
    } catch (err) {
      toast.error(t("sectionsEditor.sectionsEditor.couldNotApplySavedRule"), {
        description: errorDetailsDescription(t, errorDetail(err)),
      });
    }
  };

  if (!isGlobalBlockMode && !activePage) {
    return (
      <div className="h-full w-full flex items-center justify-center text-sm text-muted-foreground">
        {t("sectionsEditor.sectionsEditor.noPageFound", { currentPath })}
      </div>
    );
  }

  if (isGlobalBlockMode && !globalBlockData) {
    return (
      <div className="h-full w-full flex items-center justify-center text-sm text-muted-foreground">
        {t("sectionsEditor.sectionsEditor.globalBlockNotFound")}
      </div>
    );
  }

  const selectedParsed =
    selectedSectionIndex !== null
      ? (parsedSections[selectedSectionIndex] ?? null)
      : null;
  const selectedRawSection =
    selectedSectionIndex !== null ? rawSections[selectedSectionIndex] : null;
  const sectionMvObj =
    selectedRawSection && selectedParsed?.isMultivariate
      ? getMultivariateSectionObject(selectedRawSection, selectedParsed)
      : null;
  const sectionFlagVariants = sectionMvObj
    ? parseSectionFlagVariants(sectionMvObj, formatMatcher, protocolProject)
    : [];
  // The open section's tests and campaigns, as the page's variants show them.
  const effectiveSectionRules = sectionFlagVariants.map((variant) =>
    resolveEffectiveMatcherRule(variant.rule, decofile, meta),
  );
  const sectionVariantSchedules = effectiveSectionRules.map((rule, index) =>
    variantSchedule(
      rule,
      namedRuleValues,
      protocolProject,
      clockNow,
      getSavedMatcherBlockKey(sectionFlagVariants[index]?.rule, decofile, meta),
    ),
  );
  const sectionNamesNamedRules =
    protocolProject &&
    effectiveSectionRules.some(
      (rule) =>
        rule?.__resolveType === "campaign" ||
        rule?.__resolveType === "experiment",
    );
  if (sectionNamesNamedRules && !namedRuleBlocksWanted) {
    setNamedRuleBlocksWanted(true);
  }
  const safeSectionVariantIndex = Math.min(
    activeSectionVariantIndex,
    Math.max(sectionFlagVariants.length - 1, 0),
  );
  const activeSectionFlagVariant =
    sectionFlagVariants[safeSectionVariantIndex] ?? null;
  const isEditingMultivariateSection = selectedParsed?.isMultivariate === true;
  const isEditingSection =
    selectedSectionIndex !== null && selectedParsed !== null;
  const isEditing =
    isEditingSection &&
    (isEditingMultivariateSection || !!(activeSchema && formValue));
  // A reusable/global section reached from inside a page (purple in the list).
  // Editing it writes back to the shared block definition, so changes apply
  // everywhere it's used — surface the same global banner as the dedicated
  // global-section route.
  const isEditingSavedBlock =
    isEditing && !isGlobalBlockMode && selectedParsed?.isSavedBlock === true;
  const showGlobalBanner = isGlobalBlockMode || isEditingSavedBlock;
  const globalBannerName = isGlobalBlockMode
    ? globalBlockName
    : (selectedParsed?.label ?? "");
  const sectionRuleSchema =
    sectionRuleResolveType && meta
      ? cachedResolveSchema(sectionRuleResolveType, meta)
      : null;
  /** A crumb names a block and, when what sits below it belongs to one of that
   *  block's variants, names the variant too. Compact says both in one crumb,
   *  since they are one destination and the variant has to stay legible even
   *  several fields deep; classic keeps the two separate crumbs it has always
   *  had, which is why the section's variant is appended rather than merged. */
  const blockCrumb = (name: string, variant?: string | null) =>
    variant && compact ? `${name} · ${variant}` : name;
  const sectionName = selectedParsed
    ? (selectedParsed.variantOf ?? selectedParsed.label)
    : "";
  const sectionCrumbs = (() => {
    const variant =
      isEditingMultivariateSection && activeSectionFlagVariant
        ? activeSectionFlagVariant.label
        : null;
    if (!variant) return [selectedParsed?.label ?? ""];
    return compact
      ? [blockCrumb(sectionName, variant)]
      : [selectedParsed!.label, variant];
  })();
  /** The page's sections belong to its active variant, so any trail that passes
   *  through them names it. SEO is stored on the page itself, so its trail does
   *  not. */
  const pageCrumb = blockCrumb(
    activePage?.name ?? "",
    hasMultipleVariants ? activeVariant?.label : null,
  );
  const editingBreadcrumbs =
    isEditing && (!isGlobalBlockMode || fieldBreadcrumbs.length > 0)
      ? isGlobalBlockMode
        ? [globalBlockName, ...fieldBreadcrumbs]
        : [pageCrumb, ...sectionCrumbs, ...fieldBreadcrumbs]
      : [];
  // The global header still needs a crumb at the top level of a directly-opened
  // global block, where editingBreadcrumbs is empty — fall back to its name.
  const seoBreadcrumbs =
    editingSeo && activePage
      ? [activePage.name, "SEO", ...seoFieldBreadcrumbs]
      : [];
  const variantsLabel = t("sectionsEditor.pageVariantTabs.variantsLabel");
  const variantsBreadcrumbs =
    managingVariants && activePage
      ? [activePage.name, variantsLabel]
      : managingSectionVariants && activePage && selectedParsed
        ? [pageCrumb, sectionName, variantsLabel]
        : [];
  const headerCrumbs =
    variantsBreadcrumbs.length > 0
      ? variantsBreadcrumbs
      : seoBreadcrumbs.length > 0
        ? seoBreadcrumbs
        : showGlobalBanner
          ? editingBreadcrumbs.length > 0
            ? editingBreadcrumbs
            : [globalBannerName]
          : editingBreadcrumbs.length > 0
            ? editingBreadcrumbs
            : [pageCrumb];
  const classicCanAddSectionVariant =
    isEditingSection &&
    !isEditingMultivariateSection &&
    !selectedParsed?.isHidden &&
    !!activePageKey;
  const classicShowEditingActions =
    showGlobalBanner ||
    (!isGlobalBlockMode && hasMultipleVariants && !!activeVariant) ||
    classicCanAddSectionVariant;
  /** Same predicate the section row's menu uses, so the header and the list
   *  can't disagree about which sections can take a variant. A global block is
   *  excluded there: its definition is shared by every page that uses it, so it
   *  has no page to vary against. Hidden once a nested field is open — the same
   *  condition `showSectionVariantSelect` carries — because the header then
   *  names that field, and the button would vary the section behind it. */
  const showAddSectionVariant =
    isEditingSection &&
    !isEditingMultivariateSection &&
    !isGlobalBlockMode &&
    fieldBreadcrumbs.length === 0 &&
    !!selectedParsed &&
    canAddSectionVariant(selectedParsed) &&
    !!activePageKey;
  /** Compact moves a section's variants into the header select and the manager
   *  drill-down, the same shape pages use. Classic keeps them inline above the
   *  form. */
  const showSectionVariantSelect =
    compact &&
    isEditing &&
    !managingSectionVariants &&
    isEditingMultivariateSection &&
    fieldBreadcrumbs.length === 0 &&
    !!activeSectionFlagVariant;
  /** The header names whatever the panel is showing, in every state: the block
   *  when one is open, otherwise the page. Each name is already derived above —
   *  this only decides which of them the row renders. */
  /** Drilled into a field, the header names that field — you are editing a
   *  property, not the block that holds it, and the block moves to the
   *  subtitle so the context is still there. */
  const focusedFieldCrumb =
    compact && fieldBreadcrumbs.length > 0
      ? crumbLabel(fieldBreadcrumbs[fieldBreadcrumbs.length - 1]!)
      : null;
  /** What you drilled out of: the crumb above, or the block when there is none. */
  const focusedFieldParent =
    fieldBreadcrumbs.length > 1
      ? crumbLabel(fieldBreadcrumbs[fieldBreadcrumbs.length - 2]!)
      : null;
  const blockTitle = showGlobalBanner
    ? globalBannerName
    : isEditing
      ? (selectedParsed?.label ?? "")
      : (activePage?.name ?? "");
  const headerTitle =
    managingVariants || managingSectionVariants
      ? t("sectionsEditor.pageVariantTabs.variantsLabel")
      : editingSeo
        ? t("sectionsEditor.panelSections.seo")
        : (focusedFieldCrumb ?? blockTitle);
  const headerSubtitle = managingSectionVariants
    ? (selectedParsed?.variantOf ?? selectedParsed?.label ?? "")
    : managingVariants || editingSeo
      ? (activePage?.name ?? "")
      : focusedFieldCrumb
        ? (focusedFieldParent ?? blockTitle)
        : showGlobalBanner
          ? t("sectionsEditor.sectionsEditor.globalSectionSubtitle")
          : isEditing
            ? (activePage?.name ?? "")
            : (activePage?.path ?? "");
  /** Header controls belong to the list, not to anything drilled into it. */
  const atPanelRoot =
    !managingVariants &&
    !managingSectionVariants &&
    !editingSeo &&
    !isEditing &&
    !showGlobalBanner;
  // Classic spends a crumb on the section AND one on its variant even though
  // both land on the same view, so back has to skip past the redundant one.
  // Compact merges them, so there is nothing to skip.
  const isMultivariateSectionTop =
    !compact &&
    !editingSeo &&
    !isGlobalBlockMode &&
    isEditingMultivariateSection &&
    fieldBreadcrumbs.length === 0;
  const handleAddPageVariant = () => {
    if (!activePageKey) return;
    // Cancel a pending rule-autosave timer — it writes into
    // `variants[latestVariantIndex]` (read fresh via latestRef) when it fires.
    // On v8 the new variant goes above the Default one, so it shifts that index,
    // and a stale save firing after this mutation would also clobber the
    // newly-saved data with an outdated variants array.
    cancelPendingRuleSaves();
    // Also cancel a pending section-field autosave — it rebuilds
    // `variants[latestVariantIndex]` from a `decofile` snapshot read at fire
    // time, which may still predate this save's result, so a stale timer would
    // clobber the newly-appended variant with an outdated variants array.
    if (debounceRef.current) {
      clearTimeout(debounceRef.current);
      debounceRef.current = null;
    }
    waitingFormSavesRef.current.clear();
    const fullPageData = decofile[activePageKey] as Record<string, unknown>;
    const added = appendPageVariantSections(
      fullPageData.sections,
      rawSections,
      meta,
      protocolProject,
    );
    if (!added) return;

    const { sections: updatedSections, newVariantIndex } = added;
    saveBlock.mutate(
      {
        blockKey: activePageKey,
        data: { ...fullPageData, sections: updatedSections },
      },
      {
        onSuccess: () => {
          setActiveVariantIndex(newVariantIndex);
          setSelectedSectionIndex(null);
          setFormValue(null);
          setActiveResolveType(null);
          setFieldBreadcrumbs([]);
          setRuleFormValue(null);
          setRuleResolveType(null);
        },
        onError: saveBlock.reportError,
      },
    );
  };

  /**
   * Read the page's variants array, apply a transform, then persist the
   * modified shape. Shared by delete variant flows.
   */
  const mutatePageVariants = (
    transform: (
      variants: Array<Record<string, unknown>>,
    ) => Array<Record<string, unknown>> | null,
    onSaved?: () => void,
    orphanMatcherBlockKeys?: string | string[] | null,
    /** Created in the same save (a duplicated variant's own campaign). */
    campaign?: NamedRulePick | null,
  ) => {
    if (!activePageKey) return;
    // Cancel a pending rule-autosave timer — it writes into
    // `variants[latestVariantIndex]` (read fresh via latestRef) when it fires,
    // so reordering/deleting/duplicating variants here would land that stale
    // write on the wrong (or now-missing) variant.
    cancelPendingRuleSaves();
    // Also cancel a pending section-field autosave — it captures a section
    // index at schedule time and writes into the *current* variant's
    // `rawSections[index]` (read fresh via latestRef) when it fires.
    // Reordering/deleting/duplicating a page variant here can shift which
    // variant is active, so a still-pending timer would land its stale write
    // on the wrong variant's section.
    if (debounceRef.current) {
      clearTimeout(debounceRef.current);
      debounceRef.current = null;
    }
    waitingFormSavesRef.current.clear();
    const fullPageData = decofile[activePageKey] as Record<string, unknown>;
    const current = fullPageData.sections;
    if (!current || typeof current !== "object" || Array.isArray(current))
      return;
    const obj = current as Record<string, unknown>;
    if (!Array.isArray(obj.variants)) return;
    const next = transform([
      ...(obj.variants as Array<Record<string, unknown>>),
    ]);
    if (!next) return;
    const updatedSections = buildPageSectionsFromVariants(obj, next);
    const projectedDecofile = {
      ...decofile,
      [activePageKey]: { ...fullPageData, sections: updatedSections },
    };
    if (campaign) {
      void saveNamedRulePick(campaign, decofile, () => ({
        blockKey: activePageKey,
        data: projectedDecofile[activePageKey] as Record<string, unknown>,
      })).then((saved) => {
        if (saved) onSaved?.();
      });
      return;
    }
    saveBlock.mutate(
      {
        blockKey: activePageKey,
        data: projectedDecofile[activePageKey] as Record<string, unknown>,
      },
      {
        onSuccess: () => {
          onSaved?.();
          const orphans =
            typeof orphanMatcherBlockKeys === "string"
              ? [orphanMatcherBlockKeys]
              : (orphanMatcherBlockKeys ?? []);
          void (async () => {
            for (const key of orphans) {
              await cleanupOrphanMatcherBlock(key, projectedDecofile);
            }
          })();
        },
        onError: saveBlock.reportError,
      },
    );
  };

  const handleReorderPageVariants = (fromIndex: number, toIndex: number) => {
    if (fromIndex === toIndex) return;

    let nextIndex = safeVariantIndex;
    if (safeVariantIndex === fromIndex) {
      nextIndex = toIndex;
    } else if (fromIndex < safeVariantIndex && toIndex >= safeVariantIndex) {
      nextIndex = safeVariantIndex - 1;
    } else if (fromIndex > safeVariantIndex && toIndex <= safeVariantIndex) {
      nextIndex = safeVariantIndex + 1;
    }
    setActiveVariantIndex(nextIndex);

    // Keep the preview override pointing at the same variant after the move.
    const reorderedRules = arrayMove(
      pageVariants.map((v) => ({ rule: v.rule })),
      fromIndex,
      toIndex,
    );
    emitPageVariantOverride(reorderedRules, nextIndex);

    mutatePageVariants((variants) => arrayMove(variants, fromIndex, toIndex));
  };

  const handleDeletePageVariant = (variantIndex: number) => {
    const deletedRule = pageVariants[variantIndex]?.rule;
    const orphanMatcherBlockKey = getSavedMatcherBlockKey(
      deletedRule,
      decofile ?? {},
      meta ?? undefined,
    );

    mutatePageVariants(
      (variants) => {
        if (variants.length <= 1) return null;
        variants.splice(variantIndex, 1);
        return variants;
      },
      () => {
        // After delete, keep the user on a valid neighboring variant.
        const collapsing = pageVariants.length - 1 === 1;
        if (collapsing) {
          setActiveVariantIndex(0);
        } else if (variantIndex < safeVariantIndex) {
          setActiveVariantIndex(safeVariantIndex - 1);
        } else if (variantIndex === safeVariantIndex) {
          setActiveVariantIndex(Math.max(0, variantIndex - 1));
        }
        setSelectedSectionIndex(null);
        setFormValue(null);
        setActiveResolveType(null);
        setFieldBreadcrumbs([]);
        setRuleFormValue(null);
        setRuleResolveType(null);
      },
      orphanMatcherBlockKey,
    );
  };

  /**
   * Stop the page being multivariate: the kept variant becomes the page. Its
   * rule goes with the wrapper — there is nothing left to match against — so
   * re-ruling it Default is what lets the shared builder collapse `sections`
   * back to the plain array it was before the first variant was added.
   */
  const handleRemoveAllPageVariants = () => {
    const discarded = pageVariants
      .map((variant, index) => ({ variant, index }))
      .filter(({ variant }) => !isDefaultVariantRule(variant.rule))
      .map(({ variant }) =>
        getSavedMatcherBlockKey(
          variant.rule,
          decofile ?? {},
          meta ?? undefined,
        ),
      )
      .filter((key): key is string => !!key);

    mutatePageVariants(
      (variants) => {
        const keepIndex = pickVariantToKeepIndex({ variants });
        const kept = variants[keepIndex];
        if (!kept) return null;
        return [{ ...kept, rule: defaultVariantRule(meta) }];
      },
      () => {
        setActiveVariantIndex(0);
        setSelectedSectionIndex(null);
        setFormValue(null);
        setActiveResolveType(null);
        setFieldBreadcrumbs([]);
        setRuleFormValue(null);
        setRuleResolveType(null);
        setManagingVariants(false);
      },
      discarded,
    );
  };

  const handleDuplicatePageVariant = (variantIndex: number) => {
    const campaign = campaignForCopy(pageVariants[variantIndex]?.rule);
    if (campaign === "loading") return;
    let copyIndex = variantIndex + 1;
    mutatePageVariants(
      (variants) => {
        copyIndex = duplicateVariantIndex(
          variants,
          variantIndex,
          protocolProject,
        );
        const next = duplicatePageVariantEntry(
          variants,
          variantIndex,
          protocolProject,
        );
        if (next && campaign) {
          next[copyIndex] = {
            ...next[copyIndex],
            rule: namedRule(campaign.kind, campaign.name),
          };
        }
        return next;
      },
      () => {
        // Land the user on the freshly-created clone.
        setActiveVariantIndex(copyIndex);
        setSelectedSectionIndex(null);
        setFormValue(null);
        setActiveResolveType(null);
        setFieldBreadcrumbs([]);
        setRuleFormValue(null);
        setRuleResolveType(null);
      },
      null,
      campaign,
    );
  };

  const handleRenamePageVariant = async (
    variantIndex: number,
    nextName: string,
  ) => {
    cancelPendingRuleSaves();
    // Also cancel a pending section-field autosave — it reads the current
    // variant's sections fresh via latestRef when it fires and writes the
    // whole page block. This function itself persists a `sections` snapshot
    // taken now, so a still-pending timer firing during the awaits below
    // would have its write clobbered by this stale snapshot.
    if (debounceRef.current) {
      clearTimeout(debounceRef.current);
      debounceRef.current = null;
    }
    waitingFormSavesRef.current.clear();

    const pageKey = latestRef.current.activePageKey;
    const latestDecofile: Record<string, unknown> = latestRef.current.decofile;
    if (!pageKey) return;

    const fullPageData = latestDecofile[pageKey] as Record<string, unknown>;
    const current = fullPageData.sections;
    if (!current || typeof current !== "object" || Array.isArray(current))
      return;
    const obj = current as Record<string, unknown>;
    if (!Array.isArray(obj.variants)) return;

    const variants = [...(obj.variants as Array<Record<string, unknown>>)];
    const target = variants[variantIndex];
    if (!target?.rule || typeof target.rule !== "object") {
      toast.error(t("sectionsEditor.sectionsEditor.variantHasNoMatcherRule"));
      return;
    }
    const targetRule = target.rule as Record<string, unknown>;

    const trimmed = nextName.trim();
    setRenameVariantPending(true);

    try {
      if (!trimmed) {
        if (!isSavedMatcherBlockReference(targetRule, latestDecofile, meta)) {
          setRenameVariantIndex(null);
          return;
        }

        const blockKey = (targetRule.__resolveType as string) ?? "";
        variants[variantIndex] = {
          ...target,
          rule: inlineMatcherRule(targetRule, latestDecofile, meta),
        };

        const projectedDecofile = {
          ...latestDecofile,
          [pageKey]: { ...fullPageData, sections: { ...obj, variants } },
        };

        await saveBlock.mutateAsync({
          blockKey: pageKey,
          data: projectedDecofile[pageKey] as Record<string, unknown>,
        });
        await cleanupOrphanMatcherBlock(blockKey, projectedDecofile);
        setRenameVariantIndex(null);
        onSaved?.();
        return;
      }

      const unwrapped = unwrapMatcherRule(targetRule, latestDecofile, meta);
      if (!unwrapped) {
        toast.error(
          t("sectionsEditor.sectionsEditor.couldNotReadVariantMatcherRule"),
        );
        return;
      }

      if (
        unwrapped.blockKey &&
        !namedRuleKindOfMatcher(unwrapped.resolveType)
      ) {
        await saveBlock.mutateAsync({
          blockKey: unwrapped.blockKey,
          data: buildMatcherBlockData(
            unwrapped.resolveType,
            unwrapped.data,
            trimmed,
          ),
        });
        setRenameVariantIndex(null);
        onSaved?.();
        return;
      }

      const blockId = suggestBlockId(trimmed);
      // The label it already has (a saved test or campaign rule's key).
      if (blockId === unwrapped.blockKey) {
        setRenameVariantIndex(null);
        return;
      }
      const validationError = validateBlockId(blockId, latestDecofile, meta);
      if (validationError) {
        toast.error(validationError);
        return;
      }

      const blockData = buildMatcherBlockData(
        unwrapped.resolveType,
        unwrapped.data,
        trimmed,
      );

      let createdBlockId: string | null = null;
      let keptTheirs = false;
      try {
        const created = await saveBlock.mutateAsync({
          blockKey: blockId,
          data: blockData,
          create: true,
        });
        // Their block, kept in the reconcile flow, is never rolled back.
        keptTheirs = keptTheirVersion(created);
        createdBlockId = keptTheirs ? null : blockId;
        variants[variantIndex] = {
          ...target,
          rule: buildMatcherBlockReference(blockId),
        };
        await saveBlock.mutateAsync({
          blockKey: pageKey,
          data: {
            ...fullPageData,
            sections: { ...obj, variants },
          },
        });
        createdBlockId = null;
      } catch (err) {
        if (createdBlockId) {
          await deleteBlock
            .mutateAsync({ blockKey: createdBlockId })
            .catch(() => {});
        }
        throw err;
      }

      setRenameVariantIndex(null);
      // Kept the block someone else created first: the save's toast says so.
      if (!keptTheirs) {
        toast.success(
          t("sectionsEditor.sectionsEditor.savedMatcherAsGlobalBlock", {
            trimmed,
          }),
        );
      }
      onSaved?.();
    } catch (err) {
      toast.error(t("sectionsEditor.sectionsEditor.failedToRenameVariant"), {
        description: errorDetailsDescription(t, errorDetail(err)),
      });
    } finally {
      setRenameVariantPending(false);
    }
  };

  /**
   * Section-variant analogue of handleRenamePageVariant: naming a section
   * variant promotes its inline matcher to a global block and points the rule
   * at it; clearing the name inlines the matcher again.
   */
  const handleRenameSectionVariant = async (
    variantIndex: number,
    nextName: string,
  ) => {
    cancelPendingRuleSaves();
    // Also cancel a pending section-field autosave — it targets the same
    // section's `rawSections[index]` and this function persists a
    // `latestRawSections` snapshot taken now, so a still-pending timer firing
    // during the awaits below would have its write clobbered by this stale
    // snapshot.
    if (debounceRef.current) {
      clearTimeout(debounceRef.current);
      debounceRef.current = null;
    }
    waitingFormSavesRef.current.clear();

    const {
      selectedSectionIndex: sectionIndex,
      rawSections: latestRawSections,
      parsedSections: latestParsedSections,
      decofile: latestDecofile,
      activePageKey: pageKey,
      pageVariants: latestVariants,
      variantIndex: latestVariantIndex,
    } = latestRef.current;
    if (sectionIndex === null || !pageKey) return;

    const rawSection = latestRawSections[sectionIndex];
    const parsed = latestParsedSections[sectionIndex];
    if (!rawSection || !parsed?.isMultivariate) return;

    const mvObj = getMultivariateSectionObject(rawSection, parsed);
    if (!mvObj) return;

    const variants = (mvObj.variants as Array<Record<string, unknown>>) ?? [];
    const target = variants[variantIndex];
    if (!target?.rule || typeof target.rule !== "object") {
      toast.error(t("sectionsEditor.sectionsEditor.variantHasNoMatcherRule"));
      return;
    }
    const targetRule = target.rule as Record<string, unknown>;

    const trimmed = nextName.trim();
    setRenameVariantPending(true);

    const persistSectionVariants = async (
      nextVariants: Array<Record<string, unknown>>,
    ): Promise<Record<string, unknown>> => {
      const updatedMvObj = { ...mvObj, variants: nextVariants };
      const updatedSections = [...latestRawSections];
      updatedSections[sectionIndex] = rebuildSectionWithMultivariate(
        rawSection,
        parsed,
        updatedMvObj,
      );
      const fullPageData = buildPageDataWithSections(
        latestDecofile,
        pageKey,
        updatedSections,
        latestVariantIndex,
        latestVariants,
      );
      await saveBlock.mutateAsync({ blockKey: pageKey, data: fullPageData });
      return { ...latestDecofile, [pageKey]: fullPageData };
    };

    try {
      if (!trimmed) {
        if (!isSavedMatcherBlockReference(targetRule, latestDecofile, meta)) {
          setRenameSectionVariantIndex(null);
          return;
        }
        const blockKey = (targetRule.__resolveType as string) ?? "";
        const nextVariants = [...variants];
        nextVariants[variantIndex] = {
          ...target,
          rule: inlineMatcherRule(targetRule, latestDecofile, meta),
        };
        const projectedDecofile = await persistSectionVariants(nextVariants);
        await cleanupOrphanMatcherBlock(blockKey, projectedDecofile);
        setRenameSectionVariantIndex(null);
        onSaved?.();
        return;
      }

      const unwrapped = unwrapMatcherRule(targetRule, latestDecofile, meta);
      if (!unwrapped) {
        toast.error(
          t("sectionsEditor.sectionsEditor.couldNotReadVariantMatcherRule"),
        );
        return;
      }

      if (
        unwrapped.blockKey &&
        !namedRuleKindOfMatcher(unwrapped.resolveType)
      ) {
        await saveBlock.mutateAsync({
          blockKey: unwrapped.blockKey,
          data: buildMatcherBlockData(
            unwrapped.resolveType,
            unwrapped.data,
            trimmed,
          ),
        });
        setRenameSectionVariantIndex(null);
        onSaved?.();
        return;
      }

      const blockId = suggestBlockId(trimmed);
      // The label it already has (a saved test or campaign rule's key).
      if (blockId === unwrapped.blockKey) {
        setRenameSectionVariantIndex(null);
        return;
      }
      const validationError = validateBlockId(blockId, latestDecofile, meta);
      if (validationError) {
        toast.error(validationError);
        return;
      }

      const blockData = buildMatcherBlockData(
        unwrapped.resolveType,
        unwrapped.data,
        trimmed,
      );

      let createdBlockId: string | null = null;
      let keptTheirs = false;
      try {
        const created = await saveBlock.mutateAsync({
          blockKey: blockId,
          data: blockData,
          create: true,
        });
        // Their block, kept in the reconcile flow, is never rolled back.
        keptTheirs = keptTheirVersion(created);
        createdBlockId = keptTheirs ? null : blockId;
        const nextVariants = [...variants];
        nextVariants[variantIndex] = {
          ...target,
          rule: buildMatcherBlockReference(blockId),
        };
        await persistSectionVariants(nextVariants);
        createdBlockId = null;
      } catch (err) {
        if (createdBlockId) {
          await deleteBlock
            .mutateAsync({ blockKey: createdBlockId })
            .catch(() => {});
        }
        throw err;
      }

      setRenameSectionVariantIndex(null);
      // Kept the block someone else created first: the save's toast says so.
      if (!keptTheirs) {
        toast.success(
          t("sectionsEditor.sectionsEditor.savedMatcherAsGlobalBlock", {
            trimmed,
          }),
        );
      }
      onSaved?.();
    } catch (err) {
      toast.error(t("sectionsEditor.sectionsEditor.failedToRenameVariant"), {
        description: errorDetailsDescription(t, errorDetail(err)),
      });
    } finally {
      setRenameVariantPending(false);
    }
  };

  /**
   * Whole-block save for the global-block form. The form renders `formValue`,
   * so show `data` right away; a failed save restores `previous` if still shown.
   */
  const saveWholeGlobalBlock = async (
    blockKey: string,
    previous: Record<string, unknown>,
    data: Record<string, unknown>,
  ) => {
    setFormValue(data);
    try {
      await saveBlock.mutateAsync({ blockKey, data });
    } catch (err) {
      setFormValue((current) => (current === data ? previous : current));
      throw err;
    }
  };

  /**
   * Rename a variant's matcher inside a directly-opened section-multivariate
   * flag (global-block mode), where the wrapper value IS the whole block. The
   * awaited whole-block save is authoritative (not the wrapper's debounced
   * onChange), so there is never a persisted dangling matcher reference.
   */
  const handleRenameFieldVariantMatcher = async (
    wrapperValue: Record<string, unknown>,
    variantIndex: number,
    nextName: string,
  ) => {
    cancelPendingRuleSaves();
    if (debounceRef.current) {
      clearTimeout(debounceRef.current);
      debounceRef.current = null;
    }
    waitingFormSavesRef.current.clear();

    const { activePageKey: blockKey, decofile: latestDecofile } =
      latestRef.current;
    if (!blockKey) return;

    const variants = Array.isArray(wrapperValue.variants)
      ? [...(wrapperValue.variants as Array<Record<string, unknown>>)]
      : [];
    const target = variants[variantIndex];
    const targetRule =
      target?.rule && typeof target.rule === "object"
        ? (target.rule as Record<string, unknown>)
        : undefined;

    const persistWrapper = async (
      nextVariants: Array<Record<string, unknown>>,
    ): Promise<Record<string, unknown>> => {
      const data = { ...wrapperValue, variants: nextVariants };
      await saveWholeGlobalBlock(blockKey, wrapperValue, data);
      return { ...latestDecofile, [blockKey]: data };
    };

    const action = planVariantMatcherRename(
      targetRule,
      nextName,
      latestDecofile,
      meta,
    );

    if (action.kind === "noop") return;
    if (action.kind === "error") {
      toast.error(
        action.reason === "no-matcher-rule"
          ? t("sectionsEditor.sectionsEditor.variantHasNoMatcherRule")
          : action.reason === "unreadable-rule"
            ? t("sectionsEditor.sectionsEditor.couldNotReadVariantMatcherRule")
            : (action.message ??
              t("sectionsEditor.sectionsEditor.failedToRenameVariant")),
      );
      return;
    }

    setRenameVariantPending(true);
    try {
      if (action.kind === "inline") {
        const nextVariants = [...variants];
        nextVariants[variantIndex] = { ...target, rule: action.inlinedRule };
        const projected = await persistWrapper(nextVariants);
        await cleanupOrphanMatcherBlock(action.blockKey, projected);
        onSaved?.();
        return;
      }

      if (action.kind === "updateBlock") {
        await saveBlock.mutateAsync({
          blockKey: action.blockKey,
          data: action.blockData,
        });
        onSaved?.();
        return;
      }

      // Persist the block before its reference; roll back if the second fails.
      let createdBlockId: string | null = null;
      let keptTheirs = false;
      try {
        const created = await saveBlock.mutateAsync({
          blockKey: action.blockId,
          data: action.blockData,
          create: true,
        });
        // Their block, kept in the reconcile flow, is never rolled back.
        keptTheirs = keptTheirVersion(created);
        createdBlockId = keptTheirs ? null : action.blockId;
        const nextVariants = [...variants];
        nextVariants[variantIndex] = { ...target, rule: action.reference };
        await persistWrapper(nextVariants);
        createdBlockId = null;
      } catch (err) {
        if (createdBlockId) {
          await deleteBlock
            .mutateAsync({ blockKey: createdBlockId })
            .catch(() => {});
        }
        throw err;
      }
      // Kept the block someone else created first: the save's toast says so.
      if (!keptTheirs) {
        toast.success(
          t("sectionsEditor.sectionsEditor.savedMatcherAsGlobalBlock", {
            trimmed: nextName.trim(),
          }),
        );
      }
      onSaved?.();
    } catch (err) {
      toast.error(t("sectionsEditor.sectionsEditor.failedToRenameVariant"), {
        description: errorDetailsDescription(t, errorDetail(err)),
      });
    } finally {
      setRenameVariantPending(false);
    }
  };

  /**
   * Point a directly-opened section-multivariate variant at an existing saved
   * global matcher block (on v7, deleting the previously-referenced block if
   * it becomes orphaned). Whole-block analogue of
   * handleSectionVariantSelectGlobal.
   */
  const handleFieldVariantSelectGlobal = async (
    wrapperValue: Record<string, unknown>,
    variantIndex: number,
    blockKey: string,
  ) => {
    cancelPendingRuleSaves();
    if (debounceRef.current) {
      clearTimeout(debounceRef.current);
      debounceRef.current = null;
    }
    waitingFormSavesRef.current.clear();

    const { activePageKey: targetBlockKey, decofile: latestDecofile } =
      latestRef.current;
    if (!targetBlockKey) return;

    const variants = Array.isArray(wrapperValue.variants)
      ? [...(wrapperValue.variants as Array<Record<string, unknown>>)]
      : [];
    const target = variants[variantIndex];
    if (!target) return;

    const prevBlockKey = getSavedMatcherBlockKey(
      target.rule as Record<string, unknown> | undefined,
      latestDecofile,
      meta,
    );
    variants[variantIndex] = {
      ...target,
      rule: buildMatcherBlockReference(blockKey),
    };
    const data = { ...wrapperValue, variants };
    const projected = { ...latestDecofile, [targetBlockKey]: data };

    try {
      await saveWholeGlobalBlock(targetBlockKey, wrapperValue, data);
      if (prevBlockKey && prevBlockKey !== blockKey) {
        await cleanupOrphanMatcherBlock(prevBlockKey, projected);
      }
      onSaved?.();
    } catch (err) {
      toast.error(t("sectionsEditor.sectionsEditor.couldNotApplySavedRule"), {
        description: errorDetailsDescription(t, errorDetail(err)),
      });
    }
  };

  /**
   * A variant's rule inside a directly-opened section flag (global-block
   * mode) names a test or campaign: the whole block and, for a new name, the
   * `experiments`/`campaigns` block in one guarded save.
   */
  const handleFieldVariantPickNamedRule = async (
    wrapperValue: Record<string, unknown>,
    variantIndex: number,
    pick: NamedRulePick,
  ) => {
    cancelPendingRuleSaves();
    if (debounceRef.current) {
      clearTimeout(debounceRef.current);
      debounceRef.current = null;
    }
    waitingFormSavesRef.current.clear();
    const { activePageKey: targetBlockKey, decofile: latestDecofile } =
      latestRef.current;
    if (!targetBlockKey) return false;
    let data: Record<string, unknown> | null = null;
    const saved = await saveNamedRulePick(pick, latestDecofile, (rule) => {
      const variants = Array.isArray(wrapperValue.variants)
        ? [...(wrapperValue.variants as Array<Record<string, unknown>>)]
        : [];
      const target = variants[variantIndex];
      if (!target) return null;
      variants[variantIndex] = { ...target, rule };
      data = { ...wrapperValue, variants };
      return { blockKey: targetBlockKey, data };
    });
    if (!saved || !data) return false;
    setFormValue(data);
    onSaved?.();
    return true;
  };

  const fieldVariantMatcherOps: VariantMatcherOps = {
    rename: handleRenameFieldVariantMatcher,
    selectGlobal: handleFieldVariantSelectGlobal,
    selectNamedRule: handleFieldVariantPickNamedRule,
  };

  const exitSectionEditing = () => {
    clearSectionEditing();
    // Leaving a section drops the variant it pinned in the preview (a v8
    // site's `__variant`), keeping only the page's; v7 keeps main's override.
    if (protocolProject) syncVariantPreviewOverride(null, -1, 0);
  };

  const handleSeoInnerChange = (nextRecord: Record<string, unknown>) => {
    setSeoFormValue(nextRecord);
    schedulePageBlockWrite({ inner: nextRecord });
  };

  const handlePersistRawSeo = (raw: Record<string, unknown> | null) => {
    setSeoRawOverride(raw);
    schedulePageBlockWrite({ raw });
  };

  const clearSeoForm = () => {
    setSeoFormValue(null);
    setSeoFieldBreadcrumbs([]);
  };
  const bumpSeoFormKey = () => setSeoFormResetKey((key) => key + 1);

  /** Leave SEO editing and drop the draft state it accumulated. Shared by the
   *  breadcrumb and by collapsing the SEO accordion item. */
  const exitSeo = () => {
    pageBlockSave.flush();
    setEditingSeo(false);
    setSeoFormValue(null);
    setSeoRawOverride(undefined);
    setSeoFieldBreadcrumbs([]);
    setSeoFormResetKey((key) => key + 1);
    onExitSeo?.();
  };

  const openSeo = () => {
    setManagingVariants(false);
    setManagingSectionVariants(false);
    setSelectedSectionIndex(null);
    setEditingSeo(true);
  };

  const openVariantManager = () => {
    if (editingSeo) exitSeo();
    setSelectedSectionIndex(null);
    setManagingVariants(true);
  };

  /** The same drill-down one level down: keeps the section open behind it. */
  const openSectionVariantManager = () => setManagingSectionVariants(true);

  const handleBreadcrumbClick = (index: number) => {
    if (managingVariants && index === 0) {
      setManagingVariants(false);
      return;
    }
    /** Crumbs are [page, section, "Variants"]: either earlier one leaves the
     *  manager, and the page crumb also closes the section behind it. */
    if (managingSectionVariants && index < 2) {
      setManagingSectionVariants(false);
      if (index === 0) setSelectedSectionIndex(null);
      return;
    }
    if (editingSeo) {
      if (index === 0) {
        exitSeo();
        return;
      }
      if (index === 1) {
        setSeoFieldBreadcrumbs([]);
        setSeoFormResetKey((key) => key + 1);
        return;
      }
      setSeoFieldBreadcrumbs(seoFieldBreadcrumbs.slice(0, index - 1));
      setSeoFormResetKey((key) => key + 1);
      return;
    }

    if (isGlobalBlockMode) {
      setFieldBreadcrumbs(fieldBreadcrumbs.slice(0, index));
      remountOpenForm();
      return;
    }

    if (index === 0) {
      exitSectionEditing();
      return;
    }

    if (index === 1) {
      setFieldBreadcrumbs([]);
      remountOpenForm();
      return;
    }

    // Classic still spends a crumb on the variant, so it sits at index 2 and
    // the field crumbs start one position later than they do in compact.
    const variantCrumbs =
      !compact && isEditingMultivariateSection && activeSectionFlagVariant
        ? 1
        : 0;
    if (variantCrumbs === 1 && index === 2) {
      setFieldBreadcrumbs([]);
      remountOpenForm();
      return;
    }

    setFieldBreadcrumbs(fieldBreadcrumbs.slice(0, index - 1 - variantCrumbs));
  };

  const backButton =
    headerCrumbs.length > 1 ? (
      <button
        type="button"
        onClick={() =>
          handleBreadcrumbClick(
            headerBackTargetIndex(headerCrumbs.length, {
              isMultivariateSectionTop,
            }),
          )
        }
        title={t("sectionsEditor.sectionsEditor.back")}
        aria-label={t("sectionsEditor.sectionsEditor.back")}
        className={cn(
          "shrink-0 inline-flex size-6 items-center justify-center rounded-[var(--studio-control-radius,var(--radius-md))] transition-colors",
          showGlobalBanner
            ? "text-foreground/80 hover:bg-global-section/15"
            : "text-muted-foreground hover:bg-accent hover:text-accent-foreground",
        )}
      >
        <ChevronLeft className="size-4" />
      </button>
    ) : null;

  /** Classic's header: an editable name/path pair at the page root, and a thin
   *  action strip once something is drilled into. Compact replaced both with
   *  one read-only title row — see the `compact` branch in the render. */
  const classicHeader =
    showGlobalBanner || isEditing || editingSeo ? (
      classicShowEditingActions && (
        <div
          className={cn(
            "border-b px-3 py-2.5",
            showGlobalBanner &&
              "border-global-section/22 bg-global-section/12 dark:bg-global-section/16",
          )}
        >
          <div className="flex min-w-0 items-center gap-2 overflow-hidden">
            {!isGlobalBlockMode && hasMultipleVariants && activeVariant && (
              <button
                type="button"
                onClick={exitSectionEditing}
                title={t("sectionsEditor.sectionsEditor.editingInVariant", {
                  variant: activeVariant.label,
                })}
                className={cn(
                  "shrink-0 inline-flex items-center gap-1 rounded-lg h-6 px-1.5 text-xs font-medium cursor-pointer transition-opacity hover:opacity-80",
                  VARIANT_TAB_ACTIVE_CLASS,
                )}
              >
                <VariantTabIcon
                  rule={resolveEffectiveMatcherRule(
                    activeVariant.rule,
                    decofile ?? {},
                    meta ?? undefined,
                  )}
                  matchers={availableMatchers}
                />
                <span className="max-w-[160px] truncate">
                  {activeVariant.label}
                </span>
              </button>
            )}
            <div className="flex-1" />
            {showGlobalBanner && (
              <Tooltip>
                <TooltipTrigger asChild>
                  <span className="shrink-0 cursor-help">
                    <Globe01 className="size-4 text-global-section-fg dark:text-global-section-fg-dark" />
                  </span>
                </TooltipTrigger>
                <TooltipContent side="bottom" className="max-w-[260px]">
                  {t("sectionsEditor.sectionsEditor.globalSectionTooltip")}
                </TooltipContent>
              </Tooltip>
            )}
            {classicCanAddSectionVariant && (
              <AddVariantButton onClick={() => handleAddSectionVariant()} />
            )}
          </div>
          {showGlobalBanner && (
            <p className="mt-1.5 py-1.5 pl-1 text-sm leading-snug text-foreground">
              {t("sectionsEditor.sectionsEditor.globalSectionBanner")}
            </p>
          )}
        </div>
      )
    ) : (
      <div className="flex items-center gap-2 border-b px-3 py-2.5">
        <div className="flex-1 min-w-0">
          <PageHeaderInputs
            pageKey={activePageKey!}
            initialName={activePage!.name}
            initialPath={activePage!.path}
            onFieldChange={savePageField}
            variant="header"
          />
        </div>
        <Tooltip>
          <TooltipTrigger asChild>
            <Button
              type="button"
              variant="ghost"
              size="icon-sm"
              aria-label={t("sectionsEditor.sectionsEditor.editSeo")}
              className="shrink-0"
              onClick={() => setEditingSeo(true)}
            >
              <CreditCardSearch size={14} />
            </Button>
          </TooltipTrigger>
          <TooltipContent side="bottom">
            {t("sectionsEditor.sectionsEditor.editSeo")}
          </TooltipContent>
        </Tooltip>
        <Tooltip>
          <TooltipTrigger asChild>
            <Button
              type="button"
              variant="ghost"
              size="icon-sm"
              aria-label={t("sectionsEditor.sectionsEditor.viewJson")}
              className="shrink-0"
              onClick={() =>
                onViewJsonFile && activePageKey
                  ? onViewJsonFile()
                  : setJsonOpen(true)
              }
            >
              <Code01 size={14} />
            </Button>
          </TooltipTrigger>
          <TooltipContent side="bottom">
            {t("sectionsEditor.sectionsEditor.viewJson")}
          </TooltipContent>
        </Tooltip>
        <AddVariantButton onClick={handleAddPageVariant} />
      </div>
    );

  const variantsPanel = (
    <>
      {hasMultipleVariants && activePageKey && (
        <PageVariantTabs
          listKey={activePageKey}
          variants={pageVariants}
          schedules={pageVariantSchedules}
          activeIndex={safeVariantIndex}
          decofile={decofile ?? {}}
          meta={meta}
          matchers={availableMatchers}
          onSelect={selectPageVariant}
          onReorder={handleReorderPageVariants}
          onRename={setRenameVariantIndex}
          onDuplicate={handleDuplicatePageVariant}
          onDelete={handleDeletePageVariant}
          onAdd={handleAddPageVariant}
        />
      )}
      {hasMultipleVariants && ruleResolveType !== null && (
        <VariantRuleSection className="mt-3">
          <div
            className={cn(
              "space-y-3",
              renameVariantPending && "pointer-events-none opacity-50",
            )}
          >
            <VariantRuleEditor
              currentRt={ruleResolveType}
              currentLabel={resolveVariantRuleLabel(
                activeVariant?.rule,
                decofile ?? {},
                formatMatcher,
                meta ?? undefined,
              )}
              currentGlobalKey={
                getSavedMatcherBlockKey(
                  activeVariant?.rule,
                  decofile ?? {},
                  meta ?? undefined,
                ) ?? undefined
              }
              matchers={availableMatchers}
              globals={availableMatcherGlobals}
              onSelect={handleMatcherTypeChange}
              onSelectGlobal={handlePageVariantSelectGlobal}
              named={namedRulePropsFor(
                activeVariant?.rule,
                handlePageVariantPickNamedRule,
              )}
              namedRow={namedRuleRowState(
                effectiveRule(activeVariant?.rule),
                namedRuleKinds,
              )}
              rule={activeVariant?.rule}
              schema={ruleSchema}
              formValue={ruleFormValue}
              onChange={handleRuleFormChange}
              formKey={`${safeVariantIndex}:${ruleResolveType ?? ""}`}
              formWrapperClassName="space-y-3"
              meta={meta ?? undefined}
              decofile={decofile}
              onSaveReferencedBlock={saveReferencedBlock}
              sandbox={sandbox}
            />
          </div>
        </VariantRuleSection>
      )}
    </>
  );

  /** A section's own variants: the list plus the rule for the active one.
   *  Classic renders this inline above the form; compact gives it the manager
   *  drill-down, so the definition stays shared between them. */
  const sectionVariantsPanel = (
    <>
      <SectionVariantList
        listKey={`${activePageKey ?? ""}:${selectedSectionIndex ?? ""}`}
        variants={sectionFlagVariants.map((variant, index) => ({
          index,
          label: variant.label,
        }))}
        selectedIndex={safeSectionVariantIndex}
        onSelect={handleSelectSectionVariant}
        onRename={setRenameSectionVariantIndex}
        onDuplicate={handleDuplicateSectionVariant}
        onDelete={handleDeleteSectionVariant}
        onRemoveAll={handleRemoveAllSectionVariants}
        onReorder={handleReorderSectionVariant}
        onAdd={() => handleAddSectionVariant()}
      />
      <VariantRuleSection>
        <VariantRuleEditor
          currentRt={sectionRuleResolveType ?? ""}
          currentLabel={resolveVariantRuleLabel(
            activeSectionFlagVariant?.rule,
            decofile ?? {},
            formatMatcher,
            meta ?? undefined,
          )}
          currentGlobalKey={
            getSavedMatcherBlockKey(
              activeSectionFlagVariant?.rule,
              decofile ?? {},
              meta ?? undefined,
            ) ?? undefined
          }
          matchers={availableMatchers}
          globals={availableMatcherGlobals}
          onSelect={handleSectionMatcherTypeChange}
          onSelectGlobal={handleSectionVariantSelectGlobal}
          named={namedRulePropsFor(
            activeSectionFlagVariant?.rule,
            handleSectionVariantPickNamedRule,
          )}
          namedRow={namedRuleRowState(
            effectiveRule(activeSectionFlagVariant?.rule),
            namedRuleKinds,
          )}
          rule={activeSectionFlagVariant?.rule}
          schema={sectionRuleSchema}
          formValue={sectionRuleFormValue}
          onChange={handleSectionRuleFormChange}
          formKey={`${selectedSectionIndex ?? "none"}:${safeSectionVariantIndex}:${sectionRuleResolveType ?? ""}`}
          formWrapperClassName="pt-1"
          meta={meta ?? undefined}
          decofile={decofile}
          onSaveReferencedBlock={saveReferencedBlock}
          sandbox={sandbox}
        />
      </VariantRuleSection>
    </>
  );

  const sectionsPanel = (
    <div className={cn(compact ? "px-2" : "p-2 pt-3")}>
      <SectionList
        listKey={`${activePageKey ?? ""}-${safeVariantIndex}`}
        rawSections={rawSections}
        sections={parsedSections}
        meta={meta}
        decofile={decofile}
        selectedIndex={selectedSectionIndex}
        onSelect={(index) => {
          handleSelectSection(index);
          onSectionPicked?.(index);
        }}
        onReorder={handleReorder}
        onDelete={handleDeleteSection}
        onDuplicate={handleDuplicateSection}
        onMakeReusable={setMakeReusableIndex}
        onToggleHidden={handleToggleHidden}
        onToggleLazy={asyncRenderAvailable ? handleToggleLazy : undefined}
        onAddVariant={handleAddSectionVariant}
        onDetach={handleDetachSection}
        onCopyLink={
          sectionLink
            ? (index) => copyContentLink(sectionLink(index))
            : undefined
        }
        onAddSection={() => setAddSectionOpen(true)}
        canAddSection={canAddSection}
      />
    </div>
  );

  const seoPanel = (
    <div className="min-w-0 max-w-full space-y-4 overflow-x-hidden px-3">
      {activePageKey && activePage && (
        <PageHeaderInputs
          pageKey={activePageKey}
          initialName={activePage.name}
          initialPath={activePage.path}
          onFieldChange={savePageField}
        />
      )}
      {pageData && activePageKey ? (
        <PageSeoForm
          rawSeo={displayRawSeo}
          innerSeo={effectiveInner}
          defaultResolveType={defaultResolveType}
          seoTypesLoading={protocolProject && !meta}
          seoSchema={seoSchema}
          activeResolveType={activeSeoType}
          seoTypeOptions={seoTypeOptions}
          formResetKey={seoFormResetKey}
          siteDefaultSeo={siteDefaultSeo}
          onBreadcrumbChange={setSeoFieldBreadcrumbs}
          onPersistRaw={handlePersistRawSeo}
          onInnerChange={handleSeoInnerChange}
          onClearForm={clearSeoForm}
          onBumpFormKey={bumpSeoFormKey}
          asyncRenderAvailable={asyncRenderAvailable}
        />
      ) : (
        <div className="px-3 py-6 text-center text-xs text-muted-foreground">
          {t("sectionsEditor.sectionsEditor.seoSchemaNotFound")}
        </div>
      )}
    </div>
  );

  /** Classic's SEO screen: the form alone, since the page's name and path are
   *  edited in the header rather than here. */
  const classicSeoBody = (
    <ScrollArea
      key="editor-seo"
      className="flex-1 min-h-0 [&_[data-slot=scroll-area-viewport]>div]:!block"
    >
      <div className="min-w-0 max-w-full overflow-x-hidden px-6 py-4">
        <div className="mx-auto max-w-2xl">
          {pageData && activePageKey ? (
            <PageSeoForm
              rawSeo={displayRawSeo}
              innerSeo={effectiveInner}
              defaultResolveType={defaultResolveType}
              seoTypesLoading={protocolProject && !meta}
              seoSchema={seoSchema}
              activeResolveType={activeSeoType}
              seoTypeOptions={seoTypeOptions}
              formResetKey={seoFormResetKey}
              siteDefaultSeo={siteDefaultSeo}
              onBreadcrumbChange={setSeoFieldBreadcrumbs}
              onPersistRaw={handlePersistRawSeo}
              onInnerChange={handleSeoInnerChange}
              onClearForm={clearSeoForm}
              onBumpFormKey={bumpSeoFormKey}
              asyncRenderAvailable={asyncRenderAvailable}
            />
          ) : (
            <div className="px-3 py-6 text-center text-xs text-muted-foreground">
              {t("sectionsEditor.sectionsEditor.seoSchemaNotFound")}
            </div>
          )}
        </div>
      </div>
    </ScrollArea>
  );

  /** Classic stacks the variant list, its collapsible rule and the sections in
   *  one scroller, with the add button trailing the list rather than pinned. */
  const classicSectionListBody = (
    <ScrollArea
      key="editor-section-list"
      className="flex-1 min-h-0 [&_[data-slot=scroll-area-viewport]>div]:!block"
    >
      {hasMultipleVariants && activePageKey && (
        <PageVariantTabs
          listKey={activePageKey}
          variants={pageVariants}
          schedules={pageVariantSchedules}
          activeIndex={safeVariantIndex}
          decofile={decofile ?? {}}
          meta={meta}
          matchers={availableMatchers}
          onSelect={selectPageVariant}
          onReorder={handleReorderPageVariants}
          onRename={setRenameVariantIndex}
          onDuplicate={handleDuplicatePageVariant}
          onDelete={handleDeletePageVariant}
          onAdd={handleAddPageVariant}
        />
      )}
      {hasMultipleVariants && ruleResolveType !== null && (
        <div
          className={cn(
            "px-3 border-b",
            isVariantRuleOpen ? "pt-3 pb-5 space-y-3" : "py-2",
          )}
        >
          <button
            type="button"
            onClick={() => setIsVariantRuleOpen((v) => !v)}
            className="flex w-full items-center justify-between gap-2 text-left cursor-pointer rounded-[var(--studio-control-radius,var(--radius-sm))] py-0.5 hover:bg-accent"
            aria-expanded={isVariantRuleOpen}
          >
            <span className="text-xs font-medium text-muted-foreground">
              {t("sectionsEditor.sectionsEditor.variantRule")}
            </span>
            {isVariantRuleOpen ? (
              <ChevronUp className="size-3.5 shrink-0 text-muted-foreground" />
            ) : (
              <ChevronDown className="size-3.5 shrink-0 text-muted-foreground" />
            )}
          </button>
          {isVariantRuleOpen && (
            <div
              className={cn(
                "space-y-3",
                renameVariantPending && "pointer-events-none opacity-50",
              )}
            >
              <VariantRuleEditor
                currentRt={ruleResolveType}
                currentLabel={resolveVariantRuleLabel(
                  activeVariant?.rule,
                  decofile ?? {},
                  formatMatcher,
                  meta ?? undefined,
                )}
                currentGlobalKey={
                  getSavedMatcherBlockKey(
                    activeVariant?.rule,
                    decofile ?? {},
                    meta ?? undefined,
                  ) ?? undefined
                }
                matchers={availableMatchers}
                globals={availableMatcherGlobals}
                onSelect={handleMatcherTypeChange}
                onSelectGlobal={handlePageVariantSelectGlobal}
                named={namedRulePropsFor(
                  activeVariant?.rule,
                  handlePageVariantPickNamedRule,
                )}
                namedRow={namedRuleRowState(
                  effectiveRule(activeVariant?.rule),
                  namedRuleKinds,
                )}
                rule={activeVariant?.rule}
                schema={ruleSchema}
                formValue={ruleFormValue}
                onChange={handleRuleFormChange}
                formKey={`${safeVariantIndex}:${ruleResolveType ?? ""}`}
                formWrapperClassName="space-y-3"
                meta={meta ?? undefined}
                decofile={decofile}
                onSaveReferencedBlock={saveReferencedBlock}
                sandbox={sandbox}
              />
            </div>
          )}
        </div>
      )}
      {sectionsPanel}
    </ScrollArea>
  );

  return (
    <BlocksSiteEditorProvider value={protocolProject}>
      <HeaderSlotProvider>
        <div className="flex h-full min-w-0 w-full flex-col">
          {!compact && backButton && (
            <div className="flex min-w-0 shrink-0 items-center gap-2 px-3 py-2">
              {backButton}
            </div>
          )}
          {/* Compact contributes even a lone crumb, since the page header is the
          only place the page name shows there. Classic renders the trail in
          place, and at the page root that lone crumb would just repeat the
          name already sitting in the panel's own name field. */}
          {(compact || headerCrumbs.length > 1) && (
            <BlockBreadcrumbs
              crumbs={headerCrumbs}
              onSelect={handleBreadcrumbClick}
              onSelectRoot={() => {
                pageBlockSave.flush();
                if (onSelectRoot) onSelectRoot();
                else handleBreadcrumbClick(0);
              }}
            />
          )}
          {/* Compact's page header — one row, every state. What changes between
          them is which pieces are present, never where they sit. Classic's
          header is a different shape entirely and lives in `classicHeader`. */}
          <div className="shrink-0">
            {!compact ? (
              classicHeader
            ) : (
              <div
                className={cn(
                  "flex items-center gap-2 border-b px-3 py-2.5",
                  showGlobalBanner &&
                    "border-global-section/22 bg-global-section/12 dark:bg-global-section/16",
                )}
              >
                {compact && backButton}
                {showGlobalBanner && (
                  <Tooltip>
                    <TooltipTrigger asChild>
                      <span className="shrink-0 cursor-help">
                        <Globe01 className="size-4 text-global-section-fg dark:text-global-section-fg-dark" />
                      </span>
                    </TooltipTrigger>
                    <TooltipContent side="bottom" className="max-w-[260px]">
                      {t("sectionsEditor.sectionsEditor.globalSectionTooltip")}
                    </TooltipContent>
                  </Tooltip>
                )}
                <div className="flex min-w-16 flex-1 flex-col leading-tight">
                  <span className="truncate text-sm font-semibold">
                    {headerTitle}
                  </span>
                  {headerSubtitle && (
                    <span className="truncate text-xs text-muted-foreground">
                      {headerSubtitle}
                    </span>
                  )}
                </div>
                {/* The variant control always describes the block that is open, so a
              section never advertises the page variant it was reached through.
              The breadcrumb carries that. */}
                {atPanelRoot && hasMultipleVariants && activeVariant && (
                  <VariantSelect
                    variants={pageVariants}
                    schedules={pageVariantSchedules}
                    activeIndex={safeVariantIndex}
                    onSelect={selectPageVariant}
                    onManage={openVariantManager}
                    onRemoveAll={handleRemoveAllPageVariants}
                  />
                )}
                {/* The same select one level down, for the open section's own
              variants. Hidden once a nested field is open, where the focused
              form owns the panel. */}
                {showSectionVariantSelect && (
                  <VariantSelect
                    variants={sectionFlagVariants}
                    schedules={sectionVariantSchedules}
                    activeIndex={safeSectionVariantIndex}
                    onSelect={handleSelectSectionVariant}
                    onManage={openSectionVariantManager}
                    onRemoveAll={handleRemoveAllSectionVariants}
                  />
                )}
                {/* Without variants there is no select to add from, so the page
              still needs its own entry point — in the same slot the select
              would occupy, never after the tools. */}
                {atPanelRoot && !hasMultipleVariants && (
                  <AddVariantButton onClick={handleAddPageVariant} />
                )}
                {showAddSectionVariant && (
                  <AddVariantButton onClick={() => handleAddSectionVariant()} />
                )}
                {/* A field that has taken over the panel puts its own control
                here — see `header-slot.tsx`. */}
                <HeaderSlotTarget />
                {atPanelRoot && (
                  <>
                    <Tooltip>
                      <TooltipTrigger asChild>
                        <Button
                          type="button"
                          variant="outline"
                          size="icon-sm"
                          aria-label={t(
                            "sectionsEditor.sectionsEditor.editSeo",
                          )}
                          className="shrink-0"
                          onClick={openSeo}
                        >
                          <CreditCardSearch size={14} />
                        </Button>
                      </TooltipTrigger>
                      <TooltipContent side="bottom">
                        {t("sectionsEditor.sectionsEditor.editSeo")}
                      </TooltipContent>
                    </Tooltip>
                    {/* Only when nothing outside owns the JSON view. Inside the
                  preview the toolbar carries it. */}
                    {!onViewJsonFile && (
                      <Tooltip>
                        <TooltipTrigger asChild>
                          <Button
                            type="button"
                            variant="outline"
                            size="icon-sm"
                            aria-label={t(
                              "sectionsEditor.sectionsEditor.viewJson",
                            )}
                            className="shrink-0"
                            onClick={() => setJsonOpen(true)}
                          >
                            <Code01 size={14} />
                          </Button>
                        </TooltipTrigger>
                        <TooltipContent side="bottom">
                          {t("sectionsEditor.sectionsEditor.viewJson")}
                        </TooltipContent>
                      </Tooltip>
                    )}
                  </>
                )}
              </div>
            )}
          </div>

          {waitingChoice && (
            <FormConflictDialog
              key={conflictDialogKey(waitingChoice.formBase)}
              open
              fields={conflictFields(
                waitingChoice.plan,
                waitingChoice.target.schema,
              )}
              choices={waitingChoice.choices}
              changedAgain={waitingChoice.changedAgain}
              author={conflictAuthor ?? null}
              authorPending={conflictAuthor === undefined}
              // Hosted v8: "Demo 2 changed the Headline", as the block
              // windows name a field; elsewhere as before.
              fieldsAsLabeled={hostedConflictDraft !== null}
              fresh={waitingChoice.fresh}
              // v8: the burst typed as it opens goes on into the field. v7:
              // as before, the dialog takes the keystrokes.
              keepTyping={protocolProject}
              onChoose={(pointer, choice) =>
                setConflictChoices({
                  ...waitingChoice.choices,
                  [pointer]: choice,
                })
              }
              onApply={applyFormConflict}
            />
          )}

          {/* Drill-down: section form or global-block form, else the panel accordion */}
          {managingSectionVariants ? (
            <VariantsManagerScreen
              key="editor-section-variants"
              onAdd={() => handleAddSectionVariant()}
            >
              {sectionVariantsPanel}
            </VariantsManagerScreen>
          ) : isEditing ? (
            <ScrollArea
              key="editor-section-form"
              viewportRef={fieldScrollRef}
              onBlur={handleFormBlur}
              className="flex-1 min-h-0 [&_[data-slot=scroll-area-viewport]>div]:!block"
            >
              {/* Classic only: compact moves these into the header select and the variant manager. */}
              {!compact &&
                isEditingMultivariateSection &&
                sectionFlagVariants.length > 0 &&
                fieldBreadcrumbs.length === 0 &&
                sectionVariantsPanel}
              <NamedRuleFieldProvider value={namedRuleFieldSupport}>
                <RootVariantFocusProvider
                  value={
                    isGlobalBlockMode && protocolProject
                      ? rootVariantFocus
                      : null
                  }
                >
                  <FieldLinkProvider value={fieldLink}>
                    <SchemaFormPanel
                      activeSchema={activeSchema}
                      formValue={formValue}
                      formResetKey={formResetKey}
                      onFormChange={handleFormChange}
                      onBreadcrumbChange={setFieldBreadcrumbs}
                      breadcrumbPath={fieldBreadcrumbs}
                      emptyMessage={t(
                        "sectionsEditor.sectionsEditor.noEditableFieldsForVariant",
                      )}
                      meta={meta}
                      decofile={decofile}
                      onSaveReferencedBlock={saveReferencedBlock}
                      sandbox={sandbox}
                      previewBaseUrl={sectionPreviewBase}
                      onRequestAddSection={handleRequestAddSection}
                      onVariantMatcherOp={
                        isGlobalBlockMode ? fieldVariantMatcherOps : undefined
                      }
                      expansion={formExpansionStore}
                    />
                  </FieldLinkProvider>
                </RootVariantFocusProvider>
              </NamedRuleFieldProvider>
            </ScrollArea>
          ) : isGlobalBlockMode ? (
            <ScrollArea
              key="editor-global-block"
              viewportRef={fieldScrollRef}
              onBlur={handleFormBlur}
              className="flex-1 min-h-0 [&_[data-slot=scroll-area-viewport]>div]:!block"
            >
              <NamedRuleFieldProvider value={namedRuleFieldSupport}>
                <RootVariantFocusProvider
                  value={
                    isGlobalBlockMode && protocolProject
                      ? rootVariantFocus
                      : null
                  }
                >
                  <FieldLinkProvider value={fieldLink}>
                    <SchemaFormPanel
                      activeSchema={activeSchema}
                      formValue={formValue}
                      formResetKey={formResetKey}
                      onFormChange={handleFormChange}
                      onBreadcrumbChange={setFieldBreadcrumbs}
                      breadcrumbPath={fieldBreadcrumbs}
                      emptyMessage={t(
                        "sectionsEditor.sectionsEditor.noEditableFieldsForGlobalBlock",
                      )}
                      meta={meta}
                      decofile={decofile}
                      onSaveReferencedBlock={saveReferencedBlock}
                      sandbox={sandbox}
                      previewBaseUrl={sectionPreviewBase}
                      onRequestAddSection={handleRequestAddSection}
                      expansion={formExpansionStore}
                    />
                  </FieldLinkProvider>
                </RootVariantFocusProvider>
              </NamedRuleFieldProvider>
            </ScrollArea>
          ) : editingSeo ? (
            compact ? (
              <ScrollArea
                key="editor-seo"
                className="flex-1 min-h-0 [&_[data-slot=scroll-area-viewport]>div]:!block"
              >
                <div className="p-3">{seoPanel}</div>
              </ScrollArea>
            ) : (
              classicSeoBody
            )
          ) : managingVariants ? (
            <VariantsManagerScreen
              key="editor-variants"
              onAdd={handleAddPageVariant}
            >
              {variantsPanel}
            </VariantsManagerScreen>
          ) : compact ? (
            <div
              key="editor-section-list"
              className="flex min-h-0 flex-1 flex-col"
            >
              <ScrollArea className="flex-1 min-h-0 [&_[data-slot=scroll-area-viewport]>div]:!block">
                <div className="py-2">{sectionsPanel}</div>
              </ScrollArea>
              <div className="shrink-0 border-t p-2">
                <AddSectionButton
                  canAddSection={canAddSection}
                  onAddSection={() => setAddSectionOpen(true)}
                />
              </div>
            </div>
          ) : (
            classicSectionListBody
          )}

          <MakeReusableModal
            open={makeReusableIndex !== null}
            onOpenChange={(open) => {
              if (!open) setMakeReusableIndex(null);
            }}
            defaultBlockId={
              makeReusableIndex !== null
                ? suggestBlockId(parsedSections[makeReusableIndex]?.label ?? "")
                : ""
            }
            isPending={saveBlock.isPending}
            onSubmit={handleMakeReusableSubmit}
          />

          {galleryAvailable && (
            <AddSectionModal
              open={addSectionOpen}
              onOpenChange={(open) => {
                setAddSectionOpen(open);
                if (!open) pendingAppendRef.current = null;
              }}
              meta={meta}
              decofile={decofile}
              previewBaseUrl={sectionPreviewBase}
              onSelect={handleSelectSectionFromModal}
            />
          )}

          {jsonOpen && activePageKey && decofile && (
            <PageJsonDialog
              open={jsonOpen}
              onOpenChange={setJsonOpen}
              pageKey={activePageKey}
              decofile={decofile}
            />
          )}

          {renameVariantIndex !== null && (
            <VariantRenameDialog
              open
              initialName={
                isSavedMatcherBlockReference(
                  pageVariants[renameVariantIndex]?.rule,
                  decofile ?? {},
                  meta ?? undefined,
                )
                  ? resolveVariantRuleLabel(
                      pageVariants[renameVariantIndex]?.rule,
                      decofile ?? {},
                      formatMatcher,
                      meta ?? undefined,
                    )
                  : ""
              }
              autoLabel={formatMatcher(
                resolveEffectiveMatcherRule(
                  pageVariants[renameVariantIndex]?.rule,
                  decofile ?? {},
                  meta ?? undefined,
                ),
              )}
              isPending={renameVariantPending}
              onSubmit={async (name) => {
                await handleRenamePageVariant(renameVariantIndex, name);
              }}
              onOpenChange={(open) => {
                if (!open && !renameVariantPending) setRenameVariantIndex(null);
              }}
            />
          )}

          {renameSectionVariantIndex !== null && (
            <VariantRenameDialog
              open
              initialName={
                isSavedMatcherBlockReference(
                  sectionFlagVariants[renameSectionVariantIndex]?.rule,
                  decofile ?? {},
                  meta ?? undefined,
                )
                  ? resolveVariantRuleLabel(
                      sectionFlagVariants[renameSectionVariantIndex]?.rule,
                      decofile ?? {},
                      formatMatcher,
                      meta ?? undefined,
                    )
                  : ""
              }
              autoLabel={formatMatcher(
                resolveEffectiveMatcherRule(
                  sectionFlagVariants[renameSectionVariantIndex]?.rule,
                  decofile ?? {},
                  meta ?? undefined,
                ),
              )}
              isPending={renameVariantPending}
              onSubmit={async (name) => {
                await handleRenameSectionVariant(
                  renameSectionVariantIndex,
                  name,
                );
              }}
              onOpenChange={(open) => {
                if (!open && !renameVariantPending)
                  setRenameSectionVariantIndex(null);
              }}
            />
          )}
        </div>
      </HeaderSlotProvider>
    </BlocksSiteEditorProvider>
  );
}
