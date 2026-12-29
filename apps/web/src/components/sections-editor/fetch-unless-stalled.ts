import type { QueryClient, QueryKey } from "@tanstack/react-query";

/** Most reads answer in two seconds: this long without a byte is a hung connection. */
const FIRST_READ_MS = 15_000;
/** Longer than the slowest read that still succeeded, so a slow server gets its turn. */
export const LONG_WAIT_MS = 30_000;

/** How long this try of a query may go without receiving anything. */
export function stallLimitMs(
  queryClient: QueryClient,
  queryKey: QueryKey,
): number {
  const failed = queryClient.getQueryState(queryKey)?.fetchFailureCount ?? 0;
  return failed === 0 ? FIRST_READ_MS : LONG_WAIT_MS;
}

/**
 * `fetch` that fails when nothing arrives for `limitMs`: no answer, or one
 * that stops halfway. A connection can hang without ever failing, and whoever
 * waits on it would wait forever instead of trying again. A slow download that
 * keeps moving is never cut.
 */
export async function fetchUnlessStalled(
  url: string,
  init: RequestInit,
  limitMs: number,
): Promise<Response> {
  const stalled = new AbortController();
  const giveUp = () =>
    stalled.abort(new Error(`Nothing arrived for ${limitMs / 1000} seconds`));
  let timer = setTimeout(giveUp, limitMs);
  const moving = () => {
    clearTimeout(timer);
    timer = setTimeout(giveUp, limitMs);
  };
  const done = () => clearTimeout(timer);

  let res: Response;
  try {
    res = await fetch(url, { ...init, signal: stalled.signal });
  } catch (err) {
    done();
    throw err;
  }
  // Browsers give a 304 a body too, and refuse to build a Response with it.
  if (!res.body || res.status === 304) {
    done();
    return res;
  }
  moving();
  const body = res.body.pipeThrough(
    new TransformStream<Uint8Array, Uint8Array>({
      transform(chunk, controller) {
        moving();
        controller.enqueue(chunk);
      },
      flush: done,
    }),
  );
  return new Response(body, {
    status: res.status,
    statusText: res.statusText,
    headers: res.headers,
  });
}
