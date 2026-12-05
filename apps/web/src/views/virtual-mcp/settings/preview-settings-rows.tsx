import type { ReactNode } from "react";
import type { Control, FieldValues } from "react-hook-form";
import { SettingsCardRow } from "@/components/settings/settings-section";
import { FastPreviewField } from "@/components/sandbox/runtime-card/fast-preview-field";
import { InPlaceRenderField } from "@/components/sandbox/runtime-card/in-place-render-field";
import { MobileAppField } from "@/components/sandbox/runtime-card/mobile-app-field";
import { PreviewServerUrlField } from "@/components/sandbox/runtime-card/preview-server-url-field";
import { PullRequestDraftsField } from "@/components/sandbox/runtime-card/pull-request-drafts-field";
import { sanitizeSiteUrl } from "@decocms/shared/deco-site-production-url";
import { Button } from "@decocms/ui/components/button.tsx";
import { useT } from "@/i18n/use-t.ts";

/**
 * The Preview card's rows: the preview server URL, then the Fast Preview
 * switch it gates and, with Fast Preview on, in-place render and the
 * organization's background-commit row (`backgroundCommit`, which renders its
 * own row or nothing).
 *
 * A Blocks v8 site is always Fast Preview (`fastPreviewCapability`), so it
 * gets no Fast Preview switch: in its place, a hint while there is no URL
 * (without one, new chats start a coding session), and in-place render is
 * always offered. v7 keeps all three, as on main. A v8 site can also be an
 * Eitri mobile app, previewed on a phone in its Dev build.
 *
 * With "Editor v8" on, deco Editor owns the preview server URL and in-place
 * render: they show read-only, with a link to edit them in the Editor (the
 * update tool refuses changes to them too).
 */
export function PreviewSettingsRows<T extends FieldValues>({
  control,
  isBlocksV8,
  previewServerUrl,
  fastPreview,
  backgroundCommit,
  editorOwned = false,
  editorSettingsUrl,
}: {
  control: Control<T>;
  isBlocksV8: boolean;
  /** Watched `metadata.previewServerUrl`. */
  previewServerUrl: string | null | undefined;
  /** Watched `metadata.fastPreview`. */
  fastPreview: boolean | null | undefined;
  /** v7 only: the v8 hosted CMS does not commit saves to a branch. */
  backgroundCommit?: ReactNode;
  /** Editor v8: deco Editor owns the preview server URL and in-place render. */
  editorOwned?: boolean;
  /** Where those settings are edited in deco Editor. */
  editorSettingsUrl?: string | null;
}) {
  const t = useT();
  const fastPreviewOn = isBlocksV8 || !!fastPreview;
  return (
    <>
      {editorOwned && (
        <SettingsCardRow>
          <div className="flex items-center justify-between gap-4">
            <p className="text-xs text-muted-foreground min-w-0">
              {t("sandbox.cmsSettings.preview.editorOwned")}
            </p>
            {editorSettingsUrl && (
              <Button size="sm" variant="outline" className="shrink-0" asChild>
                <a href={editorSettingsUrl} target="_blank" rel="noreferrer">
                  {t("sandbox.cmsSettings.preview.editInEditor")}
                </a>
              </Button>
            )}
          </div>
        </SettingsCardRow>
      )}
      <SettingsCardRow>
        <PreviewServerUrlField
          control={control}
          isBlocksV8={isBlocksV8}
          readOnly={editorOwned}
        />
      </SettingsCardRow>
      {isBlocksV8 ? (
        !sanitizeSiteUrl(previewServerUrl) && (
          <SettingsCardRow>
            <p className="text-xs text-muted-foreground">
              {t("sandbox.cmsSettings.blocksV8.needsPreviewServerUrl")}
            </p>
          </SettingsCardRow>
        )
      ) : (
        <SettingsCardRow>
          <FastPreviewField
            control={control}
            previewServerUrl={previewServerUrl}
          />
        </SettingsCardRow>
      )}
      {fastPreviewOn && (
        <SettingsCardRow>
          <InPlaceRenderField
            control={control}
            fastPreview={fastPreviewOn}
            readOnly={editorOwned}
          />
        </SettingsCardRow>
      )}
      {fastPreviewOn && !isBlocksV8 && backgroundCommit}
      {fastPreviewOn && !isBlocksV8 && (
        <SettingsCardRow>
          <PullRequestDraftsField control={control} />
        </SettingsCardRow>
      )}
      {isBlocksV8 && (
        <SettingsCardRow>
          <MobileAppField control={control} />
        </SettingsCardRow>
      )}
    </>
  );
}
