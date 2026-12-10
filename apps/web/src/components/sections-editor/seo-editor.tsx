import { useState } from "react";
import { Spinner } from "@decocms/ui/components/spinner.tsx";
import { ChevronRight, CreditCardSearch } from "@untitledui/icons";
import { Button } from "@decocms/ui/components/button.tsx";
import { ScrollArea } from "@decocms/ui/components/scroll-area.tsx";
import { useT } from "@/i18n/use-t.ts";
import { SeoFormFields } from "./seo-form-fields";
import { resolveSchema } from "./resolve-schema";
import type { LiveMeta } from "./resolve-schema";
import {
  findSiteSeoEntry,
  resolveSeoTarget,
  siteSeoBlockNames,
} from "./seo-block";
import type { SeoTarget } from "./seo-block";
import { isSeoEnabled, unwrapSeoConfig } from "./seo-lazy-render";
import { PageSeoForm } from "./page-seo-form";
import { defaultPageSeoResolveType, resolveSeoSchemaType } from "./seo-schema";
import { activeSeoResolveType, useSeoFormSave } from "./seo-save";
import { copyScope, useCopyEpochs } from "./held-copy";
import { SeoPreview } from "./seo-preview";
import { isProtocolProject } from "./content-backend";
import { useContentBackend } from "@/cms/use-content-backend";
import { useEnsureDecofileBlocks } from "./use-decofile";
import type { HostedBlocksLoad } from "@/cms/hosted-content";

export type { SeoTarget } from "./seo-block";

interface SeoEditorProps {
  orgSlug: string;
  virtualMcpId: string;
  branch: string;
  decofile: Record<string, unknown>;
  meta: LiveMeta;
  target: SeoTarget;
  /** Sandbox preview base URL — used to render the host/path in the previews. */
  previewBaseUrl?: string | null;
  onSaved?: () => void;
  /** Page targets only: jump to the site/default SEO editor. */
  onEditDefaultSeo?: () => void;
  /** Page targets only: breadcrumb back to the page's section editor. */
  onBack?: () => void;
}

/**
 * Hosted v8: loads the blocks the site's default SEO may live in
 * ({@link siteSeoBlockNames}) with the SEO views that read it. Always ready
 * on other backends (they hold every body) and while `scope` is null (no
 * SEO view open). The sections editor calls this on every render, so the
 * names are listed only when `scope` is set.
 */
export function useEnsureSiteSeoBlocks(
  scope: { orgSlug: string; virtualMcpId: string; branch: string } | null,
  decofile: Record<string, unknown> | undefined,
  meta: LiveMeta | undefined,
): HostedBlocksLoad {
  return useEnsureDecofileBlocks(
    scope,
    scope && decofile ? siteSeoBlockNames(decofile, meta) : [],
  );
}

/** The SEO editor, once the blocks the site's SEO may live in are loaded. */
export function SeoEditor(props: SeoEditorProps) {
  const { orgSlug, virtualMcpId, branch, decofile, meta } = props;
  const load = useEnsureSiteSeoBlocks(
    { orgSlug, virtualMcpId, branch },
    decofile,
    meta,
  );
  if (!load.ready) {
    return (
      <div className="h-full w-full flex items-center justify-center">
        <Spinner className="size-5 text-muted-foreground" />
      </div>
    );
  }
  return <SeoEditorLoaded {...props} />;
}

function SeoEditorLoaded({
  orgSlug,
  virtualMcpId,
  branch,
  decofile,
  meta,
  target,
  previewBaseUrl,
  onSaved,
  onEditDefaultSeo,
  onBack,
}: SeoEditorProps) {
  const t = useT();
  const resolved = resolveSeoTarget(decofile, target, meta);
  // v8 has no async rendering: hidden once the site is known to be v8.
  const asyncRenderAvailable = !isProtocolProject(
    useContentBackend(virtualMcpId, branch),
  );
  const seoData = resolved?.seoData;

  const targetId = target.kind === "site" ? "site" : target.pageKey;
  const [prevTargetId, setPrevTargetId] = useState(targetId);
  const [formValue, setFormValue] = useState<Record<string, unknown> | null>(
    null,
  );
  const [formResetKey, setFormResetKey] = useState(0);
  const [rawSeoOverride, setRawSeoOverride] = useState<
    Record<string, unknown> | null | undefined
  >(undefined);
  const { persistSeo, persistRawSeo, flush, isPending, hold } = useSeoFormSave({
    orgSlug,
    virtualMcpId,
    branch,
    target,
    resolved,
    meta,
    onSaved,
  });
  // A reconcile replaced the copy the form shows (hosted v8): it shows the
  // draft's again, as when another target opens.
  const copyEpoch = useCopyEpochs(copyScope({ orgSlug, virtualMcpId, branch }))(
    resolved?.blockKey ?? "",
  );
  const [prevCopyEpoch, setPrevCopyEpoch] = useState(copyEpoch);
  if (prevTargetId !== targetId || prevCopyEpoch !== copyEpoch) {
    // The form is seeded from the draft's copy now (an edit still pending
    // keeps the copy it was made on).
    if (resolved) hold(resolved.blockKey);
    setPrevTargetId(targetId);
    setPrevCopyEpoch(copyEpoch);
    setFormValue(null);
    setRawSeoOverride(undefined);
    setFormResetKey((k) => k + 1);
  }

  const isPageTarget = target.kind === "page";
  const savedRawSeo = isPageTarget ? resolved?.rawSeoData : undefined;
  const displayRawSeo =
    rawSeoOverride !== undefined ? rawSeoOverride : savedRawSeo;
  const innerFromSaved = isPageTarget
    ? (unwrapSeoConfig(displayRawSeo) ?? undefined)
    : undefined;
  const effectiveSeo = (formValue ?? innerFromSaved ?? seoData ?? {}) as Record<
    string,
    unknown
  >;
  const activeResolveType = resolved
    ? resolveSeoSchemaType(
        activeSeoResolveType(effectiveSeo, resolved),
        decofile,
        meta,
      )
    : null;
  const seoSchema =
    activeResolveType && (isPageTarget ? isSeoEnabled(displayRawSeo) : true)
      ? resolveSchema(activeResolveType, meta)
      : null;
  const defaultResolveType = defaultPageSeoResolveType(meta);

  const siteDefaultSeo =
    target.kind === "page"
      ? (findSiteSeoEntry(decofile, meta)?.seoData ?? {})
      : {};
  const previewSeo =
    target.kind === "page"
      ? mergeSeo(siteDefaultSeo, effectiveSeo)
      : effectiveSeo;

  const handleChange = (next: unknown) => {
    if (!resolved) return;
    const nextRecord = next as Record<string, unknown>;
    setFormValue(nextRecord);
    persistSeo(nextRecord);
  };

  const clearSeoForm = () => setFormValue(null);
  const bumpSeoFormKey = () => setFormResetKey((k) => k + 1);

  const handleBack = () => {
    flush();
    onBack?.();
  };

  const path = target.kind === "page" ? target.path : "/";
  const previewUrl =
    target.kind === "page" && previewBaseUrl
      ? safeUrl(path, previewBaseUrl)
      : (previewBaseUrl ?? null);

  const emptyMessage =
    target.kind === "site"
      ? t("sectionsEditor.seoEditor.noSiteSeoBlock")
      : resolved
        ? t("sectionsEditor.seoEditor.noSeoSchema")
        : t("sectionsEditor.seoEditor.couldNotLoadSeo");
  const showPageSeoChrome = isPageTarget && resolved;
  const showSiteForm = target.kind === "site" && resolved && seoSchema;

  return (
    <div className="flex h-full w-full flex-col">
      <div className="flex h-12 shrink-0 items-center gap-2 border-b px-4">
        {target.kind === "page" ? (
          <nav className="flex min-w-0 items-center gap-1 text-sm">
            <button
              type="button"
              onClick={handleBack}
              title={target.pageName}
              className="min-w-0 truncate rounded-[var(--studio-control-radius,var(--radius-md))] px-1 py-0.5 text-muted-foreground transition-colors hover:bg-accent hover:text-accent-foreground"
            >
              {target.pageName}
            </button>
            <ChevronRight className="size-3 shrink-0 text-muted-foreground/60" />
            <span className="px-1 py-0.5 font-medium text-foreground">SEO</span>
          </nav>
        ) : (
          <div className="flex min-w-0 items-center gap-2">
            <CreditCardSearch
              size={16}
              className="shrink-0 text-muted-foreground"
            />
            <span className="text-sm font-medium">
              {t("sectionsEditor.seoEditor.defaultSeoLabel")}
            </span>
            <span className="hidden truncate text-xs text-muted-foreground sm:inline">
              · {t("sectionsEditor.seoEditor.appliedToEveryPage")}
            </span>
          </div>
        )}

        <div className="ml-auto flex shrink-0 items-center gap-2">
          {isPending && <Spinner className="size-3.5 text-muted-foreground" />}
          {target.kind === "page" && onEditDefaultSeo && (
            <Button
              type="button"
              variant="outline"
              size="sm"
              onClick={onEditDefaultSeo}
            >
              <CreditCardSearch size={14} />
              {t("sectionsEditor.seoEditor.editDefaultSeoButton")}
            </Button>
          )}
        </div>
      </div>

      {!resolved || (!showPageSeoChrome && !showSiteForm) ? (
        <div className="flex flex-1 items-center justify-center px-6 text-center text-sm text-muted-foreground">
          {emptyMessage}
        </div>
      ) : (
        <div className="flex min-h-0 flex-1">
          <ScrollArea className="w-full max-w-md shrink-0 border-r [&_[data-slot=scroll-area-viewport]>div]:!block">
            <div className="px-5 py-4">
              {showPageSeoChrome ? (
                <>
                  <p className="mb-3 text-xs text-muted-foreground">
                    {t("sectionsEditor.seoEditor.emptyFieldsHint")}
                  </p>
                  <PageSeoForm
                    rawSeo={displayRawSeo}
                    innerSeo={effectiveSeo}
                    defaultResolveType={defaultResolveType}
                    seoSchema={seoSchema}
                    activeResolveType={activeResolveType}
                    seoTypeOptions={resolved.seoTypeOptions}
                    formResetKey={formResetKey}
                    siteDefaultSeo={siteDefaultSeo}
                    onPersistRaw={(raw) => {
                      setRawSeoOverride(raw);
                      persistRawSeo(raw);
                    }}
                    onInnerChange={(inner) => {
                      setFormValue(inner);
                      persistSeo(inner);
                    }}
                    onClearForm={clearSeoForm}
                    onBumpFormKey={bumpSeoFormKey}
                    asyncRenderAvailable={asyncRenderAvailable}
                  />
                </>
              ) : (
                seoSchema &&
                activeResolveType && (
                  <SeoFormFields
                    schema={seoSchema}
                    resolveType={activeResolveType}
                    value={effectiveSeo}
                    formResetKey={formResetKey}
                    onChange={handleChange}
                  />
                )
              )}
            </div>
          </ScrollArea>
          <ScrollArea className="min-w-0 flex-1 [&_[data-slot=scroll-area-viewport]>div]:!block">
            <div className="@container px-5 py-4">
              <SeoPreview seo={previewSeo} url={previewUrl} path={path} />
            </div>
          </ScrollArea>
        </div>
      )}
    </div>
  );
}

function safeUrl(path: string, base: string): string | null {
  try {
    return new URL(path, base).href;
  } catch {
    return base;
  }
}

function mergeSeo(
  base: Record<string, unknown>,
  override: Record<string, unknown>,
): Record<string, unknown> {
  const pageRt = override.__resolveType;
  const siteRt = base.__resolveType;
  if (
    typeof pageRt === "string" &&
    typeof siteRt === "string" &&
    pageRt !== siteRt
  ) {
    return { ...override };
  }
  const merged = { ...base };
  for (const [key, value] of Object.entries(override)) {
    if (key === "__resolveType") continue;
    if (value === undefined || value === null) continue;
    if (typeof value === "string" && value.trim() === "") continue;
    merged[key] = value;
  }
  return merged;
}
