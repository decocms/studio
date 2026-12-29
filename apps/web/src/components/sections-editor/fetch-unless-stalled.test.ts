import { afterEach, describe, expect, it } from "bun:test";
import { QueryClient } from "@tanstack/react-query";
import { fetchUnlessStalled, stallLimitMs } from "./fetch-unless-stalled";

const realFetch = globalThis.fetch;
afterEach(() => {
  globalThis.fetch = realFetch;
});

/** What a promise failed with. (`.rejects` hangs on one that never settles.) */
const failure = (read: Promise<unknown>) => read.then(() => "", String);

/** Sends `chunks`, `gapMs` apart, then ends; `hangs` leaves the answer open instead. */
function serve(chunks: string[], opts: { gapMs?: number; hangs?: boolean }) {
  globalThis.fetch = (async (_url: string, init?: RequestInit) => {
    const signal = init?.signal;
    const body = new ReadableStream<Uint8Array>({
      async start(controller) {
        signal?.addEventListener("abort", () =>
          controller.error(signal.reason),
        );
        for (const chunk of chunks) {
          await Bun.sleep(opts.gapMs ?? 0);
          controller.enqueue(new TextEncoder().encode(chunk));
        }
        if (!opts.hangs) controller.close();
      },
    });
    return new Response(body, { status: 201, headers: { etag: '"v1"' } });
  }) as unknown as typeof fetch;
}

describe("fetchUnlessStalled", () => {
  it("fails when no answer comes", async () => {
    globalThis.fetch = ((_url: string, init?: RequestInit) =>
      new Promise((_, reject) => {
        const signal = init?.signal;
        signal?.addEventListener("abort", () => reject(signal.reason));
      })) as unknown as typeof fetch;
    expect(await failure(fetchUnlessStalled("/draft", {}, 20))).toContain(
      "Nothing arrived",
    );
  });

  it("fails when the answer stops halfway", async () => {
    serve(['{"a":'], { hangs: true });
    const res = await fetchUnlessStalled("/draft", {}, 20);
    expect(await failure(res.json())).toContain("Nothing arrived");
  });

  it("never cuts a download that keeps moving, however long it takes", async () => {
    serve(["[1", ",2", ",3", ",4", ",5", ",6", "]"], { gapMs: 100 });
    const res = await fetchUnlessStalled("/draft", {}, 500);
    expect(await res.json()).toEqual([1, 2, 3, 4, 5, 6]);
  });

  it("hands over a 304 as it came: browsers give it a body", async () => {
    const unchanged = new Response(new ReadableStream(), { status: 304 });
    globalThis.fetch = (async () => unchanged) as unknown as typeof fetch;
    expect(await fetchUnlessStalled("/draft", {}, 20)).toBe(unchanged);
  });

  it("hands over the answer's status and headers", async () => {
    serve(["{}"], {});
    const res = await fetchUnlessStalled("/draft", {}, 500);
    expect([res.status, res.headers.get("etag")]).toEqual([201, '"v1"']);
  });
});

describe("stallLimitMs", () => {
  it("gives a slow server longer once the first try gave up", async () => {
    const queryClient = new QueryClient();
    const queryKey = ["draft"];
    const limits: number[] = [];
    await queryClient.fetchQuery({
      queryKey,
      queryFn: async () => {
        limits.push(stallLimitMs(queryClient, queryKey));
        if (limits.length < 3) throw new Error("stalled");
        return null;
      },
      retry: 3,
      retryDelay: 0,
    });
    expect(limits).toEqual([15_000, 30_000, 30_000]);
  });
});
