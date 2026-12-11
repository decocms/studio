import { describe, expect, it, mock } from "bun:test";
import { mintRunScopeGrant } from "../../core/run-scope";
import { LIST_OBJECTS } from "./list-objects";

const KEYS = [
  "pages/home.html",
  "_fs/home/dex/override.md",
  "_fs/home/dex/conversations/conn_a~~conv_1/MEMORY.md",
  "_fs/home/users/user-1/MEMORY.md",
  "_fs/outputs/thrd_1/report.md",
  "_fs/outputs/thrd_2/report.md",
];

function listCtx(apiKeyMetadata?: Record<string, unknown>) {
  const list = mock(async () => ({
    objects: KEYS.map((key) => ({
      key,
      size: 1,
      lastModified: new Date("2026-01-01T00:00:00.000Z"),
    })),
    isTruncated: false,
    commonPrefixes: ["_fs/outputs/thrd_1/", "_fs/outputs/thrd_2/", "pages/"],
  }));
  return {
    auth: {
      user: { id: "user-1" },
      ...(apiKeyMetadata
        ? {
            apiKey: {
              id: "key-1",
              name: "run",
              userId: "user-1",
              metadata: apiKeyMetadata,
            },
            boundThreadId: "thrd_1",
          }
        : {}),
    },
    organization: { id: "org-a" },
    access: { check: mock(async () => {}) },
    objectStorage: { list },
  } as unknown as Parameters<typeof LIST_OBJECTS.handler>[1];
}

describe("LIST_OBJECTS", () => {
  it("lists every key for a caller with no run scope, as today", async () => {
    const result = await LIST_OBJECTS.handler({ maxKeys: 1000 }, listCtx());
    expect(result.objects.map((o) => o.key)).toEqual(KEYS);
    expect(result.commonPrefixes).toHaveLength(3);
  });

  it("hides the Library keys a conversation-scoped run doesn't reach", async () => {
    const result = await LIST_OBJECTS.handler(
      { maxKeys: 1000 },
      listCtx({
        runScope: mintRunScopeGrant(
          { canSend: false },
          "org-a",
          Date.now() + 60_000,
        ),
      }),
    );
    expect(result.objects.map((o) => o.key)).toEqual([
      "pages/home.html",
      "_fs/home/dex/override.md",
      "_fs/outputs/thrd_1/report.md",
    ]);
    expect(result.commonPrefixes).toEqual(["_fs/outputs/thrd_1/", "pages/"]);
  });
});
