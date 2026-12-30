import { hasKeyAccess } from "@/api/utils/storage-key-access";
import { ForbiddenError } from "@/core/access-control";
import type { StudioContext } from "@/core/studio-context";
import { imageStorageKey } from "@/harnesses/lib/decopilot/built-in-tools/portable-media-tools";

/**
 * Refuses an image whose stored file the caller may not open, as the file
 * routes do. The answer comes from the address alone, never from the storage.
 */
export function requireImageAccess(
  ctx: StudioContext,
  images: ReadonlyArray<{ uri: string }> = [],
): void {
  for (const [index, { uri }] of images.entries()) {
    const key = imageStorageKey(uri);
    if (key !== null && !hasKeyAccess(ctx, key, "read")) {
      throw new ForbiddenError(
        `Image ${index + 1} is in another member's folder, which only that member can open. Use one from this chat or from the organization's files.`,
      );
    }
  }
}
