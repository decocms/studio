import { toast } from "sonner";
import { useOrgFsDownloadUrl } from "@/hooks/use-org-fs";
import { useT } from "@/i18n/use-t.ts";
import {
  EDITOR_UPLOAD_VOLUME,
  maxEditorUploadMb,
} from "@decocms/shared/editor-uploads";
import { useStoreFile } from "./store-file";

/**
 * Uploads editor files to the org filesystem and hands back a same-origin
 * `/api/:org/fs/...` URL. That route is session-authenticated on the same
 * origin, so it renders straight into an `<img>` (or downloads from an `<a>`)
 * for org members while staying private to the org — unlike a public bucket URL.
 */
export function useEditorFileUpload() {
  const t = useT();
  const storeFile = useStoreFile();
  const fileUrl = useOrgFsDownloadUrl(EDITOR_UPLOAD_VOLUME);

  const uploadFile = async (file: File): Promise<string | null> => {
    const maxMb = maxEditorUploadMb(file.type);
    if (file.size > maxMb * 1024 * 1024) {
      toast.error(
        t("markdownEditor.fileTooLarge", {
          name: file.name,
          max: String(maxMb),
        }),
      );
      return null;
    }
    try {
      return fileUrl(await storeFile(file));
    } catch {
      toast.error(t("markdownEditor.uploadFailed", { name: file.name }));
      return null;
    }
  };

  return { uploadFile };
}
