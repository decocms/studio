import { describe, expect, it } from "bun:test";
import { createBoundObjectStorage } from "../../object-storage/bound-object-storage";
import { S3Service } from "../../object-storage/s3-service";
import { LIST_OBJECTS } from "./list-objects";

/** `user-1` of `org-a`, whose bucket answers with one page and has more. */
function contextWithPage(page: { keys?: string[]; folders?: string[] }) {
  const s3 = new S3Service({
    endpoint: "https://storage.example",
    bucket: "bucket",
    region: "us-east-1",
    accessKeyId: "test-key",
    secretAccessKey: "test-secret",
    forcePathStyle: true,
  });
  const send = async () => ({
    Contents: page.keys?.map((key) => ({ Key: `org-a/${key}`, Size: 1 })),
    CommonPrefixes: page.folders?.map((key) => ({ Prefix: `org-a/${key}` })),
    IsTruncated: true,
    NextContinuationToken: "next-page",
  });
  Object.assign(s3, { client: { send } });
  return {
    auth: { user: { id: "user-1" } },
    organization: { id: "org-a" },
    access: { check: async () => {} },
    objectStorage: createBoundObjectStorage(s3, "org-a"),
  } as unknown as Parameters<typeof LIST_OBJECTS.handler>[1];
}

describe("LIST_OBJECTS", () => {
  it("lists the caller's folder and ordinary files, not another member's folder", async () => {
    const { objects } = await LIST_OBJECTS.handler(
      { maxKeys: 1000 },
      contextWithPage({
        keys: [
          "_fs/home/brand/logo.png",
          "_fs/home/users/user-1/notes.md",
          "_fs/home/users/user-2/notes.md",
          "generated-images/photo.png",
        ],
      }),
    );
    expect(objects.map((object) => object.key)).toEqual([
      "_fs/home/brand/logo.png",
      "_fs/home/users/user-1/notes.md",
      "generated-images/photo.png",
    ]);
  });

  it("lists folders by the same rule", async () => {
    const { commonPrefixes } = await LIST_OBJECTS.handler(
      { maxKeys: 1000, delimiter: "/" },
      contextWithPage({
        folders: [
          "_fs/home/users/",
          "_fs/home/users/user-1/",
          "_fs/home/users/user-2/",
        ],
      }),
    );
    expect(commonPrefixes).toEqual([
      "_fs/home/users/",
      "_fs/home/users/user-1/",
    ]);
  });

  it("passes the continuation token through on a page with nothing to list", async () => {
    const page = await LIST_OBJECTS.handler(
      { maxKeys: 1 },
      contextWithPage({ keys: ["_fs/home/users/user-2/notes.md"] }),
    );
    expect(page).toMatchObject({
      objects: [],
      isTruncated: true,
      nextContinuationToken: "next-page",
    });
  });
});
