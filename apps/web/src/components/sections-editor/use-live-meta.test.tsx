import { setupComponentTest } from "../../../test/setup";
setupComponentTest();

import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { renderHook, waitFor } from "@testing-library/react";
import { afterAll, beforeEach, describe, expect, mock, test } from "bun:test";
import type { ReactNode } from "react";
import * as realBackend from "@/cms/use-content-backend";
import * as realLocal from "@/hooks/use-local-preview-url";
import * as realRuntime from "@/hooks/use-session-runtime";
import type { LiveMeta } from "./resolve-schema";
import * as realDecofile from "./use-decofile";
import * as realPackage from "./use-package-path";

let pullRequestDraft: { state: string } | null;

const modules = {
  "@/cms/use-content-backend": { ...realBackend },
  "@/hooks/use-local-preview-url": { ...realLocal },
  "@/hooks/use-session-runtime": { ...realRuntime },
  "./use-decofile": { ...realDecofile },
  "./use-package-path": { ...realPackage },
};
const realFetch = globalThis.fetch;
afterAll(() => {
  localStorage.clear();
  globalThis.fetch = realFetch;
  for (const [path, real] of Object.entries(modules)) {
    mock.module(path, () => real);
  }
});

mock.module("@/cms/use-content-backend", () => ({
  ...modules["@/cms/use-content-backend"],
  useContentBackend: () => ({ kind: "legacy" }),
}));
mock.module("@/hooks/use-local-preview-url", () => ({
  ...modules["@/hooks/use-local-preview-url"],
  useLocalPreviewUrl: () => ({ url: null }),
}));
mock.module("@/hooks/use-session-runtime", () => ({
  ...modules["@/hooks/use-session-runtime"],
  useSessionRuntime: () => ({
    runtime: "cms",
    previewServerUrl: "https://site.example.test",
    pullRequestDraft,
  }),
}));
mock.module("./use-decofile", () => ({
  ...modules["./use-decofile"],
  useDecofileCacheKey: () => "acme/p1/draft",
}));
mock.module("./use-package-path", () => ({
  ...modules["./use-package-path"],
  usePackagePath: () => null,
}));

const { useLiveMeta } = await import("./use-live-meta");

const schema = (name: string): LiveMeta => ({
  manifest: { blocks: {} },
  schema: { definitions: { [name]: {} } },
});
const COMMITTED = schema("Committed");
const DEPLOYED = schema("Deployed");

let asked: string[];
/** The branch's answer, held until the test gives it. */
let branch: PromiseWithResolvers<LiveMeta | null>;

beforeEach(() => {
  pullRequestDraft = null;
  localStorage.clear();
  globalThis.fetch = (async (input: RequestInfo | URL) => {
    if (String(input).includes("/site-meta")) {
      asked.push("deployed");
      return Response.json(DEPLOYED);
    }
    asked.push("committed");
    const committed = await branch.promise;
    return committed
      ? Response.json(committed)
      : new Response(null, { status: 404 });
  }) as unknown as typeof fetch;
});

/**
 * Opens the CMS in a new tab. `atOnce` is what was asked before the branch
 * answered.
 */
async function open(committed: LiveMeta | null) {
  asked = [];
  branch = Promise.withResolvers();
  const queryClient = new QueryClient();
  const wrapper = ({ children }: { children: ReactNode }) => (
    <QueryClientProvider client={queryClient}>{children}</QueryClientProvider>
  );
  const { result, unmount } = renderHook(
    () =>
      useLiveMeta({
        orgSlug: "acme",
        virtualMcpId: "p1",
        branch: "draft",
        threadId: "t1",
      }),
    { wrapper },
  );
  await waitFor(() => expect(asked.length).toBeGreaterThan(0));
  const atOnce = [...asked];
  branch.resolve(committed);
  const data = await waitFor(() => {
    expect(result.current.data).toBeDefined();
    return result.current.data;
  });
  unmount();
  queryClient.clear();
  return { atOnce, asked: [...asked], data };
}

describe("the schema of a sandbox-less CMS session", () => {
  test("asks the branch and the deployed site at once the first time", async () => {
    expect(await open(null)).toEqual({
      atOnce: ["committed", "deployed"],
      asked: ["committed", "deployed"],
      data: DEPLOYED,
    });
    expect((await open(null)).atOnce).toEqual(["committed", "deployed"]);
  });

  test("leaves the deployed site alone once the project commits its schema", async () => {
    expect((await open(COMMITTED)).data).toEqual(COMMITTED);
    expect(await open(COMMITTED)).toEqual({
      atOnce: ["committed"],
      asked: ["committed"],
      data: COMMITTED,
    });
  });

  test("asks both again after a branch without it", async () => {
    await open(COMMITTED);
    expect(await open(null)).toEqual({
      atOnce: ["committed"],
      asked: ["committed", "deployed"],
      data: DEPLOYED,
    });
    expect((await open(null)).atOnce).toEqual(["committed", "deployed"]);
  });

  test("reads a pull request's own preview first, and only it", async () => {
    pullRequestDraft = { state: "ready" };
    expect(await open(COMMITTED)).toEqual({
      atOnce: ["deployed"],
      asked: ["deployed"],
      data: DEPLOYED,
    });
  });
});
