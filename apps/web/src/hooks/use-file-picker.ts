/**
 * File picker hooks: list objects (via FILE_OBJECTS_LIST MCP tool) and
 * upload through the org-scoped proxy endpoint. Uploads do not use the
 * browser→S3 presigned PUT path because that would require CORS on every
 * customer bucket; instead the browser POSTs the raw File as the request
 * body (NOT multipart — multipart parsing on the server would buffer
 * the whole payload) and the server streams it through to S3 via
 * `@aws-sdk/lib-storage`.
 */

import { useProjectContext } from "@/sdk";
import {
  useInfiniteQuery,
  useMutation,
  useQueryClient,
} from "@tanstack/react-query";
import { useT } from "@/i18n/use-t.ts";
import { useStudioTools } from "@/lib/studio-tools";
import { optimizeUpload } from "@/components/file-picker/optimize-media";
import { KEYS } from "../lib/query-keys";
import { useVtexMediaUpload } from "./use-vtex-media-upload";
import {
  dismissUploadToast,
  toastUploadOutcome,
  toastVideoProgress,
  type VtexUploadOutcome,
} from "./upload-toasts";

export interface PickerObject {
  key: string;
  size: number;
  lastModified: string | null;
  publicUrl: string;
}

export interface ListObjectsResponse {
  items: PickerObject[];
  nextCursor: string | null;
}

/**
 * Infinite query over a configured bucket's objects. Page 1 returns the
 * server's "newest first" view (year-prefix probe + lastModified sort);
 * subsequent pages walk the broad prefix via the S3 continuation token.
 * Recent uploads always sit on page 1, so we can keep showing them at
 * the top no matter how deep the user pages.
 */
export function useFilePickerObjects(params: {
  configId: string | null;
  search?: string;
  imageOnly?: boolean;
  enabled?: boolean;
}) {
  const { org } = useProjectContext();
  const studio = useStudioTools();
  const search = params.search?.trim() || undefined;
  const imageOnly = params.imageOnly ?? false;

  return useInfiniteQuery({
    queryKey: KEYS.filePickerObjects(
      org.id,
      params.configId,
      search,
      imageOnly,
    ),
    enabled: params.enabled !== false && !!params.configId,
    staleTime: 30_000,
    initialPageParam: null as string | null,
    queryFn: async ({ pageParam }) => {
      // configId is non-null here: the query is gated by `enabled: !!configId`.
      return await studio.call("FILE_OBJECTS_LIST", {
        configId: params.configId as string,
        cursor: pageParam ?? undefined,
        search,
        // imageOnly only narrows the server-side search scan; it's a no-op on
        // the normal (non-search) listing, which the client filters instead.
        imageOnly: imageOnly || undefined,
      });
    },
    getNextPageParam: (lastPage) => lastPage.nextCursor ?? undefined,
  });
}

export interface UploadResult {
  key: string;
  publicUrl: string;
  contentType: string;
  size: number;
  vtex?: VtexUploadOutcome;
}

class UploadError extends Error {
  constructor(
    message: string,
    readonly status: number | null,
  ) {
    super(message);
  }
}

/** A refusal of the file itself, which another bucket would refuse too. */
const REFUSES_THE_FILE = new Set([400, 411, 413]);

/** The upload route's cap (`MAX_UPLOAD_BYTES` in the API). */
const MAX_UPLOAD_BYTES = 100 * 1024 * 1024;

interface UploadInput {
  configId: string;
  file: File;
  /** Overwrite this existing key instead of creating a new one. */
  replaceKey?: string;
  virtualMcpId?: string | null;
  fallbackConfigId?: string | null;
}

async function postUpload(
  orgSlug: string,
  input: UploadInput,
): Promise<UploadResult> {
  const contentType = input.file.type || "application/octet-stream";
  const params = new URLSearchParams(
    input.replaceKey
      ? { replace: input.replaceKey }
      : { filename: input.file.name },
  );
  if (input.virtualMcpId) params.set("project", input.virtualMcpId);

  let response: Response;
  try {
    response = await fetch(
      `/api/${encodeURIComponent(orgSlug)}/file-configs/${encodeURIComponent(input.configId)}/upload?${params}`,
      {
        method: "POST",
        headers: { "Content-Type": contentType },
        body: input.file,
      },
    );
  } catch (err) {
    throw new UploadError(
      `Upload failed: ${err instanceof Error ? err.message : String(err)}`,
      null,
    );
  }

  if (!response.ok) {
    const text = await response.text().catch(() => "");
    let message = `${response.status} ${response.statusText}`;
    try {
      const parsed = JSON.parse(text) as { message?: string };
      if (parsed.message) message = parsed.message;
    } catch {
      if (text) message = text.slice(0, 200);
    }
    throw new UploadError(`Upload failed: ${message}`, response.status);
  }

  return (await response.json()) as UploadResult;
}

/**
 * Upload a file to a configured bucket via the studio proxy endpoint. We
 * don't presign + PUT directly from the browser because that requires
 * per-bucket CORS configuration on every customer bucket (S3, GCS, R2),
 * which is too much friction for a CMS. The proxy streams through studio
 * once and avoids the cross-origin problem entirely.
 *
 * The file is sent as the raw POST body (NOT multipart) so the server
 * can stream it straight to S3 via `@aws-sdk/lib-storage` without ever
 * buffering the full payload — necessary for the 100 MB cap.
 *
 * `fallbackConfigId` is the site's managed bucket when the upload targets a
 * client's own one: if that bucket fails, the same file goes there instead, so
 * an upload is never lost to a misconfigured bucket. `virtualMcpId` lets the
 * server send an image or a video to the project's VTEX store first.
 *
 * A new file is optimized first (see `optimize-media.ts`). When it may reach
 * VTEX, its image format is one VTEX resizes; a replace keeps its bytes, since
 * the object it overwrites fixes the type.
 *
 * All of this needs the org's `cms_vtex_media_upload` flag. Without it the
 * file goes as picked to the chosen bucket only, as before the flag existed.
 */
export function useFilePickerUpload() {
  const { org } = useProjectContext();
  const t = useT();
  const mediaFlow = useVtexMediaUpload();

  async function upload(input: UploadInput): Promise<UploadResult> {
    if (!mediaFlow) {
      return postUpload(org.slug, {
        configId: input.configId,
        file: input.file,
        replaceKey: input.replaceKey,
      });
    }
    if (!input.replaceKey) {
      let shown = -1;
      const file = await optimizeUpload(
        input.file,
        input.virtualMcpId ? "vtex" : "bucket",
        (progress) => {
          const percent = Math.floor(progress * 100);
          if (percent !== shown) toastVideoProgress(t, (shown = percent));
        },
      );
      input = { ...input, file };
    }
    if (input.file.size > MAX_UPLOAD_BYTES) {
      throw new UploadError(
        t("filePicker.upload.tooLarge", { name: input.file.name }),
        413,
      );
    }
    let result: UploadResult;
    let bucketRefused = false;
    try {
      result = await postUpload(org.slug, input);
    } catch (err) {
      const fallback = input.fallbackConfigId;
      if (
        !fallback ||
        fallback === input.configId ||
        input.replaceKey ||
        (err instanceof UploadError &&
          err.status !== null &&
          REFUSES_THE_FILE.has(err.status))
      ) {
        throw err;
      }
      result = await postUpload(org.slug, { ...input, configId: fallback });
      bucketRefused = true;
      // The bucket's own error is for whoever configures it, not the toast.
      console.warn("Bucket upload failed; saved to Studio storage:", err);
    }
    toastUploadOutcome(t, { vtex: result.vtex, bucketRefused });
    return result;
  }

  return useMutation({
    mutationFn: async (input: UploadInput): Promise<UploadResult> => {
      try {
        return await upload(input);
      } catch (err) {
        dismissUploadToast();
        throw err;
      }
    },
  });
}

/**
 * Delete an object from a configured bucket via the FILE_OBJECT_DELETE tool,
 * then invalidate every listing variant (search / imageOnly) for that config
 * so the grid drops the removed file. Used by the Assets browser only — the
 * selection-oriented picker dialog stays read-only.
 */
export function useFilePickerDelete() {
  const { org } = useProjectContext();
  const studio = useStudioTools();
  const queryClient = useQueryClient();

  return useMutation({
    mutationFn: (input: { configId: string; key: string }) =>
      studio.call("FILE_OBJECT_DELETE", input),
    onSuccess: (_result, input) => {
      queryClient.invalidateQueries({
        queryKey: KEYS.filePickerObjectsByConfig(org.id, input.configId),
      });
    },
  });
}

/**
 * Delete a file Studio uploaded to the project's VTEX store. Only the picker's
 * explicit, confirmed action calls this: clearing or replacing a field never
 * does, because other pages may still show the same file.
 */
export function useVtexMediaDelete() {
  const { org } = useProjectContext();

  return useMutation({
    mutationFn: async (input: { virtualMcpId: string; url: string }) => {
      const params = new URLSearchParams({
        project: input.virtualMcpId,
        url: input.url,
      });
      const response = await fetch(
        `/api/${encodeURIComponent(org.slug)}/vtex-media/file?${params}`,
        { method: "DELETE" },
      );
      const body = (await response.json().catch(() => null)) as {
        result?: "deleted" | "not_found";
        message?: string;
      } | null;
      if (!response.ok) {
        throw new Error(body?.message ?? `${response.status}`);
      }
      return body?.result ?? "deleted";
    },
  });
}
