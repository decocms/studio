/**
 * Images uploaded from a VTEX project's CMS can go to the store's own VTEX
 * File Manager (`<account>.vtexassets.com/assets/vtex.file-manager-graphql/…`)
 * instead of Studio's storage. Off by default (`cms_vtex_image_upload`); every
 * miss falls back to the managed bucket, so an upload is never lost.
 *
 * TODO(vtex-upload): `uploadFile` refuses app keys today. file-manager-graphql
 * forwards only the caller's user token (`VtexIdclientAutCookie`) to the
 * File Manager's policy check, so an appKey/appToken pair, even one whose role
 * has `vtex.file-manager:file-manager-read-write`, answers "Fail to save file"
 * with an inner 401; an admin cookie works. Candidate fix, untested: a small
 * IO app declaring that policy and writing with its own app token, called here
 * with the connection's key. Turn the flag on for an org only once a key is
 * known to upload.
 */

import type { ConnectionEntity } from "@decocms/shared/sdk";
import { storePlatform } from "@/monitoring/order-ingest-install";

/** `MAX_FILE_SIZE_MB` in file-manager-graphql. */
export const VTEX_MAX_BYTES = 4 * 1024 * 1024;

/** file-manager-graphql's `isValidFileFormat`, images only. */
const VTEX_IMAGE_TYPES = new Set([
  "image/png",
  "image/jpeg",
  "image/gif",
  "image/webp",
  "image/svg+xml",
]);

/** What the editor is told about an image a VTEX project uploaded. */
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
 * stores; a guess could publish one brand's image on another's account).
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

/** Why an image cannot go to VTEX at all, before any request. */
export function vtexSkipReason(
  contentType: string,
  size: number,
): "unsupported_type" | "too_large" | null {
  if (!VTEX_IMAGE_TYPES.has(contentType.split(";")[0]!.trim().toLowerCase())) {
    return "unsupported_type";
  }
  return size > VTEX_MAX_BYTES ? "too_large" : null;
}

const UPLOAD_MUTATION =
  'mutation($file: Upload!) { uploadFile(file: $file) @context(provider: "vtex.file-manager-graphql@0.x") { fileUrl } }';

/** A refusal of the key (role without File Manager, or no user token) rather than an outage. */
const REFUSED = /\b40[13]\b|fail to save file|forbidden|unauthori[sz]ed/i;

/**
 * Stores one image in the account's File Manager. The GraphQL gateway answers
 * most errors with HTTP 200 and an `errors` array. Never throws; the failure
 * says whether the key was refused.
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
  | { url: string }
  | { failure: Extract<VtexUploadOutcome, "missing_permission" | "failed"> }
> {
  const form = new FormData();
  form.append(
    "operations",
    JSON.stringify({ query: UPLOAD_MUTATION, variables: { file: null } }),
  );
  form.append("map", JSON.stringify({ "0": ["variables.file"] }));
  form.append(
    "0",
    new Blob([file.bytes], { type: file.contentType }),
    file.filename,
  );
  try {
    const res = await fetchImpl(
      `https://${store.accountName}.myvtex.com/_v/private/graphql/v1?workspace=master`,
      {
        method: "POST",
        headers: {
          "X-VTEX-API-AppKey": store.appKey,
          "X-VTEX-API-AppToken": store.appToken,
        },
        body: form,
        signal: AbortSignal.timeout(20_000),
      },
    );
    if (res.status === 401 || res.status === 403) {
      return { failure: "missing_permission" };
    }
    const body = (await res.json().catch(() => null)) as {
      data?: { uploadFile?: { fileUrl?: unknown } };
      errors?: { message?: unknown }[];
    } | null;
    const url = body?.data?.uploadFile?.fileUrl;
    if (res.ok && typeof url === "string" && url.startsWith("https://")) {
      return { url };
    }
    const message = JSON.stringify(body?.errors ?? "");
    return { failure: REFUSED.test(message) ? "missing_permission" : "failed" };
  } catch {
    return { failure: "failed" };
  }
}
