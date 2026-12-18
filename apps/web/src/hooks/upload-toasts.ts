import { toast } from "sonner";
import type { TFunction } from "@/i18n/use-t.ts";

/** What happened to a file a VTEX project sent to its store; see `vtex-file-manager.ts` in the API. */
export type VtexUploadOutcome =
  | "uploaded"
  | "missing_permission"
  | "too_large"
  | "unsupported_type"
  | "failed";

const VTEX_REASON = {
  missing_permission: "filePicker.upload.vtexMissingPermission",
  too_large: "filePicker.upload.vtexTooLarge",
  unsupported_type: "filePicker.upload.vtexUnsupportedType",
  failed: "filePicker.upload.vtexFailed",
} as const;

/**
 * One toast per upload: where the file was saved, and in a short line why it
 * isn't where the author expected. Sonner merges toasts sharing an id, so a
 * later outcome replaces an earlier one and each call sets its description.
 */
const UPLOAD_TOAST = "media-upload";

/** Progress of a video being compressed before its upload. */
export function toastVideoProgress(t: TFunction, percent: number) {
  toast.loading(t("filePicker.upload.optimizingVideo", { percent }), {
    id: UPLOAD_TOAST,
    description: undefined,
  });
}

export function dismissUploadToast() {
  toast.dismiss(UPLOAD_TOAST);
}

export function toastUploadOutcome(
  t: TFunction,
  outcome: { vtex?: VtexUploadOutcome; bucketRefused?: boolean },
) {
  if (outcome.vtex === "uploaded") {
    toast.success(t("filePicker.upload.vtexUploaded"), {
      id: UPLOAD_TOAST,
      description: undefined,
    });
  } else if (outcome.vtex) {
    toast.warning(t("filePicker.upload.savedToStudio"), {
      id: UPLOAD_TOAST,
      description: t(VTEX_REASON[outcome.vtex]),
    });
  } else if (outcome.bucketRefused) {
    toast.warning(t("filePicker.upload.savedToStudio"), {
      id: UPLOAD_TOAST,
      description: t("filePicker.upload.bucketRefused"),
    });
  } else {
    // Clears a compression progress toast.
    dismissUploadToast();
  }
}
