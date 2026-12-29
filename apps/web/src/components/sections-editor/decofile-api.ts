/**
 * Client for the sandbox-less Fast Preview decofile API
 * (`/api/:org/decofile/:virtualMcpId/:branch`). The branch head on GitHub is
 * the draft: reads return the merged decofile at head, writes land as
 * coalesced commits, publish merges into the default branch.
 *
 * Every authenticated read/write response carries `{version, token}` — the
 * head commit sha and a signed grant the production site uses to pull the
 * draft. That pair is stashed under KEYS.decofileDraft and drives the
 * `?__draft=` preview pointer (see buildFastPreviewDraftUrl), replacing the
 * sandbox SSE `decofile` event.
 */

import { DRAFT_TOKEN_HEADER } from "@decocms/shared/decofile";
import { useQuery } from "@tanstack/react-query";
import type { QueryClient } from "@tanstack/react-query";
import { KEYS } from "@/lib/query-keys";
import { throwContentResponseError } from "./content-response-error";
import { fetchUnlessStalled } from "./fetch-unless-stalled";
import type {
  DecofilePatchBody,
  DecofileScopeParams,
} from "./content-write-keys";

export {
  type DecofilePatchBody,
  type DecofileScopeParams,
  decofileWriteMutationKey,
  decofileWriteScope,
} from "./content-write-keys";

export interface DecofileDraft {
  /** Branch head commit sha. */
  version: string;
  /** Signed draft grant for the unauthenticated production-site pull. */
  token: string;
  /**
   * Authority (host[:port]) the preview server should pull the draft from —
   * the API tells us where IT is reachable, because `window.location.host` is
   * not guaranteed to be an origin a deployed site can reach.
   */
  apiHost: string;
}

/** The branch's copy of `blocks` changed after the edit was made; nothing was written. */
export class BlockConflictError extends Error {
  constructor(
    readonly blocks: string[],
    message: string,
    /** JSON pointers of the values the edit and the stored block both changed, when known. */
    readonly fields: string[] = [],
    /**
     * The refusal carried the stored copy, which is in the cache already:
     * a retry can build on it at once, with no pause for a re-read.
     */
    readonly carriedStored = false,
  ) {
    super(message);
    this.name = "BlockConflictError";
  }
}

function decofileCacheKey(params: DecofileScopeParams): string {
  return `${params.orgSlug}/${params.virtualMcpId}/${params.branch}`;
}

function decofileApiUrl(params: DecofileScopeParams): string {
  return `/api/${params.orgSlug}/decofile/${encodeURIComponent(params.virtualMcpId)}/${encodeURIComponent(params.branch)}`;
}

/** Shared check-and-throw for a non-ok sandbox/decofile write response. */
export async function throwResponseError(
  res: Response,
  verb: string,
): Promise<never> {
  return throwContentResponseError(res, verb);
}

export function setDecofileDraft(
  queryClient: QueryClient,
  params: DecofileScopeParams,
  draft: DecofileDraft,
): void {
  queryClient.setQueryData(KEYS.decofileDraft(decofileCacheKey(params)), draft);
}

/** The draft pointer the last read or write stashed, if any. */
export function getDecofileDraft(
  queryClient: QueryClient,
  params: DecofileScopeParams,
): DecofileDraft | null {
  return (
    queryClient.getQueryData<DecofileDraft>(
      KEYS.decofileDraft(decofileCacheKey(params)),
    ) ?? null
  );
}

/**
 * Whether the branch head moved past `version`: the same read as
 * {@link fetchDecofile}, conditional on the head commit (`If-None-Match`), so
 * an unchanged branch answers 304 with no body. The grant that answer carries
 * is left alone (a new grant is a new preview pointer, which reloads the
 * frame). v7 (Fast Preview) only. Failures answer false: the caller asks again
 * on its next tick.
 */
export async function decofileHeadMoved(
  params: DecofileScopeParams,
  version: string,
): Promise<boolean> {
  const res = await fetch(decofileApiUrl(params), {
    cache: "no-store",
    headers: { "if-none-match": `"${version}"` },
  }).catch(() => null);
  return res?.status === 200;
}

/**
 * Subscribe to the current draft pointer. Populated imperatively by decofile
 * reads/writes — the disabled query is only a cache subscription.
 */
export function useDecofileDraft(
  params: DecofileScopeParams | null,
): DecofileDraft | null {
  const { data } = useQuery<DecofileDraft>({
    queryKey: KEYS.decofileDraft(params ? decofileCacheKey(params) : ""),
    enabled: false,
    queryFn: async () => {
      throw new Error(
        "decofileDraft is populated by reads/writes, not fetched",
      );
    },
    staleTime: Number.POSITIVE_INFINITY,
    gcTime: Number.POSITIVE_INFINITY,
  });
  return data ?? null;
}

/**
 * GET the merged decofile; stashes the draft pointer as a side effect. The
 * browser keeps the document and asks whether it changed, so opening a draft
 * again downloads nothing when it didn't. Fails when nothing arrives for
 * `stallMs`, so the caller's query tries again.
 */
export async function fetchDecofile(
  queryClient: QueryClient,
  params: DecofileScopeParams,
  stallMs: number,
): Promise<Record<string, unknown>> {
  const read = async (cache: RequestCache) => {
    const res = await fetchUnlessStalled(
      decofileApiUrl(params),
      { cache },
      stallMs,
    );
    if (!res.ok) return throwContentResponseError(res, "Read decofile");
    // Not `res.json()`: Safari's fails with a DOMException, not a SyntaxError.
    const body = JSON.parse(await res.text()) as {
      version: string;
      token?: string;
      apiHost?: string;
      decofile: Record<string, unknown>;
    };
    return { res, body };
  };
  const { res, body } = await read("no-cache").catch((err) => {
    // A document cut short on its way can be kept too, and the server would
    // confirm it as unchanged on every read.
    if (err instanceof SyntaxError) return read("reload");
    throw err;
  });
  const token = res.headers.get(DRAFT_TOKEN_HEADER) ?? body.token;
  if (token) {
    setDecofileDraft(queryClient, params, {
      version: body.version,
      token,
      apiHost: body.apiHost ?? window.location.host,
    });
  }
  return body.decofile;
}

/** PATCH blocks; resolves with the draft pointer of the carrying commit. */
export async function patchDecofile(
  params: DecofileScopeParams,
  patch: DecofilePatchBody,
): Promise<DecofileDraft> {
  const res = await fetch(decofileApiUrl(params), {
    method: "PATCH",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(patch),
  });
  if (res.status === 409) {
    const body = (await res.json().catch(() => ({}))) as {
      code?: string;
      blocks?: string[];
      error?: string;
    };
    if (body.code === "block-conflict") {
      throw new BlockConflictError(
        body.blocks ?? [],
        body.error ?? "Block changed",
      );
    }
    throw new Error(body.error ?? `Save failed (${res.status})`);
  }
  if (!res.ok) return throwResponseError(res, "Save");
  const body = (await res.json()) as Partial<DecofileDraft> &
    Pick<DecofileDraft, "version" | "token">;
  return { ...body, apiHost: body.apiHost ?? window.location.host };
}
