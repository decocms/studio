import { afterEach, describe, expect, it } from "bun:test";
import { readCommittedMetaViaGit } from "./read-committed-file";

const PARAMS = { orgSlug: "acme", virtualMcpId: "p1", branch: "draft" };

describe("readCommittedMetaViaGit", () => {
  const realFetch = globalThis.fetch;
  afterEach(() => {
    globalThis.fetch = realFetch;
  });

  it("throws when the download breaks off, so the query reads it again", async () => {
    globalThis.fetch = (async () =>
      new Response(
        new ReadableStream({
          start(controller) {
            controller.enqueue(new TextEncoder().encode('{"manifest":'));
            controller.error(new TypeError("network error"));
          },
        }),
      )) as unknown as typeof fetch;
    const read = readCommittedMetaViaGit(PARAMS, 500);
    expect(await read.then(() => "", String)).toContain("network error");
  });

  it("throws when the server never answers", async () => {
    globalThis.fetch = ((_url: string, init?: RequestInit) =>
      new Promise((_, reject) => {
        const signal = init?.signal;
        signal?.addEventListener("abort", () => reject(signal.reason));
      })) as unknown as typeof fetch;
    const read = readCommittedMetaViaGit(PARAMS, 20);
    expect(await read.then(() => "", String)).toContain("Nothing arrived");
  });

  it("gives up on a file that isn't JSON", async () => {
    globalThis.fetch = (async () =>
      new Response("<<<<<<< HEAD")) as unknown as typeof fetch;
    expect(await readCommittedMetaViaGit(PARAMS, 500)).toEqual({
      kind: "unavailable",
    });
  });
});
