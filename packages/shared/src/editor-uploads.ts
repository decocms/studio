/**
 * Where the task editors (description and comments) store an attached file in
 * the org filesystem. The web editors write here; the API serves these paths
 * inert and points task runs at them, so both sides read the names from here.
 */

/** Same volume the Library writes user uploads to. */
export const EDITOR_UPLOAD_VOLUME = "uploads";
/** Kept out of the Library root so pasted screenshots don't clutter it. */
export const EDITOR_IMAGE_DIR = "editor-images";
/** Attachments shown as a download chip instead of a preview (pdf, docx, …). */
export const EDITOR_FILE_DIR = "editor-files";

/**
 * The image types an editor previews, and the API serves for one. Raster only,
 * so no script of the file's own runs on our origin; any other file, an SVG
 * included, is a download chip.
 */
export const EDITOR_IMAGE_TYPES: readonly string[] = [
  "image/png",
  "image/jpeg",
  "image/gif",
  "image/webp",
  "image/avif",
];

/** Images are inlined as a preview, so an oversized one is also a huge render. */
const MAX_IMAGE_MB = 10;
/** Attachments are only ever downloaded: a deck or a spec can be bigger. */
const MAX_FILE_MB = 25;

const EXT_BY_MIME: Record<string, string> = {
  "image/png": ".png",
  "image/jpeg": ".jpg",
  "image/gif": ".gif",
  "image/webp": ".webp",
  "image/avif": ".avif",
  "image/svg+xml": ".svg",
};

export function maxEditorUploadMb(contentType: string): number {
  return EDITOR_IMAGE_TYPES.includes(contentType) ? MAX_IMAGE_MB : MAX_FILE_MB;
}

/**
 * Where a new attachment goes. Pasted screenshots are all named "image.png",
 * so a path derived from the file's name would overwrite another task's file
 * in place. The read route types a file by its extension, so an image needs
 * one: `EXT_BY_MIME` covers every type an editor previews.
 */
export function newEditorUpload(file: { name: string; type: string }): {
  dir: string;
  name: string;
} {
  const extension =
    file.name.match(/\.[a-z0-9]{1,8}$/i)?.[0] ?? EXT_BY_MIME[file.type] ?? "";
  return {
    dir: EDITOR_IMAGE_TYPES.includes(file.type)
      ? EDITOR_IMAGE_DIR
      : EDITOR_FILE_DIR,
    name: `${crypto.randomUUID()}${extension}`,
  };
}

const READ_ADDRESS = /^\/api\/([^/]+)\/fs\/([^/]+)\/read$/;

/**
 * The file that a read address of the org filesystem names
 * (`/api/:org/fs/:volume/read?path=…`), or null for any other address.
 */
export function storedFileOf(
  address: string,
  studioOrigin: string,
): { org: string; volume: string; path: string } | null {
  try {
    const { origin, pathname, searchParams } = new URL(address, studioOrigin);
    const [, org = "", volume = ""] = READ_ADDRESS.exec(pathname) ?? [];
    const path = searchParams.get("path");
    if (origin !== studioOrigin || !org || !path) return null;
    return {
      org: decodeURIComponent(org),
      volume: decodeURIComponent(volume),
      path,
    };
  } catch {
    // Not an address, or badly encoded.
    return null;
  }
}
