import { useVirtualMCP } from "@/sdk/hooks/use-virtual-mcp";
import { useRef, useState } from "react";
import { File02, Film01, Trash01, Upload01 } from "@untitledui/icons";
import { toast } from "sonner";
import { Button } from "@decocms/ui/components/button.tsx";
import { Input } from "@decocms/ui/components/input.tsx";
import { cn } from "@decocms/ui/lib/utils.ts";
import { useT } from "@/i18n/use-t.ts";
import {
  FilePickerDialog,
  LAST_CONFIG_KEY,
} from "@/components/file-picker/file-picker-dialog";
import {
  managedSiteConfig,
  matchSiteSlugConfig,
} from "@/components/file-picker/match-site-slug-config";
import { useFileConfigsQuery } from "@/hooks/use-file-configs";
import { useFilePickerUpload } from "@/hooks/use-file-picker";
import { useVtexMediaUpload } from "@/hooks/use-vtex-media-upload";
import { isDecoMediaUrl } from "@/components/file-picker/asset-utils";
import { useServeAssetSrc, useServeAssetUpload } from "@/cms/use-asset-upload";
import { ClickToReplaceOverlay } from "./click-to-replace-overlay";
import { extractUrl } from "./extract-url";
import { FieldLabel } from "./field-label";
import type { FieldProps } from "./field-props";
import { basename, extension } from "./media-filename";
import { MediaTransformControls } from "./media-transform-controls";
import { resolveTargetConfigId } from "./resolve-target-config-id";
import { videoEmbedUrl } from "./video-embed";

/** Media Transforms' limits: a longer or larger video is delivered as uploaded. */
const OPTIMIZABLE_VIDEO_BYTES = 16 * 1024 * 1024;
const OPTIMIZABLE_VIDEO_SECONDS = 60;

/** The file's duration in seconds, NaN when the browser cannot read it. */
function videoDuration(file: File): Promise<number> {
  return new Promise((resolve) => {
    const video = document.createElement("video");
    // A no-op on the browser-made blob: URL; it marks the src as escaped for CodeQL.
    const src = encodeURI(URL.createObjectURL(file));
    const done = (seconds: number) => {
      URL.revokeObjectURL(src);
      resolve(seconds);
    };
    video.preload = "metadata";
    video.onloadedmetadata = () => done(video.duration);
    video.onerror = () => done(Number.NaN);
    video.src = src;
  });
}

/** Whether the delivery CDN will serve this upload as is instead of an optimized copy. */
async function exceedsVideoOptimization(
  file: File,
  uploadedBytes: number,
): Promise<boolean> {
  return (
    uploadedBytes > OPTIMIZABLE_VIDEO_BYTES ||
    (await videoDuration(file)) >= OPTIMIZABLE_VIDEO_SECONDS
  );
}

/** The video's first frame as a JPEG, read from the local file (no request, no sound). */
async function firstFrame(file: File): Promise<File | null> {
  const video = document.createElement("video");
  // A no-op on the browser-made blob: URL; it marks the src as escaped for CodeQL.
  const src = encodeURI(URL.createObjectURL(file));
  try {
    video.muted = true;
    video.preload = "auto";
    await new Promise((resolve, reject) => {
      video.onloadeddata = resolve;
      video.onerror = reject;
      video.src = src;
    });
    const canvas = document.createElement("canvas");
    canvas.width = video.videoWidth;
    canvas.height = video.videoHeight;
    canvas.getContext("2d")?.drawImage(video, 0, 0);
    const blob = await new Promise<Blob | null>((resolve) =>
      canvas.toBlob(resolve, "image/jpeg", 0.85),
    );
    const name = `${file.name.replace(/\.[^.]+$/, "")}-poster.jpg`;
    return blob && new File([blob], name, { type: "image/jpeg" });
  } catch {
    return null;
  } finally {
    URL.revokeObjectURL(src);
  }
}

function ExtBadge({ ext }: { ext: string }) {
  if (!ext) return null;
  return (
    <span className="shrink-0 rounded-[var(--studio-control-radius,var(--radius))] bg-muted px-1.5 py-0.5 text-2xs font-medium uppercase text-muted-foreground">
      {ext}
    </span>
  );
}

export function FileField({
  schema,
  value,
  onChange,
  path,
  label,
  sandbox,
  onPosterChange,
}: FieldProps) {
  const t = useT();
  const project = useVirtualMCP(sandbox?.virtualMcpId);
  const explicitConfigId = project?.metadata?.assetStorageConfigId;
  const isVideo = schema.format === "video-uri";
  const strValue = extractUrl(value);
  // The new media flow (embeds, posters, VTEX files) needs the org's flag.
  const mediaFlow = useVtexMediaUpload();
  const embedSrc = mediaFlow && isVideo ? videoEmbedUrl(strValue) : null;
  const [pickerOpen, setPickerOpen] = useState(false);
  const [isDragging, setIsDragging] = useState(false);
  const fileName = strValue ? basename(strValue, mediaFlow) : "";
  const ext = fileName ? extension(fileName) : "";

  // A connected `deco serve` writes uploads into the repository instead, so
  // Studio's file storage (and its bucket picker) is left out.
  const serveUpload = useServeAssetUpload(sandbox);
  const configsQuery = useFileConfigsQuery({ enabled: !serveUpload });
  const upload = useFilePickerUpload();
  const fileInputRef = useRef<HTMLInputElement>(null);
  /** Choose a file: the system file dialog for `deco serve`, else the picker. */
  const browse = () =>
    serveUpload ? fileInputRef.current?.click() : setPickerOpen(true);
  const previewSrc = useServeAssetSrc(sandbox, strValue);
  const lockedConfig = matchSiteSlugConfig(
    configsQuery.data?.configs ?? [],
    sandbox?.siteSlug,
    explicitConfigId,
    mediaFlow,
  );
  const lockedConfigId = lockedConfig?.id ?? null;
  const fallbackConfigId = mediaFlow
    ? (managedSiteConfig(configsQuery.data?.configs ?? [], sandbox?.siteSlug)
        ?.id ?? null)
    : null;

  const targetConfigId = () =>
    resolveTargetConfigId(
      configsQuery.data?.configs ?? [],
      lockedConfigId,
      typeof window !== "undefined"
        ? window.localStorage.getItem(LAST_CONFIG_KEY)
        : null,
    );

  /** Offers the uploaded video's first frame as the empty poster beside the field. */
  function offerPoster(video: File | undefined) {
    if (!mediaFlow || !isVideo || !video || !onPosterChange) return;
    const setPoster = onPosterChange;
    toast(t("sectionsEditor.fileField.posterOffer"), {
      action: {
        label: t("sectionsEditor.fileField.posterUse"),
        onClick: async () => {
          const frame = await firstFrame(video);
          const configId = targetConfigId();
          try {
            if (!frame || !configId) throw new Error("no frame");
            const result = await upload.mutateAsync({
              configId,
              file: frame,
              virtualMcpId: sandbox?.virtualMcpId,
              fallbackConfigId,
            });
            setPoster(result.publicUrl);
          } catch {
            toast.error(t("sectionsEditor.fileField.posterFailed"));
          }
        },
      },
    });
  }

  async function handleFiles(files: FileList | File[] | null) {
    if (!files) return;
    let list = Array.from(files);
    if (list.length === 0) return;
    if (isVideo) {
      list = list.filter((f) => f.type.startsWith("video/"));
      if (list.length === 0) {
        toast.error(t("sectionsEditor.fileField.videoFileError"));
        return;
      }
    }

    if (serveUpload) {
      try {
        onChange(await serveUpload(list[0]!));
      } catch (err) {
        toast.error(
          err instanceof Error
            ? err.message
            : t("sectionsEditor.fileField.uploadFailed"),
        );
      }
      return;
    }

    const configId = targetConfigId();
    if (!configId) {
      setPickerOpen(true);
      return;
    }

    try {
      const result = await upload.mutateAsync({
        configId,
        file: list[0]!,
        virtualMcpId: sandbox?.virtualMcpId,
        fallbackConfigId,
      });
      onChange(result.publicUrl);
      offerPoster(list[0]);
      // The store's VTEX serves the file as uploaded (already compressed
      // here); the delivery CDN's limits only concern Studio storage.
      if (
        mediaFlow &&
        isVideo &&
        result.vtex !== "uploaded" &&
        (await exceedsVideoOptimization(list[0]!, result.size))
      ) {
        toast.info(t("sectionsEditor.fileField.videoNotOptimized"), {
          description: t("sectionsEditor.fileField.videoNotOptimizedHint"),
        });
      }
      if (list.length > 1) {
        toast.info(
          t("sectionsEditor.fileField.multiFileWarning", {
            fileName: list[0]!.name,
          }),
        );
      }
    } catch (err) {
      toast.error(
        err instanceof Error
          ? err.message
          : t("sectionsEditor.fileField.uploadFailed"),
      );
    }
  }

  function onDragOver(e: React.DragEvent) {
    e.preventDefault();
    if (e.dataTransfer.types.includes("Files")) setIsDragging(true);
  }
  function onDragLeave(e: React.DragEvent) {
    if (e.currentTarget === e.target) setIsDragging(false);
  }
  function onDrop(e: React.DragEvent) {
    e.preventDefault();
    // Stop the drop from bubbling to the chat composer's window-level
    // drop listener (input.tsx `useWindowFileDrop`), which would otherwise
    // upload the same file into the chat input too.
    e.stopPropagation();
    setIsDragging(false);
    handleFiles(e.dataTransfer.files);
  }

  return (
    // See ImageField for the grid-cols-[minmax(0,1fr)] rationale —
    // bulletproofs against any broken min-w-0 chain above. No
    // `overflow-hidden`: it clips the input/button focus rings and right
    // borders; the grid track already caps width.
    <div className="grid w-full min-w-0 grid-cols-[minmax(0,1fr)] gap-2">
      <div className="min-w-0">
        <FieldLabel
          htmlFor={path}
          label={label}
          description={schema.description}
          labelClassName="text-muted-foreground"
          virtualMcpId={sandbox?.virtualMcpId}
        />
      </div>

      <div
        onDragOver={onDragOver}
        onDragLeave={onDragLeave}
        onDrop={onDrop}
        className={cn(
          "group relative w-full overflow-hidden rounded-[var(--studio-surface-radius,var(--radius-xl))] border shadow-edge border-border/60 bg-muted/30 transition",
          isDragging && "border-primary ring-2 ring-primary/30",
          upload.isPending && "pointer-events-none opacity-60",
        )}
      >
        {strValue ? (
          embedSrc ? (
            <iframe
              key={embedSrc}
              src={embedSrc}
              title={t("sectionsEditor.fileField.videoPreview")}
              allow="encrypted-media; picture-in-picture"
              // oxlint-disable-next-line react/iframe-missing-sandbox -- the frame is always youtube-nocookie.com or player.vimeo.com, so allow-same-origin keeps THEIR origin; YouTube's player stays blank without it
              sandbox="allow-scripts allow-same-origin allow-presentation"
              referrerPolicy="strict-origin-when-cross-origin"
              className="block h-40 w-full border-0 bg-black"
            />
          ) : isVideo ? (
            <>
              <button
                type="button"
                onClick={browse}
                aria-label={t("sectionsEditor.fileField.replaceVideoLabel")}
                className="relative block h-40 w-full cursor-pointer overflow-hidden bg-black"
              >
                <video
                  key={strValue}
                  src={previewSrc}
                  preload="metadata"
                  className="h-full w-full object-contain"
                />
                <ClickToReplaceOverlay />
              </button>
              <div className="flex items-center gap-2 border-t border-border/60 bg-background/50 px-3 py-2">
                <Film01 size={14} className="shrink-0 text-muted-foreground" />
                <p className="min-w-0 flex-1 truncate text-xs text-muted-foreground">
                  {fileName}
                </p>
                <ExtBadge ext={ext} />
              </div>
            </>
          ) : (
            <button
              type="button"
              onClick={browse}
              aria-label={t("sectionsEditor.fileField.replaceFileLabel")}
              className="flex w-full cursor-pointer items-center gap-3 px-3 py-2.5 text-left hover:bg-accent"
            >
              <div className="flex size-10 shrink-0 items-center justify-center rounded-md bg-background">
                <File02 size={18} className="text-muted-foreground" />
              </div>
              <div className="min-w-0 flex-1">
                <p className="truncate text-sm font-medium">{fileName}</p>
                <p className="truncate text-xs text-muted-foreground">
                  {strValue}
                </p>
              </div>
              <ExtBadge ext={ext} />
            </button>
          )
        ) : (
          <button
            type="button"
            onClick={browse}
            className="flex w-full flex-col items-center justify-center gap-2 py-8 text-sm text-muted-foreground hover:bg-accent hover:text-foreground"
          >
            {isVideo ? <Film01 size={20} /> : <File02 size={20} />}
            <span className="text-sm font-medium">
              {upload.isPending
                ? t("sectionsEditor.fileField.uploading")
                : isVideo
                  ? t("sectionsEditor.fileField.dropVideoHint")
                  : t("sectionsEditor.fileField.dropFileHint")}
            </span>
            <span className="text-xs text-muted-foreground">
              {t("sectionsEditor.fileField.sizeLimit")}
            </span>
          </button>
        )}

        {isDragging && (
          <div className="pointer-events-none absolute inset-0 flex items-center justify-center bg-primary/10 backdrop-blur-[1px]">
            <span className="rounded-md bg-background px-3 py-1.5 text-xs font-medium shadow-soft">
              {t("sectionsEditor.fileField.dropToUpload")}
            </span>
          </div>
        )}
      </div>

      <div className="flex w-full min-w-0 items-center gap-2">
        <Input
          id={path}
          type="url"
          value={strValue}
          onChange={(e) => onChange(e.target.value)}
          placeholder={
            mediaFlow && isVideo
              ? t("sectionsEditor.fileField.videoUrlPlaceholder")
              : "https://..."
          }
          className="h-9 min-w-0 flex-1"
        />
        {!strValue && (
          <Button
            type="button"
            variant="outline"
            size="sm"
            onClick={browse}
            className="h-9 shrink-0"
          >
            <Upload01 size={14} />
            {t("sectionsEditor.fileField.browseButton")}
          </Button>
        )}
        {isVideo &&
          strValue &&
          !(mediaFlow && (embedSrc || isDecoMediaUrl(strValue))) && (
            <MediaTransformControls
              value={strValue}
              onChange={onChange}
              showMuted
            />
          )}
        {strValue && (
          <Button
            type="button"
            variant="ghost"
            size="sm"
            onClick={() => onChange("")}
            className="h-9 shrink-0"
            aria-label={t("sectionsEditor.fileField.removeFileLabel")}
          >
            <Trash01 size={14} />
          </Button>
        )}
      </div>

      {serveUpload ? (
        <input
          ref={fileInputRef}
          type="file"
          accept={isVideo ? "video/*" : undefined}
          className="hidden"
          onChange={(e) => {
            void handleFiles(e.target.files);
            e.target.value = "";
          }}
        />
      ) : (
        <FilePickerDialog
          open={pickerOpen}
          onOpenChange={setPickerOpen}
          mode="any"
          onSelect={(url, uploaded) => {
            onChange(url);
            offerPoster(uploaded);
          }}
          lockedConfigId={lockedConfigId ?? null}
          virtualMcpId={sandbox?.virtualMcpId}
          fallbackConfigId={fallbackConfigId}
          currentUrl={strValue}
        />
      )}
    </div>
  );
}
