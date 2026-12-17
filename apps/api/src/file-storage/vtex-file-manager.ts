/**
 * CMS media of a VTEX project can go to the store's own File Manager instead
 * of Studio's storage, through the `deco-media` IO app installed on that
 * account. Studio calls the app with the project's VTEX connection key; the
 * app checks the key against the account and writes with its own token
 * (file-manager-graphql's `uploadFile` takes only a user token, so a key
 * cannot write there). Off by default (`cms_vtex_media_upload`); every miss
 * falls back to the managed bucket, so an upload is never lost.
 *
 * All calls go to `<account>.myvtex.com`: it answers for every account
 * without knowing the store's own domain, and its edge (CloudFront plus the
 * IO router cache) keeps the video route's year-long immutable answers.
 */

import type { ConnectionEntity } from "@decocms/shared/sdk";
import { storePlatform } from "@/monitoring/order-ingest-install";

/** deco-media's image cap (`MAX_BYTES`). */
export const VTEX_MAX_IMAGE_BYTES = 4 * 1024 * 1024;
/** The File Manager refuses bodies over this (deco-media's `MAX_VIDEO_BYTES`). */
export const VTEX_MAX_VIDEO_BYTES = 30_000_000;

/** The types deco-media sniffs and stores. */
const VTEX_IMAGE_TYPES = new Set([
  "image/png",
  "image/jpeg",
  "image/gif",
  "image/webp",
  "image/svg+xml",
]);
const VTEX_VIDEO_TYPES = new Set(["video/mp4", "video/webm"]);

/** What the editor is told about a file a VTEX project uploaded. */
export type VtexUploadOutcome =
  | "uploaded"
  | "missing_permission"
  | "too_large"
  | "unsupported_type"
  | "failed";

export interface VtexStore {
  accountName: string;
  appKey: string;
  appToken: string;
}

/** A VTEX account name is a host label; anything else would aim the request at another host. */
const ACCOUNT_NAME = /^[a-z0-9][a-z0-9-]{0,62}$/i;

type StoreConnection = Pick<
  ConnectionEntity,
  "app_id" | "app_name" | "configuration_state" | "connection_token" | "status"
>;

/**
 * The store a project's uploads may go to: its one active VTEX connection with
 * a key. None when it has no such connection or several (an org can hold many
 * stores; a guess could publish one brand's file on another's account).
 * Connections that only embed a key in another app's configuration are not
 * VTEX connections and never count.
 */
export function pickProjectVtexStore(
  connections: StoreConnection[],
): VtexStore | null {
  const stores = connections.filter(
    (c) => c.status === "active" && storePlatform(c) === "vtex",
  );
  if (stores.length !== 1) return null;
  const state = stores[0]!.configuration_state ?? {};
  const store = {
    accountName: String(state.accountName).trim(),
    appKey: String(state.appKey),
    appToken: String(state.appToken),
  };
  return ACCOUNT_NAME.test(store.accountName) ? store : null;
}

const baseType = (contentType: string) =>
  contentType.split(";")[0]!.trim().toLowerCase();

const isVideo = (contentType: string) =>
  VTEX_VIDEO_TYPES.has(baseType(contentType));

/** The most deco-media stores of this type. */
export function vtexMaxBytes(contentType: string): number {
  return isVideo(contentType) ? VTEX_MAX_VIDEO_BYTES : VTEX_MAX_IMAGE_BYTES;
}

/** Why a file cannot go to VTEX at all, before any request. */
export function vtexSkipReason(
  contentType: string,
  size: number,
): "unsupported_type" | "too_large" | null {
  const type = baseType(contentType);
  if (!VTEX_IMAGE_TYPES.has(type) && !VTEX_VIDEO_TYPES.has(type)) {
    return "unsupported_type";
  }
  return size > vtexMaxBytes(type) ? "too_large" : null;
}

const appUrl = (store: VtexStore, path: string) =>
  `https://${store.accountName}.myvtex.com/_v/deco-media/${path}`;

const keyHeaders = (store: VtexStore) => ({
  "X-VTEX-API-AppKey": store.appKey,
  "X-VTEX-API-AppToken": store.appToken,
});

/** deco-media's refusals; anything else (404: app not installed, 502: File Manager) is a failure. */
export function vtexUploadFailure(
  status: number,
): Exclude<VtexUploadOutcome, "uploaded"> {
  if (status === 401 || status === 403) return "missing_permission";
  if (status === 413) return "too_large";
  if (status === 415) return "unsupported_type";
  return "failed";
}

/** A stored File Manager file name: deco-media's slug, vtexassets' `___<md5>`, an extension. */
const STORED_NAME = /^[a-z0-9]+(?:-[a-z0-9]+)*___[0-9a-f]{32}\.[a-z0-9]{3,4}$/;

/**
 * Stores one file in the account's File Manager through deco-media. An image
 * gets its vtexassets URL. A video gets deco-media's video route instead:
 * vtexassets serves video as application/octet-stream, which iOS Safari will
 * not play. Never throws; never logs or returns the key.
 */
export async function uploadToVtexFileManager(
  store: VtexStore,
  file: {
    bytes: Uint8Array<ArrayBuffer>;
    filename: string;
    contentType: string;
  },
  fetchImpl: typeof fetch = fetch,
): Promise<
  { url: string } | { failure: Exclude<VtexUploadOutcome, "uploaded"> }
> {
  const form = new FormData();
  form.append(
    "file",
    new Blob([file.bytes], { type: file.contentType }),
    file.filename,
  );
  form.append("name", file.filename);
  try {
    const res = await fetchImpl(appUrl(store, "upload"), {
      method: "POST",
      // Never forward the store key to wherever a redirect points.
      redirect: "error",
      headers: keyHeaders(store),
      body: form,
      // deco-media allows the File Manager 55 s; the IO router gives up at 60.
      signal: AbortSignal.timeout(60_000),
    });
    if (!res.ok) {
      await res.body?.cancel();
      return { failure: vtexUploadFailure(res.status) };
    }
    const body = (await res.json().catch(() => null)) as {
      url?: unknown;
      fileUrl?: unknown;
    } | null;
    if (isVideo(file.contentType)) {
      const name = String(body?.fileUrl ?? body?.url ?? "")
        .split("/")
        .pop()!;
      return STORED_NAME.test(name)
        ? { url: appUrl(store, `video/${name}`) }
        : { failure: "failed" };
    }
    const url = body?.url;
    return typeof url === "string" && url.startsWith("https://")
      ? { url }
      : { failure: "failed" };
  } catch {
    return { failure: "failed" };
  }
}

const IMAGE_URL =
  /^\/assets\/[a-z0-9-]+\.deco-media\/(?:images|videos)\/([^/]+)$/;
const VIDEO_ROUTE = /^\/_v\/deco-media\/video\/([^/]+)$/;

/**
 * The File Manager name of a file deco-media stored on this store, read from
 * the URL an upload returned. Null for any other URL: another account, another
 * app's folder, or a file the store's team uploaded themselves.
 */
export function decoMediaFileName(
  store: VtexStore,
  url: string,
): string | null {
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    return null;
  }
  if (parsed.protocol !== "https:") return null;
  const account = store.accountName.toLowerCase();
  const match =
    parsed.hostname === `${account}.vtexassets.com`
      ? IMAGE_URL.exec(parsed.pathname)
      : parsed.hostname === `${account}.myvtex.com`
        ? VIDEO_ROUTE.exec(parsed.pathname)
        : null;
  const name = match?.[1];
  return name && STORED_NAME.test(name) ? name : null;
}

export type VtexDeleteOutcome =
  | "deleted"
  | "not_found"
  | "missing_permission"
  | "failed";

/** Deletes a file deco-media stored (see {@link decoMediaFileName}). Never throws. */
export async function deleteFromVtexFileManager(
  store: VtexStore,
  name: string,
  fetchImpl: typeof fetch = fetch,
): Promise<VtexDeleteOutcome> {
  try {
    const res = await fetchImpl(
      appUrl(store, `file/${encodeURIComponent(name)}`),
      {
        method: "DELETE",
        redirect: "error",
        headers: keyHeaders(store),
        signal: AbortSignal.timeout(20_000),
      },
    );
    await res.body?.cancel();
    if (res.ok) return "deleted";
    if (res.status === 404) return "not_found";
    return res.status === 401 || res.status === 403
      ? "missing_permission"
      : "failed";
  } catch {
    return "failed";
  }
}
