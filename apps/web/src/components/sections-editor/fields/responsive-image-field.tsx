import { type ReactNode, useState } from "react";
import { Image01, Link01, Monitor01, Phone01 } from "@untitledui/icons";
import { Label } from "@decocms/ui/components/label.tsx";
import { cn } from "@decocms/ui/lib/utils.ts";
import { FilePickerDialog } from "@/components/file-picker/file-picker-dialog";
import { useT } from "@/i18n/use-t.ts";
import type { SandboxConfig } from "./field-props";
import {
  getQualityFromUrl,
  QUALITY_OPTIONS,
  setQualityOnUrl,
} from "./media-url-params";
import { ToolbarButton, ToolbarDivider } from "../toolbar-button";
import { ImageUrlPopover } from "./image-url-popover";
import { safeImageSrc } from "./safe-image-url";
import { useImageUpload } from "./use-image-upload";

/**
 * A desktop image paired with an optional mobile one — the shape the blog app
 * now takes for a post cover (`image` / `mobileImage`) and for a body image
 * block (`url` / `mobileUrl`).
 *
 * The two sources share ONE preview: a desktop/mobile pair in the toolbar
 * swaps which URL is being edited, so the URL field and the quality control
 * always act on the breakpoint you are looking at. Stacking a second preview
 * doubled the height of a field most posts fill once.
 *
 * Everything is on the surface or one labelled click away — no "⋮". A prop an
 * author cannot find is a prop that never gets filled.
 */
export function ResponsiveImageField({
  value,
  mobileValue,
  onChange,
  onMobileChange,
  label,
  alt,
  toolbarExtras,
  sandbox,
}: {
  value: unknown;
  mobileValue: unknown;
  onChange: (next: string | undefined) => void;
  onMobileChange: (next: string | undefined) => void;
  /** Omit where the surrounding surface already names the field. */
  label?: string;
  /** Alt text for the preview itself; the owner decides where it is edited. */
  alt?: string;
  /** Extra toolbar buttons, rendered first — a block's own width/priority. */
  toolbarExtras?: ReactNode;
  sandbox?: SandboxConfig | null;
}) {
  const t = useT();
  const [onMobile, setOnMobile] = useState(false);
  const [pickerOpen, setPickerOpen] = useState(false);
  /**
   * The address being typed, or `null` while the panel is closed. Held here
   * and not in the panel so that closing it — including via the toolbar
   * button, which swallows the blur that would commit — keeps the text long
   * enough to store it.
   */
  const [urlDraft, setUrlDraft] = useState<string | null>(null);
  const [urlNotice, setUrlNotice] = useState<string | null>(null);
  const urlOpen = urlDraft !== null;
  /**
   * The URL whose load failed, rather than a boolean: switching slot or
   * source clears the error on its own, and the <img> below needs no `key`.
   * Remounting it on every src change drops the painted frame, which is what
   * made the preview flicker and shift while a new quality loaded.
   */
  const [failedUrl, setFailedUrl] = useState<string | null>(null);

  const str = (v: unknown) => (typeof v === "string" ? v : "");
  const mobileUrl = str(mobileValue);
  const active = onMobile ? mobileUrl : str(value);

  // Sanitized here too, not only where the author types: a value already in
  // the payload — hand-edited, or written by another editor — never passed
  // through {@link ImageUrlPopover}.
  const src = safeImageSrc(active);
  const errored = !!active && (failedUrl === active || !src);
  const quality = getQualityFromUrl(src);
  const urlLabel = onMobile
    ? t("sectionsEditor.imageField.mobileUrlLabel")
    : t("sectionsEditor.imageField.urlLabel");

  const setActive = (next: string | undefined) =>
    (onMobile ? onMobileChange : onChange)(next || undefined);

  /**
   * Keep an open panel pointed at the address the slot actually holds. The
   * rest of the toolbar writes that address too — quality, the picker, a
   * drop — and a draft left behind would undo their write the moment the
   * panel closed over it.
   *
   * Which slot is part of the identity, not just the address: the two can
   * hold the same URL, and watching the value alone would see no change
   * across a switch and leave the edit meant for one slot aimed at the other.
   */
  const slot = `${onMobile ? "mobile" : "desktop"}:${active}`;
  const [seenSlot, setSeenSlot] = useState(slot);
  if (seenSlot !== slot) {
    setSeenSlot(slot);
    if (urlDraft !== null) {
      setUrlDraft(active);
      setUrlNotice(null);
    }
  }

  const closeUrl = () => {
    setUrlDraft(null);
    setUrlNotice(null);
  };

  /**
   * Store the typed address. Returns false, leaving the panel open with the
   * reason, for a scheme that must never reach a `src`.
   */
  const storeUrlDraft = () => {
    const draft = urlDraft ?? "";
    const next = safeImageSrc(draft);
    if (!next && draft.trim()) {
      setUrlNotice(t("sectionsEditor.imageField.unsafeUrl"));
      return false;
    }
    if (next !== active) setActive(next || undefined);
    return true;
  };

  const commitUrl = () => {
    if (storeUrlDraft()) closeUrl();
  };

  const toggleUrl = () => {
    if (urlOpen) commitUrl();
    else setUrlDraft(active);
  };

  /**
   * Switch breakpoint, storing first: these buttons swallow the blur that
   * would commit, so an address typed for this slot has to be written before
   * the panel re-points at the other one. A refused address stays put, with
   * its reason, rather than vanishing on the way across.
   */
  const showSlot = (mobile: boolean) => {
    if (urlOpen && !storeUrlDraft()) return;
    setOnMobile(mobile);
  };

  const { isDragging, isPending, lockedConfigId, fallbackConfigId, dropProps } =
    useImageUpload({
      siteSlug: sandbox?.siteSlug,
      virtualMcpId: sandbox?.virtualMcpId,
      onUploaded: setActive,
      onNeedsPicker: () => setPickerOpen(true),
    });

  return (
    <div {...dropProps} className="group/image relative space-y-2">
      {label && <Label className="text-muted-foreground">{label}</Label>}

      {/* Over the image, not above it: a bar placed above is clipped when the
          field is the first thing in its panel. */}
      <div className="pointer-events-none absolute inset-x-0 top-2 z-10 flex justify-center">
        <div className="pointer-events-none relative flex items-center gap-0.5 rounded-md bg-popover p-0.5 opacity-0 shadow-soft transition-opacity group-hover/image:pointer-events-auto group-hover/image:opacity-100 group-focus-within/image:pointer-events-auto group-focus-within/image:opacity-100">
          {toolbarExtras}
          {toolbarExtras && <ToolbarDivider />}

          <ToolbarButton
            active={!onMobile}
            label={t("sectionsEditor.imageField.desktopSlot")}
            onClick={() => showSlot(false)}
          >
            <Monitor01 size={14} />
          </ToolbarButton>
          <ToolbarButton
            active={onMobile}
            label={t("sectionsEditor.imageField.mobileSlot")}
            onClick={() => showSlot(true)}
          >
            {/* Tinted when a mobile image exists, so its presence reads
                without opening the slot. */}
            <Phone01 size={14} className={cn(mobileUrl && "text-primary")} />
          </ToolbarButton>

          <ToolbarButton active={urlOpen} label={urlLabel} onClick={toggleUrl}>
            <Link01 size={14} />
          </ToolbarButton>

          {/* Quality is a `?quality=` param on the slot's own URL, so it is
              offered only for a URL that has a query string to carry it. On a
              `data:` image everything after the first comma is payload, and
              appending to it corrupts the picture — and the scheme test has to
              run on the parsed `src`, since `DATA:` and a scheme this field
              refuses outright both slip past a check on the raw text. */}
          {src && !src.toLowerCase().startsWith("data:") && (
            <>
              <ToolbarDivider />
              {QUALITY_OPTIONS.map((option) => (
                <ToolbarButton
                  key={option}
                  active={quality === option}
                  label={option}
                  onClick={() =>
                    setActive(
                      setQualityOnUrl(
                        src,
                        quality === option ? undefined : option,
                      ),
                    )
                  }
                >
                  <span className="px-0.5 text-xs capitalize">{option}</span>
                </ToolbarButton>
              ))}
            </>
          )}

          {urlDraft !== null && (
            <ImageUrlPopover
              draft={urlDraft}
              notice={urlNotice}
              label={urlLabel}
              placeholder={t("sectionsEditor.imageField.urlPlaceholder")}
              onDraftChange={(next) => {
                setUrlNotice(null);
                setUrlDraft(next);
              }}
              onCommit={commitUrl}
              onCancel={closeUrl}
            />
          )}
        </div>
      </div>

      <button
        type="button"
        onClick={() => setPickerOpen(true)}
        aria-label={t("sectionsEditor.imageField.replaceImage")}
        className={cn(
          "relative block w-full cursor-pointer overflow-hidden rounded-[var(--studio-surface-radius,var(--radius-xl))] transition",
          !active &&
            "border border-dashed border-border/60 bg-muted/30 hover:bg-accent",
          isDragging && "ring-2 ring-primary/40",
          isPending && "pointer-events-none opacity-60",
        )}
      >
        {src && !errored ? (
          <img
            src={src}
            alt={alt ?? ""}
            onError={() => setFailedUrl(active)}
            className="block h-auto w-full"
          />
        ) : (
          <span className="flex h-32 w-full flex-col items-center justify-center gap-1.5 text-sm text-muted-foreground">
            <Image01 size={20} />
            {isPending
              ? t("sectionsEditor.imageField.uploading")
              : errored
                ? t("sectionsEditor.imageField.previewUnavailable")
                : onMobile
                  ? t("sectionsEditor.imageField.dropMobileImage")
                  : t("sectionsEditor.imageField.dropImageOrClickToBrowse")}
          </span>
        )}

        {isDragging && (
          <span className="pointer-events-none absolute inset-0 flex items-center justify-center bg-primary/10 backdrop-blur-[1px]">
            <span className="rounded-md bg-background px-3 py-1.5 text-xs font-medium shadow-soft">
              {t("sectionsEditor.imageField.dropToUpload")}
            </span>
          </span>
        )}
      </button>

      <FilePickerDialog
        open={pickerOpen}
        onOpenChange={setPickerOpen}
        mode="image"
        onSelect={setActive}
        lockedConfigId={lockedConfigId}
        virtualMcpId={sandbox?.virtualMcpId}
        fallbackConfigId={fallbackConfigId}
        currentUrl={active}
      />
    </div>
  );
}
