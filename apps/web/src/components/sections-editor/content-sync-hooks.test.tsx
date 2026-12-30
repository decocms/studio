import { setupComponentTest } from "../../../test/setup";
setupComponentTest();
import { afterEach, describe, expect, it } from "bun:test";
import { act, renderHook } from "@testing-library/react";
import { QueryClient } from "@tanstack/react-query";
import {
  confirmPreviewReloaded,
  contentSyncScope,
  getContentSyncState,
  registerContentPreview,
  resetContentSync,
  runContentChange,
  useContentSyncEpoch,
  useContentSyncReload,
  type ContentSyncTarget,
} from "./content-sync";

const ORG = "acme";
const VM = "vm-1";
const SCOPE = contentSyncScope(ORG, VM);

afterEach(() => resetContentSync());

/** A save's steps: saving, then reloading (a preview confirms), then idle. */
async function save() {
  const target: ContentSyncTarget = {
    queryClient: new QueryClient(),
    orgSlug: ORG,
    virtualMcpId: VM,
    branch: "draft-1",
    backend: null,
    cacheKey: null,
  };
  await act(async () => {
    await runContentChange(target, { kind: "edit", write: async () => "ok" });
  });
  expect(getContentSyncState(SCOPE).phase).toBe("reloading");
  act(() => confirmPreviewReloaded(SCOPE));
  expect(getContentSyncState(SCOPE).phase).toBe("idle");
}

describe("a part of the content-sync state renders only when it moves", () => {
  it("the epoch: no render for the form's own save", async () => {
    registerContentPreview(SCOPE);
    let renders = 0;
    const { result } = renderHook(() => {
      renders++;
      return useContentSyncEpoch(ORG, VM);
    });
    await save();
    expect(renders).toBe(1);
    expect(result.current).toBe(0);
  });

  it("the reload request: one render, for the request", async () => {
    registerContentPreview(SCOPE);
    let renders = 0;
    const { result } = renderHook(() => {
      renders++;
      return useContentSyncReload(ORG, VM);
    });
    const before = result.current;
    await save();
    expect(renders).toBe(2);
    expect(result.current).not.toBe(before);
    expect(result.current).toEqual({ seq: before.seq + 1, navigates: false });
  });
});
