import { type Ref, useRef, useState } from "react";
import {
  errorDetail,
  errorDetailsDescription,
} from "@/components/sections-editor/site-editor-toast.tsx";
import type { RepoToolTarget } from "@/lib/repository-binding.ts";
import { LAYOUT_TOUR_ANCHORS } from "@/components/layout-tour/anchors";
import { Button } from "@decocms/ui/components/button.tsx";
import { cn } from "@decocms/ui/lib/utils.ts";
import { INSET_FOCUS_RING } from "@decocms/ui/lib/focus-ring.ts";
import {
  Popover,
  PopoverContent,
  PopoverTrigger,
} from "@decocms/ui/components/popover.tsx";
import {
  Tooltip,
  TooltipContent,
  TooltipTrigger,
} from "@decocms/ui/components/tooltip.tsx";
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
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
} from "@decocms/ui/components/dropdown-menu.tsx";
import {
  Command,
  CommandEmpty,
  CommandGroup,
  CommandInput,
  CommandItem,
  CommandList,
} from "@decocms/ui/components/command.tsx";
import { SearchInput } from "@decocms/ui/components/search-input.tsx";
import { Tabs, TabsList, TabsTrigger } from "@decocms/ui/components/tabs.tsx";
import {
  ChevronDown,
  ChevronLeft,
  ChevronRight,
  Code01,
  CpuChip01,
  DotsVertical,
  Edit01,
  GitBranch01,
  GitPullRequest,
  Plus,
  Trash01,
} from "@untitledui/icons";
import { nextDraftName } from "@decocms/shared/draft-name";
import {
  branchDraftKind,
  type DraftKind,
  draftNameKey,
  siblingDraft,
} from "@/lib/draft-kind";
import type { SandboxMap } from "@/sdk";
import { useMembersQuery } from "@/hooks/use-members";
import { useLocalPreviewUrl } from "@/hooks/use-local-preview-url";
import { useDecoServeConnection } from "@/hooks/use-deco-serve-connection";
import { useInfiniteScroll } from "@/hooks/use-infinite-scroll";
import { useBlogView } from "@/hooks/use-blog-view";
import { useDebouncedValue } from "@/hooks/use-debounced-value";
import { useSessionRuntime } from "@/hooks/use-session-runtime";
import { useT } from "@/i18n/use-t.ts";
import { toast } from "sonner";
import { useQueryClient } from "@tanstack/react-query";
import { Spinner } from "@decocms/ui/components/spinner.tsx";
import { pickerCurrent } from "./branch-picker-current.ts";
import { isCodeDraft, pickerRows } from "./branch-picker-rows.ts";
import { decodeHtmlEntities } from "./decode-html-entities.ts";
import { LocalUrlForm } from "./local-url-form.tsx";
import { V8LocalhostRow } from "./localhost-row.tsx";
import { matchesBranchSearch, useBranches } from "./use-branches";
import { pullRequestHasPreview, useOpenPrs } from "./use-pr-data.ts";
import { draftDotClass, draftIconClass } from "./draft-colors";
import {
  type CmsDraft,
  type ProjectDraft,
  useProjectDraft,
  useProjectDraftActions,
  useProjectDraftPages,
} from "./use-project-drafts";
import { useStartDraft } from "./use-start-draft";
import { storeDraftVia, useDiscardStoreDraft } from "./cms-store-drafts";

/** A coding draft's icon in place of its dot; the negative margin keeps the
 *  dot's 8px footprint so names stay aligned with every other row. */
const CODE_ICON_CLASS = "-mx-[3px] h-3.5 w-3.5 shrink-0";

/** A list with more drafts than this can be searched. */
const SEARCH_ABOVE = 8;

/** The selected row's ref: brings it into view once, when it is drawn. */
const scrollToSelected = (row: HTMLDivElement | null) =>
  row?.scrollIntoView({ block: "nearest" });

interface Props {
  virtualMcpId: string;
  /** A Blocks v8 site (its "Blocks v8 site" switch). v7 keeps main's
   *  Local tunnel exactly; only v8 connects a `deco serve`. */
  isV8?: boolean;
  /** Human-readable creator label used to seed the generated branch name. */
  userLabel: string | null | undefined;
  /** The current branch (a draft's branch, or the base). */
  value: string | null | undefined;
  /** The project's production branch. Not listed (read-only); used only for the
   *  current-version label. */
  baseBranch?: string | null;
  /** The base branch holds an editor draft (a hosted Blocks v8 CMS session):
   *  shown as that draft, not as "Production". v7 never sets it. */
  baseIsDraft?: boolean;
  /** Repo scope for the "Advanced" flow (adopt an existing branch/PR as a draft). */
  orgId: string;
  orgSlug: string;
  userId: string;
  target: RepoToolTarget;
  owner: string;
  repo: string;
  sandboxMap: SandboxMap | undefined;
  /** `draft` is the picked stored draft; absent for any other branch. */
  onChange: (branch: string, draft?: Pick<ProjectDraft, "runtime">) => void;
  /** Called instead of `onChange` when a brand-new draft is created, so CMS
   *  projects can start a fresh thread on the new branch. Falls back to
   *  `onChange`. */
  onCreateBranch?: (branch: string) => void;
  /** Adopting an existing branch/PR (the Advanced tabs) means "I want this
   *  branch's CODE" → a sandbox coding session, not a Fast Preview against
   *  production. When provided, the Advanced adopt uses this (a
   *  `createTask({ runtime: "sandbox" })`) instead of `onChange` + a draft. */
  onAdoptBranch?: (branch: string) => void;
  /** Set where an open pull request opens as a pull request draft: a CMS
   *  session on its branch, rendered on its deploy preview, so nothing boots.
   *  The PRs tab names the draft, then hands the branch here. */
  onOpenPullRequestDraft?: (branch: string) => void;
  disabled?: boolean;
  /** When true, picking/creating opens a *new* chat on the branch rather than
   *  switching in place (the current thread's branch is fixed). */
  spawnsNewChat?: boolean;
  /** Chat input collapses the label responsively; header always shows it. */
  placement?: "chat" | "header";
  /** Which drafts the view works on: Blog lists and creates Blog drafts
   *  (`blog-draft-` branches); every other view, the site's. */
  draftKind?: DraftKind;
}

/** Version switcher over {@link useProjectDraftPages}: the curated list of
 *  named, color-coded drafts, the newest first and more as it scrolls, plus an
 *  inline "New draft" create. It is NOT a
 *  branch list — only versions people named appear here; each is backed by a git
 *  branch under the hood. Production (the published base) is deliberately absent
 *  from the list: it is read-only, so the picker only offers editable drafts.
 *  It still surfaces as the trigger label when you happen to be on production. */
export function BranchPicker({
  virtualMcpId,
  isV8 = false,
  userLabel,
  value,
  baseBranch,
  baseIsDraft = false,
  orgId,
  orgSlug,
  userId,
  target,
  owner,
  repo,
  sandboxMap,
  onChange,
  onCreateBranch,
  onAdoptBranch,
  onOpenPullRequestDraft,
  disabled = false,
  spawnsNewChat = false,
  placement = "chat",
  draftKind: viewKind = "site",
}: Props) {
  const t = useT();
  // Drafts have kinds only while the org has the Blog view on; otherwise a
  // `blog-draft-` branch is listed and picked like any other, as before.
  const blogView = useBlogView();
  const draftKind = blogView ? viewKind : null;
  const isHeader = placement === "header";
  const [open, setIsOpen] = useState(false);
  const [search, setSearch] = useState("");
  const setOpen = (next: boolean) => {
    setIsOpen(next);
    if (!next) setSearch("");
  };
  const [advanced, setAdvanced] = useState(false);
  const [advancedTab, setAdvancedTab] = useState<"branches" | "prs" | "local">(
    "branches",
  );
  const [editing, setEditing] = useState<string | null>(null);
  const [editName, setEditName] = useState("");
  const [pendingDelete, setPendingDelete] = useState<ProjectDraft | null>(null);
  // A CMS draft (`deco push --draft`) to discard, after a confirm.
  const [pendingDiscard, setPendingDiscard] = useState<CmsDraft | null>(null);
  const { addDraft, updateDraft, removeDraft } =
    useProjectDraftActions(virtualMcpId);
  const startDraft = useStartDraft({
    virtualMcpId,
    userLabel,
    kind: draftKind ?? undefined,
  });
  const { projectDefault } = useSessionRuntime(virtualMcpId);
  const discardStoreDraft = useDiscardStoreDraft(virtualMcpId);
  /**
   * "Local" mode, per-browser and orthogonal to the branch `value` — picking
   * any branch/draft clears it (see `pick`/`create`/`adoptBranch`). v7: a
   * tunnel URL that overrides preview + CMS meta (Advanced → Local, as on
   * main). Blocks v8: Localhost, a `deco serve` on this computer.
   */
  const {
    url: tunnelUrl,
    setUrl: setTunnelUrl,
    clear: clearTunnel,
  } = useLocalPreviewUrl(virtualMcpId);
  const serve = useDecoServeConnection(virtualMcpId);
  const localhostActive = isV8 && !!serve.connection;
  const localUrl = isV8 ? (serve.connection?.endpoint ?? null) : tunnelUrl;
  const localActive = !!localUrl;
  const clearLocal = () => {
    clearTunnel();
    if (isV8) serve.clear();
  };
  // Non-suspense + deferred to `open`: the trigger renders before members load.
  const { data: membersData } = useMembersQuery({ enabled: open });
  const creatorName = (id: string | null): string | undefined =>
    id
      ? (membersData?.data?.members?.find(
          (m: { userId: string; user?: { name?: string | null } }) =>
            m.userId === id,
        )?.user?.name ?? undefined)
      : undefined;

  const found = useProjectDraft(virtualMcpId, value);
  const { isBase, current, cmsDraft, unlisted } = pickerCurrent({
    value,
    baseBranch,
    baseIsDraft,
    found,
  });
  /** The view's own drafts, plus the current one whatever its kind. Which one
   *  can be deleted, and where to go after it, comes from here, not a search. */
  const list = useProjectDraftPages(virtualMcpId, draftKind, open);
  const all = pickerRows({
    pages: list.pages,
    current: isBase ? undefined : found,
    projectDefault,
  });
  const canSearch =
    !!search ||
    (list.pages.length > 0 && list.hasMore) ||
    all.drafts.length + all.cmsDrafts.length > SEARCH_ABOVE;
  // The tool takes 100 characters. Clearing the field doesn't wait.
  const typed = search.trim().slice(0, 100);
  const settled = useDebouncedValue(typed, 300);
  const term = typed && settled;
  /** What is on screen: `list`, or with a term only what it finds. */
  const shown = useProjectDraftPages(virtualMcpId, draftKind, open, term);
  const rows = term
    ? pickerRows({ pages: shown.pages, current: undefined, projectDefault })
    : all;
  const listRef = useRef<HTMLDivElement>(null);
  const moreRef = useInfiniteScroll(
    shown.loadMore,
    shown.hasMore,
    shown.isFetching,
    listRef,
  );

  // The view's last draft stays: a draft goes only while another of the
  // view's kind remains to move to. Without one, the session would fall back
  // to production, where a Fast Preview save commits to the live site.
  const canDeleteRelease = (r: ProjectDraft) =>
    !!siblingDraft(all.drafts, r.branch, projectDefault);

  const currentLabel = isBase
    ? t("thread.branchPicker.live")
    : (current?.name ?? cmsDraft?.name ?? t(draftNameKey(value)));
  const label = localhostActive
    ? t("thread.branchPicker.localhost.label")
    : localActive
      ? t("thread.branchPicker.localLabel")
      : value
        ? currentLabel
        : t("thread.branchPicker.selectVersion");
  // Localhost (v8) is always a black dot, whatever its connection state.
  const currentDot = localhostActive
    ? "bg-foreground"
    : localActive
      ? "bg-special"
      : isBase
        ? "bg-success"
        : draftDotClass(current?.color ?? (unlisted ? "orange" : undefined));
  const currentIsCode =
    !localhostActive &&
    !localActive &&
    !isBase &&
    !!current &&
    isCodeDraft(current, projectDefault);

  const pick = (
    branch: string,
    draft?: Pick<ProjectDraft, "runtime" | "preview">,
  ) => {
    // Picking a branch/draft turns Local mode off.
    clearLocal();
    if (onOpenPullRequestDraft && draft?.preview === "pull-request") {
      onOpenPullRequestDraft(branch);
    } else {
      onChange(branch, draft && { runtime: draft.runtime });
    }
    setOpen(false);
  };

  // A failed write reverts the row silently otherwise — surface it.
  const reportReleaseError = (err: unknown) => {
    toast.error(t("thread.branchPicker.saveError"), {
      description: errorDetailsDescription(t, errorDetail(err)),
    });
  };

  // Save + activate a Local tunnel URL (v7), or turn it off when cleared.
  const activateLocal = (url: string | null) => {
    setTunnelUrl(url);
    setAdvanced(false);
    setOpen(false);
  };

  // Advanced: adopt an existing branch/PR head as a named draft, then switch.
  const adoptBranch = (branch: string, name: string) => {
    clearLocal();
    // A branch/PR is CODE → open a sandbox coding session, not Fast Preview.
    if (onAdoptBranch) {
      onAdoptBranch(branch);
      setAdvanced(false);
      setOpen(false);
      return;
    }
    addDraft({ branch, name: name.trim() || branch }).catch(reportReleaseError);
    onChange(branch);
    setAdvanced(false);
    setOpen(false);
  };

  // PRs tab: a pull request draft when it has a preview, else its code.
  const queryClient = useQueryClient();
  const [checkingPr, setCheckingPr] = useState<string | null>(null);
  const adoptPullRequest = async (branch: string, name: string) => {
    if (!onOpenPullRequestDraft) {
      adoptBranch(branch, name);
      return;
    }
    if (checkingPr) return;
    setCheckingPr(branch);
    const hasPreview = await pullRequestHasPreview(queryClient, {
      orgId,
      orgSlug,
      target,
      owner,
      repo,
      branch,
    });
    setCheckingPr(null);
    if (!hasPreview) {
      adoptBranch(branch, name);
      return;
    }
    clearLocal();
    addDraft({
      branch,
      name: name.trim() || branch,
      preview: "pull-request",
    }).catch(reportReleaseError);
    onOpenPullRequestDraft(branch);
    setAdvanced(false);
    setOpen(false);
  };

  const create = () => {
    const branch = startDraft();
    clearLocal();
    (onCreateBranch ?? onChange)(branch);
    setOpen(false);
  };

  const resetTransient = () => {
    setEditing(null);
    setEditName("");
    setAdvanced(false);
    setAdvancedTab("branches");
  };

  const openAdvanced = (tab: "branches" | "prs" | "local") => {
    setAdvancedTab(tab);
    setAdvanced(true);
  };

  const startRename = (r: ProjectDraft) => {
    setEditing(r.branch);
    setEditName(r.name);
  };

  const saveRename = (branch: string) => {
    const next = editName.trim();
    if (next) updateDraft(branch, { name: next }).catch(reportReleaseError);
    setEditing(null);
    setEditName("");
  };

  // Naming the current unlisted branch adopts it as a draft (a named
  // version); so does naming a CMS draft (`branch`, its name).
  const saveUnlistedName = (branch: string | null | undefined = value) => {
    const next = editName.trim();
    if (next && branch) {
      addDraft({ branch, name: next }).catch(reportReleaseError);
    }
    setEditing(null);
    setEditName("");
  };

  const cancelRename = () => {
    setEditing(null);
    setEditName("");
  };

  const confirmDelete = () => {
    const r = pendingDelete;
    setPendingDelete(null);
    // Checked again: the other draft may have gone while the dialog was open.
    if (!r || !canDeleteRelease(r)) return;
    // Deleting the active draft: switch to a sibling draft of the view's kind
    // (non-`sandbox` first, so a CMS chat stays put) — never to production,
    // where a Fast Preview save commits to the live site.
    if (r.branch === value) {
      const sibling = siblingDraft(all.drafts, r.branch, projectDefault);
      if (sibling) pick(sibling.branch, sibling);
      else setOpen(false);
    } else setOpen(false);
    removeDraft(r.branch).catch(reportReleaseError);
  };

  // Headers only when both kinds exist; a single kind stays a plain list.
  const groupByRuntime =
    (rows.content.length > 0 || rows.cmsDrafts.length > 0) &&
    rows.code.length > 0;
  const releaseRow = (r: ProjectDraft) =>
    editing === r.branch ? (
      <RenameInput
        key={r.branch}
        value={editName}
        onChange={setEditName}
        onSave={() => saveRename(r.branch)}
        onCancel={cancelRename}
      />
    ) : (
      <ReleaseRow
        key={r.branch}
        rowRef={
          !term && !localActive && r.branch === value
            ? scrollToSelected
            : undefined
        }
        dot={draftDotClass(r.color)}
        codeIcon={
          isCodeDraft(r, projectDefault) ? draftIconClass(r.color) : undefined
        }
        label={r.name}
        creator={creatorName(r.createdBy)}
        originTooltip={isV8 ? t("thread.branchPicker.viaStudioUi") : undefined}
        branch={!isV8 || isCodeDraft(r, projectDefault) ? r.branch : undefined}
        selected={!localActive && r.branch === value}
        onSelect={() => pick(r.branch, r)}
        onRename={() => startRename(r)}
        onDelete={() => setPendingDelete(r)}
        deleteBlocked={!canDeleteRelease(r)}
      />
    );
  // Discarding a CMS draft drops its row and its unpublished changes, as
  // `deco drafts discard` does — published or abandoned ones otherwise stay
  // listed forever. Off the active one first, to a draft of the view's kind;
  // never to production.
  const confirmDiscard = () => {
    const d = pendingDiscard;
    setPendingDiscard(null);
    if (!d) return;
    if (d.name === value) {
      const sibling = siblingDraft(all.drafts, d.name, projectDefault);
      if (!sibling) return;
      pick(sibling.branch, sibling);
    }
    discardStoreDraft.mutateAsync(d.name).catch((err: unknown) => {
      toast.error(t("thread.branchPicker.discardStoreDraftError"), {
        description: err instanceof Error ? err.message : undefined,
      });
    });
  };

  const cmsDraftRow = (d: CmsDraft) =>
    editing === d.name ? (
      <RenameInput
        key={`store:${d.name}`}
        value={editName}
        onChange={setEditName}
        onSave={() => saveUnlistedName(d.name)}
        onCancel={cancelRename}
      />
    ) : (
      <ReleaseRow
        key={`store:${d.name}`}
        rowRef={
          !term && !localActive && d.name === value
            ? scrollToSelected
            : undefined
        }
        dot={draftDotClass(undefined)}
        label={d.name}
        creator={creatorName(d.createdBy)}
        agentIcon={draftIconClass(d.color)}
        originTooltip={t("thread.branchPicker.storeDraftVia", {
          via: storeDraftVia(d.via),
        })}
        selected={!localActive && d.name === value}
        onSelect={() => pick(d.name, { runtime: "cms", preview: null })}
        onRename={() => {
          setEditing(d.name);
          setEditName(d.name);
        }}
        onDelete={() => setPendingDiscard(d)}
        deleteBlocked={
          d.name === value && !siblingDraft(all.drafts, d.name, projectDefault)
        }
      />
    );

  const popover = (
    <Popover
      open={open}
      onOpenChange={
        disabled
          ? undefined
          : (next) => {
              if (!next) resetTransient();
              else list.keepFirstPage();
              setOpen(next);
            }
      }
    >
      <Tooltip>
        <TooltipTrigger asChild>
          <span className="inline-flex min-w-0 shrink">
            <PopoverTrigger asChild>
              <Button
                data-tour={LAYOUT_TOUR_ANCHORS.branchPicker}
                variant={isHeader ? "outline" : "ghost"}
                size={isHeader ? "sm" : "default"}
                aria-label={label}
                disabled={disabled}
                className={cn(
                  "shrink min-w-0 max-w-[220px] gap-2",
                  isHeader
                    ? "text-xs"
                    : "text-xs text-muted-foreground hover:text-foreground",
                  /** Inset, like every other button in the panel header: the
                   *  Button default draws its ring OUTSIDE the box, where the
                   *  header's scroll container shaves it off. Unconditional —
                   *  `isHeader` is false here even inside the header, and an
                   *  inset ring is never the wrong choice anyway. */
                  INSET_FOCUS_RING,
                )}
              >
                {currentIsCode ? (
                  <Code01
                    className={cn(
                      CODE_ICON_CLASS,
                      draftIconClass(current?.color),
                    )}
                  />
                ) : cmsDraft && !localActive ? (
                  <CpuChip01
                    className={cn(
                      CODE_ICON_CLASS,
                      draftIconClass(cmsDraft.color),
                    )}
                  />
                ) : (
                  <span
                    className={cn(
                      "h-2 w-2 shrink-0 rounded-full",
                      value || localActive ? currentDot : "bg-muted-foreground",
                    )}
                  />
                )}
                <span className="min-w-0 truncate @max-3xl/panel-header:hidden">
                  {label}
                </span>
                {!disabled && (
                  <ChevronDown size={12} className="opacity-60 shrink-0" />
                )}
              </Button>
            </PopoverTrigger>
          </span>
        </TooltipTrigger>
        <TooltipContent>{label}</TooltipContent>
      </Tooltip>
      <PopoverContent
        className="w-[min(300px,calc(100vw-2rem))] p-1.5"
        align="start"
        // Don't steal focus onto the first row: it fires that row's branch tooltip.
        onOpenAutoFocus={(e) => e.preventDefault()}
      >
        {spawnsNewChat && (
          <p className="px-2 pb-1.5 pt-1 text-xs text-muted-foreground">
            {t("thread.branchPicker.newChatHint")}
          </p>
        )}
        {advanced ? (
          <AdvancedPicker
            orgId={orgId}
            orgSlug={orgSlug}
            userId={userId}
            target={target}
            owner={owner}
            repo={repo}
            sandboxMap={sandboxMap}
            enabled={open}
            tab={advancedTab}
            onTabChange={setAdvancedTab}
            isV8={isV8}
            localUrl={tunnelUrl}
            onSaveLocal={activateLocal}
            onBack={() => setAdvanced(false)}
            onAdopt={adoptBranch}
            onAdoptPullRequest={(branch, name) =>
              void adoptPullRequest(branch, name)
            }
            checkingPr={checkingPr}
            draftKind={draftKind}
          />
        ) : (
          <>
            {canSearch && (
              <SearchInput
                className="mb-1.5"
                value={search}
                onChange={(next) => {
                  setSearch(next);
                  listRef.current?.scrollTo({ top: 0 });
                }}
                placeholder={t("thread.branchPicker.searchDrafts")}
                isSearching={!!term && shown.isFetching}
                // To just type. On touch it would open the keyboard.
                autoFocus={!window.matchMedia("(pointer: coarse)").matches}
              />
            )}
            {/* Scroll the list, not the popover: the rows below must stay reachable. */}
            <div
              ref={listRef}
              className={cn(
                "always-scrollbar flex max-h-[min(50vh,20rem)] flex-col overflow-y-auto",
                // v8: a small gap between drafts and Localhost (v7 unchanged).
                isV8 && "gap-1",
              )}
            >
              {!term && !isV8 && localActive && localUrl && (
                <LocalRow
                  rowRef={scrollToSelected}
                  url={localUrl}
                  onSelect={() => openAdvanced("local")}
                  onEdit={() => openAdvanced("local")}
                  onTurnOff={() => clearLocal()}
                />
              )}
              {!term &&
                unlisted &&
                value &&
                (editing === value ? (
                  <RenameInput
                    value={editName}
                    onChange={setEditName}
                    onSave={() => saveUnlistedName()}
                    onCancel={cancelRename}
                  />
                ) : (
                  <ReleaseRow
                    rowRef={localActive ? undefined : scrollToSelected}
                    dot={draftDotClass("orange")}
                    label={t(draftNameKey(value))}
                    branch={isV8 ? undefined : value}
                    originTooltip={
                      isV8 ? t("thread.branchPicker.viaStudioUi") : undefined
                    }
                    selected={!localActive}
                    onSelect={() => pick(value)}
                    onRename={() => {
                      setEditing(value);
                      setEditName(
                        nextDraftName(
                          all.drafts.map((d) => d.name),
                          t(draftNameKey(value)),
                        ),
                      );
                    }}
                  />
                ))}
              {rows.top.draft && releaseRow(rows.top.draft)}
              {rows.top.cmsDraft && cmsDraftRow(rows.top.cmsDraft)}
              {groupByRuntime && (
                <ReleaseGroupHeader>
                  {t("thread.branchPicker.groupContent")}
                </ReleaseGroupHeader>
              )}
              {rows.content.map(releaseRow)}
              {rows.cmsDrafts.map(cmsDraftRow)}
              {groupByRuntime && (
                <ReleaseGroupHeader divided>
                  {t("thread.branchPicker.groupCode")}
                </ReleaseGroupHeader>
              )}
              {rows.code.map(releaseRow)}
              {shown.isError ? (
                <button
                  type="button"
                  onClick={shown.retry}
                  className="p-2 text-left text-xs text-muted-foreground hover:text-foreground"
                >
                  {t("thread.branchPicker.loadError")}
                </button>
              ) : shown.hasMore ? (
                <p
                  // Drawn again after each page, to load the next one when
                  // this is still in view.
                  key={String(shown.isFetching)}
                  ref={moreRef}
                  className="p-2 text-xs text-muted-foreground"
                >
                  {t("thread.branchPicker.loadingMore")}
                </p>
              ) : (
                term &&
                rows.drafts.length + rows.cmsDrafts.length === 0 && (
                  <p className="p-2 text-xs text-muted-foreground">
                    {t("thread.branchPicker.noDraftsFound")}
                  </p>
                )
              )}
              {!term && isV8 && (
                <V8LocalhostRow
                  virtualMcpId={virtualMcpId}
                  branch={value}
                  serve={serve}
                  rowRef={localhostActive ? scrollToSelected : undefined}
                  onPicked={() => setOpen(false)}
                />
              )}
            </div>
            {(term ||
              unlisted ||
              rows.drafts.length > 0 ||
              rows.cmsDrafts.length > 0 ||
              rows.top.draft ||
              rows.top.cmsDraft ||
              isV8) && <div className="my-1 border-t" />}
            <button
              type="button"
              onClick={() => void create()}
              className="flex w-full items-center gap-2 rounded-lg px-2 py-2 text-left text-sm text-muted-foreground hover:bg-accent hover:text-foreground"
            >
              <Plus className="h-4 w-4 shrink-0" />
              {t("thread.branchPicker.newVersion")}
            </button>
            <button
              type="button"
              onClick={() => openAdvanced("branches")}
              className={cn(
                "flex w-full items-center justify-between gap-2 rounded-lg px-2 py-2 text-left text-xs text-muted-foreground hover:bg-accent hover:text-foreground",
                isV8 && "mt-1",
              )}
            >
              {t("thread.branchPicker.advanced")}
              <ChevronRight className="h-4 w-4 shrink-0" />
            </button>
          </>
        )}
      </PopoverContent>
    </Popover>
  );

  return (
    <>
      {popover}
      <AlertDialog
        open={pendingDelete !== null}
        onOpenChange={(next) => {
          if (!next) setPendingDelete(null);
        }}
      >
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>
              {t("thread.branchPicker.deleteTitle")}
            </AlertDialogTitle>
            <AlertDialogDescription>
              {pendingDelete &&
                t("thread.branchPicker.deleteConfirm", {
                  name: pendingDelete.name,
                })}
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel>
              {t("thread.branchPicker.cancel")}
            </AlertDialogCancel>
            <AlertDialogAction onClick={confirmDelete} variant="destructive">
              {t("thread.branchPicker.delete")}
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
      <AlertDialog
        open={pendingDiscard !== null}
        onOpenChange={(next) => {
          if (!next) setPendingDiscard(null);
        }}
      >
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>
              {t("thread.branchPicker.deleteTitle")}
            </AlertDialogTitle>
            <AlertDialogDescription>
              {pendingDiscard &&
                t("thread.branchPicker.discardStoreDraftConfirm", {
                  name: pendingDiscard.name,
                })}
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel>
              {t("thread.branchPicker.cancel")}
            </AlertDialogCancel>
            <AlertDialogAction onClick={confirmDiscard} variant="destructive">
              {t("thread.branchPicker.delete")}
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </>
  );
}

/** Inline name editor shared by rename (a draft) and adopt (an unlisted branch). */
function RenameInput({
  value,
  onChange,
  onSave,
  onCancel,
}: {
  value: string;
  onChange: (next: string) => void;
  onSave: () => void;
  onCancel: () => void;
}) {
  const t = useT();
  return (
    <div className="flex items-center gap-1.5 p-1">
      <input
        // biome-ignore lint/a11y/noAutofocus: opened by an explicit click
        autoFocus
        aria-label={t("thread.branchPicker.rename")}
        value={value}
        onChange={(e) => onChange(e.target.value)}
        onKeyDown={(e) => {
          if (e.key === "Enter") onSave();
          if (e.key === "Escape") {
            // Don't let Escape also close the popover behind it.
            e.preventDefault();
            e.stopPropagation();
            onCancel();
          }
        }}
        className="h-8 flex-1 rounded-md border bg-transparent px-2 text-sm focus-ring"
      />
      <Button size="sm" onClick={onSave}>
        {t("thread.branchPicker.save")}
      </Button>
    </div>
  );
}

function ReleaseGroupHeader({
  divided = false,
  children,
}: {
  divided?: boolean;
  children: string;
}) {
  return (
    <p
      className={cn(
        "px-2 pb-1 pt-2 text-xs font-medium uppercase tracking-wide text-muted-foreground",
        divided && "mt-1 border-t",
      )}
    >
      {children}
    </p>
  );
}

/** A version row: click to switch, with a ⋯ menu to rename (always) and discard
 *  (only a listed draft — an unlisted branch has nothing to discard). */
function ReleaseRow({
  rowRef,
  dot,
  codeIcon,
  agentIcon,
  originTooltip,
  label,
  creator,
  branch,
  selected,
  onSelect,
  onRename,
  onDelete,
  deleteBlocked = false,
}: {
  rowRef?: Ref<HTMLDivElement>;
  dot: string;
  /** A coding draft's icon color; the icon replaces the dot. */
  codeIcon?: string;
  /** An externally created CMS draft uses an agent icon instead of a dot. */
  agentIcon?: string;
  originTooltip?: string;
  label: string;
  /** Display name of who created the draft, shown after the label. */
  creator?: string;
  branch?: string;
  selected: boolean;
  onSelect: () => void;
  onRename: () => void;
  onDelete?: () => void;
  /** It's the last draft: Delete shows, disabled, saying why. */
  deleteBlocked?: boolean;
}) {
  const t = useT();
  const selectButton = (
    <button
      type="button"
      aria-pressed={selected}
      onClick={onSelect}
      className="flex min-w-0 flex-1 items-center gap-2.5 px-2 py-2 text-left text-sm"
    >
      {codeIcon ? (
        <Code01 className={cn(CODE_ICON_CLASS, codeIcon)} />
      ) : agentIcon ? (
        <CpuChip01 className={cn(CODE_ICON_CLASS, agentIcon)} />
      ) : (
        <span className={cn("h-2 w-2 shrink-0 rounded-full", dot)} />
      )}
      <span className="min-w-0 flex-1 truncate">
        {label}
        {creator && (
          <span className="ml-1.5 text-xs font-normal text-muted-foreground/70">
            {creator}
          </span>
        )}
      </span>
    </button>
  );
  return (
    <div
      ref={rowRef}
      className={cn(
        "group flex items-center rounded-lg",
        selected ? "bg-accent" : "hover:bg-accent",
      )}
    >
      {branch || originTooltip ? (
        <Tooltip>
          <TooltipTrigger asChild>{selectButton}</TooltipTrigger>
          <TooltipContent side="bottom" className="text-xs">
            {codeIcon && (
              <p className="font-medium">
                {t("thread.branchPicker.codeDraftTooltip")}
              </p>
            )}
            {originTooltip && <p>{originTooltip}</p>}
            {branch && (
              <p className="font-mono">
                {t("thread.branchPicker.branchTooltip", { branch })}
              </p>
            )}
          </TooltipContent>
        </Tooltip>
      ) : (
        selectButton
      )}
      <DropdownMenu>
        <DropdownMenuTrigger asChild>
          <Button
            variant="ghost"
            size="icon"
            aria-label={t("thread.branchPicker.moreActions")}
            className="mr-1 h-6 w-6 shrink-0 opacity-0 group-hover:opacity-100 data-[state=open]:opacity-100"
          >
            <DotsVertical className="h-4 w-4" />
          </Button>
        </DropdownMenuTrigger>
        <DropdownMenuContent align="end">
          <DropdownMenuItem onSelect={onRename}>
            <Edit01 className="h-4 w-4" />
            {t("thread.branchPicker.rename")}
          </DropdownMenuItem>
          {onDelete && (
            <DropdownMenuItem
              onSelect={onDelete}
              disabled={deleteBlocked}
              className="text-destructive focus:text-destructive"
            >
              <Trash01 className="h-4 w-4" />
              {t("thread.branchPicker.delete")}
            </DropdownMenuItem>
          )}
          {onDelete && deleteBlocked && (
            <p className="max-w-48 px-2 pb-1.5 text-xs text-muted-foreground">
              {t("thread.branchPicker.keepOneDraft")}
            </p>
          )}
        </DropdownMenuContent>
      </DropdownMenu>
    </div>
  );
}

/** The active "Local" override row: click to edit its URL, ⋯ to edit or turn
 *  off. Its subtitle is the tunnel host so it reads at a glance. */
function LocalRow({
  rowRef,
  url,
  onSelect,
  onEdit,
  onTurnOff,
}: {
  rowRef?: Ref<HTMLDivElement>;
  url: string;
  onSelect: () => void;
  onEdit: () => void;
  onTurnOff: () => void;
}) {
  const t = useT();
  const host = (() => {
    try {
      return new URL(url).host;
    } catch {
      return url;
    }
  })();
  return (
    <div ref={rowRef} className="group flex items-center rounded-lg bg-accent">
      <button
        type="button"
        aria-pressed
        onClick={onSelect}
        className="flex min-w-0 flex-1 items-center gap-2.5 px-2 py-2 text-left text-sm"
      >
        <span className="h-2 w-2 shrink-0 rounded-full bg-special" />
        <span className="min-w-0 flex-1 truncate">
          {t("thread.branchPicker.localLabel")}
          <span className="ml-1.5 text-xs font-normal text-muted-foreground/70">
            {host}
          </span>
        </span>
      </button>
      <DropdownMenu>
        <DropdownMenuTrigger asChild>
          <Button
            variant="ghost"
            size="icon"
            aria-label={t("thread.branchPicker.moreActions")}
            className="mr-1 h-6 w-6 shrink-0 opacity-0 group-hover:opacity-100 data-[state=open]:opacity-100"
          >
            <DotsVertical className="h-4 w-4" />
          </Button>
        </DropdownMenuTrigger>
        <DropdownMenuContent align="end">
          <DropdownMenuItem onSelect={onEdit}>
            <Edit01 className="h-4 w-4" />
            {t("thread.branchPicker.rename")}
          </DropdownMenuItem>
          <DropdownMenuItem
            onSelect={onTurnOff}
            className="text-destructive focus:text-destructive"
          >
            <Trash01 className="h-4 w-4" />
            {t("thread.branchPicker.localTurnOff")}
          </DropdownMenuItem>
        </DropdownMenuContent>
      </DropdownMenu>
    </div>
  );
}

/** "Advanced": adopt an existing branch or open PR as a named draft, or point
 *  preview + CMS at a "Local" tunnel URL. Reuses the classic branch/PR listing
 *  ({@link useBranches} + {@link useOpenPrs}). */
function AdvancedPicker({
  orgId,
  orgSlug,
  userId,
  target,
  owner,
  repo,
  sandboxMap,
  enabled,
  tab,
  onTabChange,
  isV8,
  localUrl,
  onSaveLocal,
  onBack,
  onAdopt,
  onAdoptPullRequest,
  checkingPr,
  draftKind,
}: {
  /** A Blocks v8 site (its "Blocks v8 site" switch): no Local tab, Localhost is in
   *  the drafts list instead. v7 gets main's Local tab. */
  isV8: boolean;
  orgId: string;
  orgSlug: string;
  userId: string;
  target: RepoToolTarget;
  owner: string;
  repo: string;
  sandboxMap: SandboxMap | undefined;
  enabled: boolean;
  tab: "branches" | "prs" | "local";
  onTabChange: (tab: "branches" | "prs" | "local") => void;
  /** Currently-registered Local tunnel URL, prefilled into the form. */
  localUrl: string | null;
  /** Save + activate a Local URL, or turn it off with `null`. */
  onSaveLocal: (url: string | null) => void;
  onBack: () => void;
  onAdopt: (branch: string, name: string) => void;
  onAdoptPullRequest: (branch: string, name: string) => void;
  /** The pull request whose preview is being looked up before it opens. */
  checkingPr: string | null;
  /** The site's views don't offer Blog drafts: adopting one there would be
   *  sent straight back to the site's own draft. */
  draftKind: DraftKind | null;
}) {
  const t = useT();
  const [search, setSearch] = useState("");
  const {
    recent,
    yours,
    others,
    isLoading,
    hasMore,
    isFetchingMore,
    fetchMore,
  } = useBranches({
    orgId,
    orgSlug,
    userId,
    target,
    sandboxMap,
    owner,
    repo,
    search: tab === "branches" ? search : "",
    enabled: enabled && tab === "branches",
  });
  const { data: prs = [], isLoading: prsLoading } = useOpenPrs({
    orgId,
    orgSlug,
    target,
    owner,
    repo,
    enabled: enabled && tab === "prs",
  });

  const repoFullName = `${owner}/${repo}`.toLowerCase();
  const openablePrs = prs.filter(
    (pr) => pr.headRepoFullName?.toLowerCase() === repoFullName,
  );

  const seen = new Set<string>();
  const branches = [...recent, ...yours, ...others].filter((b) => {
    if (seen.has(b.name)) return false;
    seen.add(b.name);
    return draftKind !== "site" || branchDraftKind(b.name) === "site";
  });

  return (
    <div className="flex flex-col">
      <button
        type="button"
        onClick={onBack}
        className="flex items-center gap-1.5 px-2 py-1.5 text-xs text-muted-foreground hover:text-foreground"
      >
        <ChevronLeft className="h-4 w-4 shrink-0" />
        {t("thread.branchPicker.advancedBack")}
      </button>
      <Tabs
        className="px-2 pt-2 pb-1"
        value={tab}
        onValueChange={(v) => {
          onTabChange(v as "branches" | "prs" | "local");
          setSearch("");
        }}
      >
        <TabsList
          className="h-auto w-fit justify-start gap-1 bg-accent p-1"
          variant="pill"
        >
          <TabsTrigger value="branches" className="h-6 px-2.5 text-xs">
            {t("thread.branchPicker.branchesTab")}
          </TabsTrigger>
          <TabsTrigger value="prs" className="h-6 px-2.5 text-xs">
            {t("thread.branchPicker.prsTab")}
          </TabsTrigger>
          {!isV8 && (
            <TabsTrigger value="local" className="h-6 px-2.5 text-xs">
              {t("thread.branchPicker.localTab")}
            </TabsTrigger>
          )}
        </TabsList>
      </Tabs>
      {tab === "local" && !isV8 ? (
        <LocalUrlForm url={localUrl} onSave={onSaveLocal} />
      ) : (
        <Command
          filter={
            tab === "branches"
              ? (v, s) => (matchesBranchSearch(v, s) ? 1 : 0)
              : undefined
          }
        >
          <CommandInput
            placeholder={
              tab === "branches"
                ? t("thread.branchPicker.searchBranches")
                : t("thread.branchPicker.searchPullRequests")
            }
            value={search}
            onValueChange={setSearch}
          />
          <CommandList
            onScroll={(e) => {
              const el = e.currentTarget;
              if (
                tab === "branches" &&
                el.scrollHeight - el.scrollTop - el.clientHeight < 48
              ) {
                fetchMore();
              }
            }}
          >
            {tab === "branches" ? (
              <>
                {isLoading && (
                  <div className="p-3 text-xs text-muted-foreground">
                    {t("thread.branchPicker.loadingMore")}
                  </div>
                )}
                {!isLoading && branches.length === 0 && (
                  <CommandEmpty>
                    {t("thread.branchPicker.noBranchesFound")}
                  </CommandEmpty>
                )}
                {branches.length > 0 && (
                  <CommandGroup>
                    {branches.map((b) => (
                      <CommandItem
                        key={b.name}
                        value={b.name}
                        className="cursor-pointer"
                        onSelect={() => onAdopt(b.name, b.name)}
                      >
                        <GitBranch01 className="mr-2 h-4 w-4 shrink-0" />
                        <span className="flex-1 truncate">{b.name}</span>
                      </CommandItem>
                    ))}
                  </CommandGroup>
                )}
                {hasMore && (
                  <div className="p-2">
                    <Button
                      variant="ghost"
                      size="sm"
                      className="h-7 w-full text-xs"
                      disabled={isFetchingMore}
                      onClick={fetchMore}
                    >
                      {isFetchingMore
                        ? t("thread.branchPicker.loadingMore")
                        : t("thread.branchPicker.loadMoreBranches")}
                    </Button>
                  </div>
                )}
              </>
            ) : (
              <>
                {prsLoading && (
                  <div className="p-3 text-xs text-muted-foreground">
                    {t("thread.branchPicker.loadingPullRequests")}
                  </div>
                )}
                {!prsLoading && openablePrs.length === 0 && (
                  <CommandEmpty>
                    {t("thread.branchPicker.noOpenPullRequests")}
                  </CommandEmpty>
                )}
                {openablePrs.length > 0 && (
                  <CommandGroup>
                    {openablePrs.map((pr) => (
                      <CommandItem
                        key={pr.number}
                        value={`#${pr.number} ${pr.title} ${pr.head}`}
                        className="cursor-pointer"
                        disabled={checkingPr !== null}
                        onSelect={() =>
                          onAdoptPullRequest(
                            pr.head,
                            decodeHtmlEntities(pr.title),
                          )
                        }
                      >
                        {checkingPr === pr.head ? (
                          <Spinner className="mr-2 h-4 w-4 shrink-0 text-muted-foreground" />
                        ) : (
                          <GitPullRequest className="mr-2 h-4 w-4 shrink-0 text-muted-foreground" />
                        )}
                        <div className="flex min-w-0 flex-1 flex-col">
                          <span className="truncate">
                            {decodeHtmlEntities(pr.title)}
                          </span>
                          <span className="truncate text-xs text-muted-foreground">
                            #{pr.number} · {pr.head}
                          </span>
                        </div>
                      </CommandItem>
                    ))}
                  </CommandGroup>
                )}
              </>
            )}
          </CommandList>
        </Command>
      )}
    </div>
  );
}
