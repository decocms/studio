import { displayName } from "@/components/file-picker/asset-utils";

/** Shared filename helpers for ImageField/FileField previews (URL → display name/extension). */
export function basename(url: string, cleanName = false): string {
  // With the `cms_vtex_media_upload` flow, drop the upload's uuid prefix and VTEX's hash.
  const clean = (name: string) => (cleanName ? displayName(name) : name);
  try {
    const path = new URL(url).pathname;
    return clean(decodeURIComponent(path.split("/").pop() ?? url));
  } catch {
    return clean(url.split("/").pop() ?? url);
  }
}

export function extension(filename: string): string {
  const dot = filename.lastIndexOf(".");
  if (dot < 0 || dot === filename.length - 1) return "";
  return filename.slice(dot + 1).toLowerCase();
}
