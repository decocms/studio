import { afterEach, describe, expect, it, mock } from "bun:test";
import { DRAFT_TOKEN_HEADER } from "@decocms/shared/decofile";
import { QueryClient } from "@tanstack/react-query";
import { fetchDecofile, getDecofileDraft } from "./decofile-api";

const PARAMS = { orgSlug: "acme", virtualMcpId: "p1", branch: "draft" };

describe("fetchDecofile", () => {
  const realFetch = globalThis.fetch;
  afterEach(() => {
    globalThis.fetch = realFetch;
  });

  async function readWith(headers: Record<string, string>) {
    const fetched = mock(async () =>
      Response.json(
        {
          version: "v1",
          token: "in-the-body",
          apiHost: "studio.test",
          decofile: { home: {} },
        },
        { headers },
      ),
    );
    globalThis.fetch = fetched as unknown as typeof fetch;
    const queryClient = new QueryClient();
    expect(await fetchDecofile(queryClient, PARAMS, 500)).toEqual({ home: {} });
    expect(fetched).toHaveBeenCalledWith(
      "/api/acme/decofile/p1/draft",
      expect.objectContaining({ cache: "no-cache" }),
    );
    return getDecofileDraft(queryClient, PARAMS);
  }

  it("takes the grant from the header: a kept body holds an older one", async () => {
    expect(await readWith({ [DRAFT_TOKEN_HEADER]: "fresh" })).toEqual({
      version: "v1",
      token: "fresh",
      apiHost: "studio.test",
    });
  });

  it("takes the body's grant from a server that sends no header", async () => {
    expect((await readWith({}))?.token).toBe("in-the-body");
  });

  it("gives up on a server that never answers", async () => {
    globalThis.fetch = ((_url: string, init?: RequestInit) =>
      new Promise((_, reject) => {
        const signal = init?.signal;
        signal?.addEventListener("abort", () => reject(signal.reason));
      })) as unknown as typeof fetch;
    const read = fetchDecofile(new QueryClient(), PARAMS, 20);
    expect(await read.then(() => "", String)).toContain("Nothing arrived");
  });

  it("downloads a document again when the kept one was cut short", async () => {
    const asked: (RequestCache | undefined)[] = [];
    globalThis.fetch = (async (_url: string, init?: RequestInit) => {
      asked.push(init?.cache);
      return init?.cache === "reload"
        ? Response.json({
            version: "v1",
            token: "t",
            apiHost: "studio.test",
            decofile: { home: {} },
          })
        : new Response('{"version":"v1","decofile":{"home":');
    }) as unknown as typeof fetch;
    const read = fetchDecofile(new QueryClient(), PARAMS, 500);
    expect(await read).toEqual({ home: {} });
    expect(asked).toEqual(["no-cache", "reload"]);
  });
});
