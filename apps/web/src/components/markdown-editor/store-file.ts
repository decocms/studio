import { useOrgFsMutations } from "@/hooks/use-org-fs";
import {
  EDITOR_UPLOAD_VOLUME,
  newEditorUpload,
} from "@decocms/shared/editor-uploads";

/**
 * Stores an attached file, and answers its path in the editor's volume. The
 * board's MCP app has its own version: its page has no session to store with.
 */
export function useStoreFile() {
  const { upload } = useOrgFsMutations(EDITOR_UPLOAD_VOLUME);
  return async (file: File): Promise<string> => {
    const { dir, name } = newEditorUpload(file);
    await upload.mutateAsync({
      dir,
      files: [new File([file], name, { type: file.type })],
    });
    return `${dir}/${name}`;
  };
}
