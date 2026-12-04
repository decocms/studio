import { describe, expect, test } from "bun:test";
import { blobReplacer } from "@/monitoring/emit";
import { downloadImage, withImageUrl, type ImageDeps } from "./send-image";

const png = new Uint8Array([137, 80, 78, 71]);
const deps = (res: Response, guard: string | null = null): ImageDeps => ({
  guard: async () => guard,
  fetch: async () => res,
});
const ok = (type: string, body: BodyInit = png) =>
  new Response(body, { headers: { "content-type": type } });

describe("downloadImage", () => {
  test("returns base64 and the mimetype", async () => {
    const out = await downloadImage(
      "https://x.test/a.png",
      deps(ok("image/png; charset=x")),
    );
    expect(out).toEqual({
      image: Buffer.from(png).toString("base64"),
      mimetype: "image/png",
    });
  });
  test("refuses http, private hosts, other types, big files, bad status", async () => {
    await expect(
      downloadImage("http://x.test/a.png", deps(ok("image/png"))),
    ).rejects.toThrow("https");
    await expect(
      downloadImage(
        "https://10.0.0.1/a.png",
        deps(
          ok("image/png"),
          "URLs targeting private networks are not allowed",
        ),
      ),
    ).rejects.toThrow("private networks");
    await expect(
      downloadImage("https://x.test/a", deps(ok("image/gif"))),
    ).rejects.toThrow("only JPEG, PNG or WebP");
    await expect(
      downloadImage(
        "https://x.test/a",
        deps(ok("image/png", new Uint8Array(5 * 1024 * 1024 + 1))),
      ),
    ).rejects.toThrow("larger than 5 MB");
    await expect(
      downloadImage(
        "https://x.test/a",
        deps(new Response("no", { status: 404 })),
      ),
    ).rejects.toThrow("HTTP 404");
  });
});

describe("withImageUrl", () => {
  test("swaps image_url for image + mimetype on send_message only", async () => {
    const d = deps(ok("image/jpeg"));
    const out = await withImageUrl(
      "send_message",
      { group_jid: "g", text: "hi", image_url: "https://x.test/a.jpg" },
      d,
    );
    expect(out).toMatchObject({
      group_jid: "g",
      text: "hi",
      mimetype: "image/jpeg",
    });
    expect(out).not.toHaveProperty("image_url");
    const other = { image_url: "http://nope" };
    expect(await withImageUrl("update_message", other, d)).toBe(other);
  });
  test("refuses image_url together with image", async () => {
    await expect(
      withImageUrl(
        "send_message",
        { image: "AAAA", image_url: "https://x.test/a.png" },
        deps(ok("image/png")),
      ),
    ).rejects.toThrow("not both");
  });
});

test("blobReplacer hides base64 in monitoring input", () => {
  const out = JSON.stringify(
    { image: "A".repeat(5000), text: "hi" },
    blobReplacer,
  );
  expect(out).toBe('{"image":"[base64 5000 chars]","text":"hi"}');
});
