/**
 * The address that Studio signs for a stored image
 * (apps/api/src/board-app/files.ts): `/api/:org/fs/:volume/image/:token`. The
 * first half of the token is the file, as base64url JSON, so an address says by
 * itself what it shows, whichever page it was copied from.
 */
import { fsUrl } from "@/hooks/use-org-fs";

const SIGNED_ADDRESS =
  /(https?:\/\/[^/\s]+)\/api\/([^/\s]+)\/fs\/([^/\s]+)\/image\/([\w-]+)\.[\w-]+/;

/** The file at a signed address, or null for any other address. */
export function signedFileOf(
  address: string,
  studioOrigin: string,
): { org: string; volume: string; path: string } | null {
  const [, origin, org = "", volume = "", payload = ""] =
    SIGNED_ADDRESS.exec(address) ?? [];
  if (origin !== studioOrigin) return null;
  try {
    const json = Uint8Array.from(
      atob(payload.replaceAll("-", "+").replaceAll("_", "/")),
      (char) => char.charCodeAt(0),
    );
    const { path } = JSON.parse(new TextDecoder().decode(json));
    if (typeof path !== "string") return null;
    return {
      org: decodeURIComponent(org),
      volume: decodeURIComponent(volume),
      path,
    };
  } catch {
    // Not what Studio signs.
    return null;
  }
}

/**
 * What a card is saved with. An image copied from one card and pasted in
 * another brings its signed address, which expires.
 */
export const withoutSignedImages = (
  json: string,
  studioOrigin: string,
  org: string,
): string =>
  json.replace(new RegExp(SIGNED_ADDRESS, "g"), (address) => {
    const file = signedFileOf(address, studioOrigin);
    return file?.org === org
      ? fsUrl(org, file.volume, "read", { path: file.path })
      : address;
  });
