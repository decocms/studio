import { describe, expect, it } from "bun:test";
import { toPickerPage } from "./vtex-media-list";

const VIDEO =
  "https://storea.vtexassets.com/assets/vtex.file-manager-graphql/videos/0f0e7a1c-1111-4222-8333-944455556666___0123456789abcdef0123456789abcdef.mp4";

describe("toPickerPage", () => {
  it("maps the gallery to picker items keyed like an upload", () => {
    expect(
      toPickerPage({
        structuredContent: {
          items: [
            {
              id: "c1",
              name: "hero.mp4",
              url: VIDEO,
              size: 6068,
              createdAt: "2026-12-20T10:00:00Z",
            },
          ],
          totalCount: 1,
          nextCursor: "abc",
        },
      }),
    ).toEqual({
      items: [
        {
          key: new URL(VIDEO).pathname.slice(1),
          size: 6068,
          lastModified: "2026-12-20T10:00:00Z",
          publicUrl: VIDEO,
        },
      ],
      nextCursor: "abc",
    });
  });

  it("drops entries without an https URL and fills missing facts", () => {
    const page = toPickerPage({
      structuredContent: {
        items: [
          { url: "not a url" },
          { url: "http://storea.vtexassets.com/a.png" },
          { url: "https://storea.vtexassets.com/a.png" },
        ],
        totalCount: 3,
      },
    });
    expect(page.items).toEqual([
      {
        key: "a.png",
        size: 0,
        lastModified: null,
        publicUrl: "https://storea.vtexassets.com/a.png",
      },
    ]);
    expect(page.nextCursor).toBeNull();
  });

  it("is an empty page for a tool error or an unknown answer", () => {
    const empty = { items: [], nextCursor: null };
    expect(
      toPickerPage({ isError: true, structuredContent: { items: [] } }),
    ).toEqual(empty);
    expect(toPickerPage({ structuredContent: undefined })).toEqual(empty);
    expect(toPickerPage({ structuredContent: { items: "x" } })).toEqual(empty);
  });
});
