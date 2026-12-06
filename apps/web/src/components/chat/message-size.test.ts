import { describe, expect, test } from "bun:test";
import type { TiptapDoc, TiptapNode } from "@decocms/shared/tiptap";
import { fileMarker } from "./derive-parts";
import {
  draftExceedsMessageBodyLimit,
  exceedsMessageBodyLimit,
  MAX_ATTACHMENTS_MB,
  resolveFileNodeSources,
  stripFileDataFromTiptapDoc,
} from "./message-size";
import type { ChatMessage } from "./types";

function fileNode(name: string, data?: string, mimeType = "image/png") {
  return {
    type: "file",
    attrs: {
      id: `id-${name}`,
      name,
      mimeType,
      size: 3,
      ...(data === undefined ? {} : { data }),
    },
  } satisfies TiptapNode;
}

function doc(...content: TiptapNode[]): TiptapDoc {
  return { type: "doc", content };
}

function paragraph(...content: TiptapNode[]): TiptapNode {
  return { type: "paragraph", content };
}

/** Every file node in the doc, depth-first. */
function fileAttrs(d: TiptapDoc | undefined): Record<string, unknown>[] {
  const out: Record<string, unknown>[] = [];
  const walk = (node: TiptapNode) => {
    if (node.type === "file" && node.attrs) out.push(node.attrs);
    for (const child of node.content ?? []) walk(child);
  };
  for (const node of d?.content ?? []) walk(node);
  return out;
}

/** Base64 for `mb` MiB of raw bytes, without allocating the bytes. */
function base64OfMb(mb: number): string {
  return "A".repeat(Math.ceil((mb * 1024 * 1024) / 3) * 4);
}

describe("stripFileDataFromTiptapDoc", () => {
  test("drops data from every file chip, nested lists included", () => {
    const input = doc(
      paragraph({ type: "text", text: "see " }, fileNode("a.png", "AAAA")),
      {
        type: "bulletList",
        content: [
          {
            type: "listItem",
            content: [
              paragraph(fileNode("b.png", "BBBB")),
              {
                type: "orderedList",
                content: [
                  {
                    type: "listItem",
                    content: [paragraph(fileNode("c.pdf", "CCCC"))],
                  },
                ],
              },
            ],
          },
        ],
      },
    );

    const stripped = stripFileDataFromTiptapDoc(input);
    const attrs = fileAttrs(stripped);

    expect(attrs.map((a) => a.name)).toEqual(["a.png", "b.png", "c.pdf"]);
    for (const a of attrs) {
      expect("data" in a).toBe(false);
      expect(a.mimeType).toBeDefined();
      expect(a.size).toBe(3);
      expect(a.id).toBe(`id-${a.name}`);
    }
    expect(JSON.stringify(stripped)).toContain('"text":"see "');
  });

  test("leaves the input doc untouched", () => {
    const input = doc(paragraph(fileNode("a.png", "AAAA")));
    stripFileDataFromTiptapDoc(input);
    expect(fileAttrs(input)[0]?.data).toBe("AAAA");
  });

  test("passes an absent doc through", () => {
    expect(stripFileDataFromTiptapDoc(undefined)).toBeUndefined();
  });
});

describe("resolveFileNodeSources", () => {
  const filePart = (
    name: string,
    url: string,
  ): ChatMessage["parts"][number] => ({
    type: "file",
    url,
    filename: fileMarker(name),
    mediaType: "image/png",
  });

  test("gives same-named chips their parts' urls in order", () => {
    const resolved = resolveFileNodeSources(
      doc(paragraph(fileNode("shot.png"), fileNode("shot.png"))),
      [
        { type: "text", text: "two shots" },
        filePart("shot.png", "data:image/png;base64,FIRST"),
        filePart("shot.png", "data:image/png;base64,SECOND"),
      ],
      "my-org",
    );

    expect(fileAttrs(resolved).map((a) => a.url)).toEqual([
      "data:image/png;base64,FIRST",
      "data:image/png;base64,SECOND",
    ]);
  });

  test("maps a persisted studio-storage reference to the org files route", () => {
    const resolved = resolveFileNodeSources(
      doc(paragraph(fileNode("my file.png"))),
      [filePart("my file.png", "studio-storage://uploads/t1/my file.png")],
      "my-org",
    );

    expect(fileAttrs(resolved)[0]?.url).toBe(
      "/api/my-org/files/uploads/t1/my file.png",
    );
  });

  test("keeps an old message's inline data and skips chips without a part", () => {
    const resolved = resolveFileNodeSources(
      doc(paragraph(fileNode("old.png", "OLD"), fileNode("orphan.png"))),
      [filePart("old.png", "data:image/png;base64,PART")],
      "my-org",
    );

    const [old, orphan] = fileAttrs(resolved);
    expect(old?.data).toBe("OLD");
    expect(old?.url).toBeUndefined();
    expect(orphan?.url).toBeUndefined();
  });

  test("returns the same doc when there are no file parts", () => {
    const input = doc(paragraph(fileNode("a.png")));
    expect(
      resolveFileNodeSources(input, [{ type: "text", text: "hi" }], "my-org"),
    ).toBe(input);
  });
});

describe("message size guard", () => {
  test("one 10 MB attachment fits", () => {
    const draft = doc(paragraph(fileNode("big.png", base64OfMb(10))));
    expect(draftExceedsMessageBodyLimit(draft)).toBe(false);
  });

  test("the same draft sent with the doc unstripped did not fit", () => {
    const data = base64OfMb(10);
    const url = `data:image/png;base64,${data}`;
    expect(
      exceedsMessageBodyLimit({
        parts: [{ type: "file", url, mediaType: "image/png" }],
        metadata: { tiptapDoc: doc(paragraph(fileNode("big.png", data))) },
      }),
    ).toBe(true);
  });

  test("two 10 MB attachments are blocked", () => {
    const draft = doc(
      paragraph(
        fileNode("one.png", base64OfMb(10)),
        fileNode("two.png", base64OfMb(10)),
      ),
    );
    expect(draftExceedsMessageBodyLimit(draft)).toBe(true);
  });

  test("an empty draft is not over the cap", () => {
    expect(draftExceedsMessageBodyLimit(undefined)).toBe(false);
  });

  test("states the attachment budget in raw MB", () => {
    expect(MAX_ATTACHMENTS_MB).toBe(18);
  });
});
