/**
 * CMS images and MP4 videos of a VTEX project can go to the store's own File Manager instead
 * of Studio's storage. Studio calls `VTEX_FILE_MANAGER_UPLOAD` on the
 * project's VTEX connection (decocms/mcps `vtex`), which trades the
 * connection's App Key for a VtexId token and calls file-manager-graphql's
 * `uploadFile`; the key never leaves the connection. The App Key's role needs
 * the License Manager resource "Upload Image" (`UploadImage`).
 *
 * `uploadFile` takes no video, so the tool stores an MP4 as text/plain and
 * returns its own `/media/...mp4` route, which serves it as `video/mp4` with
 * Range support (iOS Safari plays nothing else). Other video formats stay in
 * Studio's storage. Off by default (`cms_vtex_media_upload`); every miss falls back to the managed
 * bucket, so an upload is never lost.
 */

import type { ConnectionEntity } from "@decocms/shared/sdk";
import { storePlatform } from "@/monitoring/order-ingest-install";

export const VTEX_UPLOAD_TOOL = "VTEX_FILE_MANAGER_UPLOAD";

/** file-manager-graphql cuts every upload at 4 * 1e6 bytes. */
export const VTEX_MAX_BYTES = 4_000_000;

/** What the tool stores: `uploadFile`'s image types, and MP4. */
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

const baseType = (contentType: string) =>
  contentType.split(";")[0]!.trim().toLowerCase();

/** Why a file cannot go to VTEX at all, before any call. */
export function vtexSkipReason(
  contentType: string,
  size: number,
): "unsupported_type" | "too_large" | null {
  if (!VTEX_MEDIA_TYPES.has(baseType(contentType))) return "unsupported_type";
  return size > VTEX_MAX_BYTES ? "too_large" : null;
}

/** The parts of an MCP `callTool` result this reads. */
export interface ToolResult {
  [key: string]: unknown;
  isError?: unknown;
  structuredContent?: unknown;
  content?: unknown;
}

export type CallUploadTool = (
  args: Record<string, unknown>,
) => Promise<ToolResult>;

const resultText = (result: ToolResult) =>
  Array.isArray(result.content)
    ? result.content
        .map((c) =>
          c && typeof c === "object" && "text" in c ? String(c.text) : "",
        )
        .join(" ")
    : "";

/** The tool's refusal, from its message (see the tool's `parseUploadResponse`). */
export function vtexUploadFailure(
  message: string,
): Exclude<VtexUploadOutcome, "uploaded"> {
  if (/refused this identity|fail to save file|\b40[13]\b/i.test(message)) {
    return "missing_permission";
  }
  if (/larger than/i.test(message)) return "too_large";
  if (/not accepted|does not match/i.test(message)) return "unsupported_type";
  return "failed";
}

/**
 * Stores one file in the account's File Manager through the connection's
 * tool and returns its public URL (vtexassets for an image, the tool's
 * `/media` route for an MP4). Never throws; a connection without the
 * tool, or one that times out, is a plain failure.
 */
export async function uploadToVtexFileManager(
  callTool: CallUploadTool,
  file: {
    bytes: Uint8Array;
    filename: string;
    contentType: string;
  },
): Promise<
  { url: string } | { failure: Exclude<VtexUploadOutcome, "uploaded"> }
> {
  try {
    const result = await callTool({
      filename: file.filename,
      contentBase64: Buffer.from(file.bytes).toString("base64"),
      mimeType: baseType(file.contentType),
    });
    if (result.isError)
      return { failure: vtexUploadFailure(resultText(result)) };
    const out = result.structuredContent as { fileUrl?: unknown } | undefined;
    const url = out?.fileUrl;
    return typeof url === "string" && url.startsWith("https://")
      ? { url }
      : { failure: "failed" };
  } catch (error) {
    return {
      failure: vtexUploadFailure(error instanceof Error ? error.message : ""),
    };
  }
}
