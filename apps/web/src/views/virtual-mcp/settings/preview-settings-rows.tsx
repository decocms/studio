import type { ReactNode } from "react";
import type { Control, FieldValues } from "react-hook-form";
import { SettingsCardRow } from "@/components/settings/settings-section";
import { FastPreviewField } from "@/components/sandbox/runtime-card/fast-preview-field";
import { InPlaceRenderField } from "@/components/sandbox/runtime-card/in-place-render-field";
import { MobileAppField } from "@/components/sandbox/runtime-card/mobile-app-field";
import { PreviewServerUrlField } from "@/components/sandbox/runtime-card/preview-server-url-field";
import { PullRequestDraftsField } from "@/components/sandbox/runtime-card/pull-request-drafts-field";
import { sanitizeSiteUrl } from "@decocms/shared/deco-site-production-url";
import { useT } from "@/i18n/use-t.ts";
import { LinkExternal01 } from "@untitledui/icons";
import { DEFAULT_MCP_APP_URL_ORIGINS } from "@decocms/shared/mcp-apps/app-url";
import { editorConnectionOrigin } from "@decocms/shared/sdk";

/**
 * The deco Editor's settings view for a site (`<editor>/:org/:site/settings`,
 * its standalone router), or its org page without a site slug. Null when the
 * deployment allowlists no Editor origin.
 */
export function editorSettingsUrlOf(
  allowedOrigins: readonly string[] | undefined,
  orgSlug: string,
  site: string | null,
): string | null {
  const origin = editorConnectionOrigin(
    allowedOrigins ?? DEFAULT_MCP_APP_URL_ORIGINS,
  );
  if (!origin) return null;
  const org = encodeURIComponent(orgSlug);
  return site
    ? `${origin}/${org}/${encodeURIComponent(site)}/settings`
    : `${origin}/${org}`;
}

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
 * With the project's Editor v8 on, the deco Editor owns the preview server URL
 * and in-place render: those two rows give way to a note linking to the
 * Editor's settings (`editorSettingsUrl`). Stored values are untouched.
 */
export function PreviewSettingsRows<T extends FieldValues>({
  control,
  isBlocksV8,
  previewServerUrl,
  fastPreview,
  backgroundCommit,
  editorV8 = false,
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
  /** The project's Editor v8 setting. */
  editorV8?: boolean;
  /** The deco Editor's settings view for this site, linked when Editor v8 is on. */
  editorSettingsUrl?: string | null;
}) {
  const t = useT();
  const fastPreviewOn = isBlocksV8 || !!fastPreview;
  return (
    <>
      <SettingsCardRow>
        {editorV8 ? (
          <p className="text-xs text-muted-foreground">
            {t("sandbox.cmsSettings.editorV8.previewInEditor")}{" "}
            {editorSettingsUrl && (
              <a
                href={editorSettingsUrl}
                target="_blank"
                rel="noopener noreferrer"
                className="inline-flex items-center gap-1 font-medium text-foreground underline underline-offset-2"
              >
                {t("sandbox.cmsSettings.editorV8.editInEditor")}
                <LinkExternal01 size={12} />
              </a>
            )}
          </p>
        ) : (
          <PreviewServerUrlField control={control} isBlocksV8={isBlocksV8} />
        )}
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
      {fastPreviewOn && !editorV8 && (
        <SettingsCardRow>
          <InPlaceRenderField control={control} fastPreview={fastPreviewOn} />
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
