import { isV8Schema } from "@decocms/shared/blocks-major";
import { BlockBreadcrumbs } from "@/components/sections-editor/block-breadcrumbs";
import { useOptionalChatTask } from "@/components/chat/chat-context";
import { useRef, useState } from "react";
import { Code01, Link01, X } from "@untitledui/icons";
import { Button } from "@decocms/ui/components/button.tsx";
import { ScrollArea } from "@decocms/ui/components/scroll-area.tsx";
import {
  Tooltip,
  TooltipContent,
  TooltipTrigger,
} from "@decocms/ui/components/tooltip.tsx";
import { useVirtualMCPNonBlocking } from "@/sdk";
import { SchemaForm } from "@/components/sections-editor/schema-form";
import type { Crumb } from "@/components/sections-editor/schema-form-breadcrumb";
import type { LiveMeta } from "@/components/sections-editor/resolve-schema";
import { cachedResolveSchema } from "@/components/sections-editor/fields/resolved-schema-cache";
import { unwrapSection } from "@/components/sections-editor/unwrap-section";
import {
  parseSections,
  type RawSection,
} from "@/components/sections-editor/section-list";
import { globalSectionLabel } from "@/components/sections-editor/page-list";
import { GLOBAL_SECTION_ICON_COLOR } from "@/components/sections-editor/section-types";
import { useDebouncedSaveBlock } from "@/components/sections-editor/use-save-block";
import { useContentBackend } from "@/cms/use-content-backend";
import {
  type ContentLinkSearch,
  FieldLinkProvider,
  useCopyContentLink,
} from "@/components/sections-editor/content-link";
import {
  fieldDeepLinkTarget,
  revealField,
} from "@/components/sections-editor/field-deep-link";
import { MonacoCodeEditor } from "@/components/monaco-editor";
import { useT } from "@/i18n/use-t.ts";

/**
 * Seed the editable form value + component resolveType for a saved (global)
 * block by reusing the same unwrap path the SectionsEditor uses, so lazy /
 * multivariate / plain saved blocks all resolve consistently.
 */
function seedFromBlock(
  blockKey: string,
  decofile: Record<string, unknown>,
  v8: boolean,
): { data: Record<string, unknown>; resolveType: string } | null {
  const rawSection = { __resolveType: blockKey } as RawSection;
  const parsed = parseSections([rawSection], decofile)[0];
  if (!parsed) return null;
  return unwrapSection(rawSection, parsed, decofile, v8);
}

/**
 * Editor for a saved (global) section. A single `formValue` state is the source
 * of truth for BOTH the form and the Monaco JSON view, so toggling between them
 * is an instant two-way sync. Every change autosaves the block (debounced).
 */
export function SavedSectionEditor({
  orgSlug,
  virtualMcpId,
  branch,
  previewUrl,
  meta,
  decofile,
  blockKey,
  onSaveReferencedBlock,
  deepLinkField,
  contentLink,
}: {
  orgSlug: string;
  virtualMcpId: string;
  branch: string;
  previewUrl: string | null;
  meta: LiveMeta;
  decofile: Record<string, unknown>;
  blockKey: string;
  onSaveReferencedBlock: (
    blockKey: string,
    data: Record<string, unknown>,
  ) => void;
  /** A content link's field path to reveal, read on mount. */
  deepLinkField?: string;
  /** Builds content links (see `useContentLink`); unset, nothing offers one. */
  contentLink?: ((search: ContentLinkSearch) => string) | null;
}) {
  const t = useT();
  const task = useOptionalChatTask();
  const sessionAgentId = task?.virtualMcpId;
  const agent = useVirtualMCPNonBlocking(
    sessionAgentId === virtualMcpId ? virtualMcpId : null,
  );
  const agentSiteSlug = agent?.metadata?.siteSlug ?? null;

  // Seed once: this component is remounted (via `key`) when blockKey changes.
  const [seed] = useState(() =>
    seedFromBlock(blockKey, decofile, isV8Schema(meta)),
  );
  const [formValue, setFormValue] = useState<Record<string, unknown>>(
    seed?.data ?? {},
  );
  const schema = seed?.resolveType
    ? cachedResolveSchema(seed.resolveType, meta)
    : null;
  // A content link opens the form drilled to its field (see SectionsEditor).
  const [linkTarget] = useState(() =>
    deepLinkField && schema && seed
      ? fieldDeepLinkTarget(deepLinkField, schema, seed.data, meta)
      : null,
  );
  const [fieldBreadcrumbs, setFieldBreadcrumbs] = useState<Crumb[]>(
    linkTarget?.crumbs ?? [],
  );
  const [formResetKey, setFormResetKey] = useState(0);
  const scrollRef = useRef<HTMLDivElement>(null);
  const [revealPending, setRevealPending] = useState(!!linkTarget);
  if (revealPending && deepLinkField) {
    setRevealPending(false);
    revealField(() => scrollRef.current, deepLinkField);
  }
  const copyContentLink = useCopyContentLink();
  const sectionLink = contentLink
    ? (contentField?: string) =>
        contentLink({
          contentCollection: "sections",
          contentItem: blockKey,
          contentField,
        })
    : null;
  const [jsonError, setJsonError] = useState(false);
  // The text Monaco renders. `null` means the JSON view is closed. Seeded from
  // `formValue` on open; Monaco owns it afterwards (we don't echo edits back
  // into it, so the cursor never jumps). Because the JSON view covers the form,
  // form edits can't happen while it's open — so reseeding on open is enough.
  const [jsonCode, setJsonCode] = useState<string | null>(null);
  const jsonOpen = jsonCode !== null;

  // The form keeps its own copy: hosted saves are guarded by it.
  const { save, flush } = useDebouncedSaveBlock(
    { orgSlug, virtualMcpId, branch },
    { holdsCopy: true },
  );

  const backend = useContentBackend(virtualMcpId, branch);
  const hosted = backend.kind === "protocol" && backend.source === "github";

  const blockData = decofile[blockKey] as Record<string, unknown> | undefined;
  const title = blockData ? globalSectionLabel(blockKey, blockData) : blockKey;

  const threadId = task?.taskId ?? null;
  const sandbox = {
    orgSlug,
    virtualMcpId,
    branch,
    threadId,
    previewUrl: previewUrl ?? undefined,
    siteSlug: agentSiteSlug,
  };

  // Single source of truth: update the form value and autosave the block.
  const apply = (next: Record<string, unknown>) => {
    setFormValue(next);
    save(blockKey, next);
  };

  const toggleJson = () => {
    if (jsonOpen) {
      setJsonCode(null);
      setJsonError(false);
      // Remount the form so its fields re-read the (possibly JSON-edited)
      // formValue — nested field components cache their own state and won't
      // otherwise reflect an external change.
      setFormResetKey((key) => key + 1);
    } else {
      setJsonCode(JSON.stringify(formValue, null, 2));
    }
  };

  const handleJsonChange = (value: string | undefined) => {
    const text = value ?? "";
    try {
      const parsed = JSON.parse(text);
      if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
        setJsonError(false);
        apply(parsed as Record<string, unknown>);
        return;
      }
      setJsonError(true);
    } catch {
      setJsonError(true);
    }
  };

  const headerCrumbs = [title, ...fieldBreadcrumbs];
  const handleBreadcrumbClick = (index: number) => {
    setFieldBreadcrumbs(fieldBreadcrumbs.slice(0, index));
    setFormResetKey((key) => key + 1);
  };

  return (
    <div className="flex h-full w-full min-w-0">
      <div className="flex min-w-0 flex-1 flex-col">
        <BlockBreadcrumbs
          crumbs={headerCrumbs}
          onSelect={handleBreadcrumbClick}
        />
        {/* JSON toggle and shared-block context. */}
        <div className="shrink-0 border-b px-3 py-2.5">
          <div className="flex min-w-0 items-center gap-2 overflow-hidden">
            <span
              className="size-2 shrink-0 rounded-full"
              style={{ backgroundColor: GLOBAL_SECTION_ICON_COLOR }}
              aria-hidden
            />
            {/* Hosted v8: the section's name beside its dot (the form also
                opens where no page header shows the breadcrumbs). */}
            {hosted ? (
              <span
                className="min-w-0 truncate text-sm font-medium"
                data-testid="saved-section-title"
              >
                {title}
              </span>
            ) : null}
            <div className="flex-1" />
            {sectionLink ? (
              <Tooltip>
                <TooltipTrigger asChild>
                  <Button
                    variant="ghost"
                    size="icon"
                    className="shrink-0"
                    onClick={() => copyContentLink(sectionLink())}
                    aria-label={t("sectionsEditor.contentLink.copySectionLink")}
                  >
                    <Link01 size={14} />
                  </Button>
                </TooltipTrigger>
                <TooltipContent side="bottom">
                  {t("sectionsEditor.contentLink.copySectionLink")}
                </TooltipContent>
              </Tooltip>
            ) : null}
            <Tooltip>
              <TooltipTrigger asChild>
                <Button
                  variant={jsonOpen ? "default" : "ghost"}
                  size="icon"
                  className="shrink-0"
                  onClick={toggleJson}
                  aria-label={
                    jsonOpen
                      ? t("sandbox.savedSectionEditor.closeJsonEditor")
                      : t("sandbox.savedSectionEditor.editAsJson")
                  }
                  aria-pressed={jsonOpen}
                >
                  {jsonOpen ? <X size={14} /> : <Code01 size={14} />}
                </Button>
              </TooltipTrigger>
              <TooltipContent side="bottom">
                {jsonOpen
                  ? t("sandbox.savedSectionEditor.closeJsonEditor")
                  : t("sandbox.savedSectionEditor.editAsJson")}
              </TooltipContent>
            </Tooltip>
          </div>
          <p className="mt-1.5 py-1 pl-1 text-sm leading-snug text-muted-foreground">
            {t("sandbox.savedSectionEditor.globalSectionDescription")}
          </p>
        </div>

        <div className="relative min-h-0 flex-1">
          <ScrollArea
            viewportRef={scrollRef}
            className="h-full [&_[data-slot=scroll-area-viewport]>div]:!block"
          >
            <div className="min-w-0 max-w-full overflow-x-hidden px-6 py-4">
              <div className="mx-auto max-w-2xl">
                {schema ? (
                  <FieldLinkProvider value={sectionLink}>
                    <SchemaForm
                      key={formResetKey}
                      initialExpandedPaths={
                        formResetKey === 0
                          ? linkTarget?.expandedPaths
                          : undefined
                      }
                      schema={schema}
                      value={formValue}
                      onChange={(v) => apply(v as Record<string, unknown>)}
                      basePath=""
                      breadcrumbPath={fieldBreadcrumbs}
                      onBreadcrumbChange={setFieldBreadcrumbs}
                      meta={meta}
                      decofile={decofile}
                      onSaveReferencedBlock={onSaveReferencedBlock}
                      sandbox={sandbox}
                    />
                  </FieldLinkProvider>
                ) : (
                  <div className="px-3 py-6 text-center text-xs text-muted-foreground">
                    {t("sandbox.savedSectionEditor.noEditableFields")}
                  </div>
                )}
              </div>
            </div>
          </ScrollArea>

          {/* JSON view covers the form. Monaco mounts only while open so it is
              disposed (no leaks) when toggled off or the editor unmounts. */}
          {jsonCode !== null && (
            <div className="absolute inset-0 flex flex-col bg-background">
              {jsonError && (
                <div className="shrink-0 border-b bg-destructive/10 px-3 py-1.5 text-xs text-destructive">
                  {t("sandbox.savedSectionEditor.invalidJsonError")}
                </div>
              )}
              <div className="min-h-0 flex-1">
                <MonacoCodeEditor
                  language="json"
                  height="100%"
                  code={jsonCode}
                  onChange={handleJsonChange}
                  onSave={(value) => {
                    handleJsonChange(value);
                    flush();
                  }}
                />
              </div>
            </div>
          )}
        </div>
      </div>
    </div>
  );
}
