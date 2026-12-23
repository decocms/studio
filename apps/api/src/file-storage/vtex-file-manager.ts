/**
 * CMS images and MP4 videos of a VTEX project can go to the store's own File
 * Manager instead of Studio's storage. Studio sends the file's bytes to the
 * project's VTEX connection (decocms/mcps `vtex`, `POST /file-manager/upload`,
 * authenticated like a tools/call of `VTEX_FILE_MANAGER_UPLOAD`), which trades
 * the connection's App Key for a VtexId token and writes to `vtex.file-manager`.
 * The key never leaves the connection, no VTEX IO app is needed, and nothing
 * passes through Studio's bucket. The App Key's role needs the License Manager
 * resource "Upload Image" (`UploadImage`).
 *
 * The connection also registers each file in the admin's Multimedia gallery,
 * which the Assets screen lists (`VTEX_MEDIA_LIST`). vtexassets serves a
 * stored MP4 as application/octet-stream, so the storefront plays it through
 * its own route that answers `video/mp4` (iOS Safari plays nothing else). Off by
 * default, per project (`metadata.vtexMediaUpload`); every miss falls back to the configured
 * bucket (the client's own or Studio's managed one), so an upload is
 * never lost.
 */

import type { ConnectionEntity } from "@decocms/shared/sdk";
import type { StudioContext } from "@/core/studio-context";
import { storePlatform } from "@/monitoring/order-ingest-install";

/** The tool whose permission the raw upload needs. */
export const VTEX_UPLOAD_TOOL = "VTEX_FILE_MANAGER_UPLOAD";
/** The connection's raw upload route. */
export const VTEX_UPLOAD_PATH = "/file-manager/upload";
/** The connection's tool listing the admin's Multimedia gallery. */
export const VTEX_MEDIA_LIST_TOOL = "VTEX_MEDIA_LIST";

/** The connection's caps: images as the admin's own upload, MP4 up to file-manager's. */
const VTEX_MAX_IMAGE_BYTES = 4_000_000;
const VTEX_MAX_VIDEO_BYTES = 30_000_000;

/** What the connection stores: web images, and MP4. */
const VTEX_MEDIA_TYPES = new Set([
  "video/mp4",
  "image/png",
  "image/jpeg",
  "image/gif",
  "image/webp",
  "image/svg+xml",
]);

/** What the editor is told about a file a VTEX project uploaded. */
export type VtexUploadOutcome =
  | "uploaded"
  | "missing_permission"
  | "too_large"
  | "unsupported_type"
  | "failed";

type StoreConnection = Pick<
  ConnectionEntity,
  "app_id" | "app_name" | "configuration_state" | "connection_token" | "status"
>;

/**
 * The connection a project's media may go to: its one active VTEX
 * connection. None when it has no such connection or several (an org can hold
 * many stores; a guess could publish one brand's file on another's account).
 */
export function pickProjectVtexConnection<C extends StoreConnection>(
  connections: C[],
): C | null {
  const stores = connections.filter(
    (c) => c.status === "active" && storePlatform(c) === "vtex",
  );
  return stores.length === 1 ? stores[0]! : null;
}

/**
 * The project's one VTEX connection, when the project is this org's, has
 * VTEX media uploads on (`metadata.vtexMediaUpload`, its Site settings) and,
 * when `siteSlug` names a bucket's site, is that site's project.
 */
export async function projectVtexConnection(
  ctx: StudioContext,
  orgId: string,
  projectId: string,
  siteSlug: string | undefined,
) {
  const project = await ctx.storage.virtualMcps.findById(projectId, orgId);
  if (
    project?.organization_id !== orgId ||
    project.metadata?.vtexMediaUpload !== true ||
    (siteSlug && project.metadata?.siteSlug?.toLowerCase() !== siteSlug)
  ) {
    return null;
  }
  const connections = await Promise.all(
    project.connections.map((c) =>
      ctx.storage.connections.findById(c.connection_id, orgId),
    ),
  );
  return pickProjectVtexConnection(connections.filter((c) => c !== null));
}

const baseType = (contentType: string) =>
  contentType.split(";")[0]!.trim().toLowerCase();

/** The largest file of this type the connection takes. */
export function vtexMaxBytes(contentType: string): number {
  return baseType(contentType) === "video/mp4"
    ? VTEX_MAX_VIDEO_BYTES
    : VTEX_MAX_IMAGE_BYTES;
}

/** Why a file cannot go to VTEX at all, before any call. */
export function vtexSkipReason(
  contentType: string,
  size: number,
): "unsupported_type" | "too_large" | null {
  if (!VTEX_MEDIA_TYPES.has(baseType(contentType))) return "unsupported_type";
  return size > vtexMaxBytes(contentType) ? "too_large" : null;
}

/** Sends the bytes to the connection's upload route (see VTEX_UPLOAD_PATH). */
export type SendToVtex = (
  bytes: Uint8Array,
  filename: string,
) => Promise<Response>;

/** What the editor is told, from the connection's answer status. */
function failureOf(status: number): Exclude<VtexUploadOutcome, "uploaded"> {
  if (status === 401 || status === 403) return "missing_permission";
  if (status === 413) return "too_large";
  if (status === 415) return "unsupported_type";
  return "failed";
}

/**
 * Stores one file in the account's File Manager through the connection and
 * returns its vtexassets URL. Never throws; a connection without the route, one the
 * editor may not use, or one that times out, is a plain failure.
 */
export async function uploadToVtexFileManager(
  send: SendToVtex,
  file: { bytes: Uint8Array; filename: string },
): Promise<
  { url: string } | { failure: Exclude<VtexUploadOutcome, "uploaded"> }
> {
  try {
    const response = await send(file.bytes, file.filename);
    const body = (await response.json().catch(() => null)) as {
      fileUrl?: unknown;
    } | null;
    if (!response.ok) return { failure: failureOf(response.status) };
    const url = body?.fileUrl;
    return typeof url === "string" && url.startsWith("https://")
      ? { url }
      : { failure: "failed" };
  } catch {
    return { failure: "failed" };
  }
}
