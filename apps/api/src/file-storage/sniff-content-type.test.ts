import { describe, expect, test } from "bun:test";
import {
  extensionOf,
  filenameWithExtension,
  peekStream,
  resolveContentType,
  sniffContentType,
} from "./sniff-content-type";

const text = (s: string) => new TextEncoder().encode(s);

describe("sniffContentType", () => {
  test("recognises raster images by their signature", () => {
    expect(
      sniffContentType(
        new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
      ),
    ).toBe("image/png");
    expect(sniffContentType(new Uint8Array([0xff, 0xd8, 0xff, 0xdb]))).toBe(
      "image/jpeg",
    );
    expect(sniffContentType(text("GIF89a...."))).toBe("image/gif");
    expect(sniffContentType(text("RIFF\0\0\0\0WEBPVP8 "))).toBe("image/webp");
  });

  test("tells AVIF from MP4 by the ftyp brands", () => {
    const ftyp = (major: string, compat = "") =>
      text(`\0\0\0\x18ftyp${major}\0\0\0\0${compat}`);
    expect(sniffContentType(ftyp("avif", "mif1"))).toBe("image/avif");
    expect(sniffContentType(ftyp("mif1", "avif"))).toBe("image/avif");
    expect(sniffContentType(ftyp("isom", "mp41"))).toBe("video/mp4");
  });

  test("recognises SVG after a prologue", () => {
    expect(sniffContentType(text("<svg viewBox='0 0 1 1'/>"))).toBe(
      "image/svg+xml",
    );
    expect(
      sniffContentType(
        text(
          '\uFEFF<?xml version="1.0" encoding="UTF-8"?>\n<!-- Generator: x -->\n' +
            '<!DOCTYPE svg PUBLIC "-//W3C//DTD SVG 1.1//EN" "http://www.w3.org/Graphics/SVG/1.1/DTD/svg11.dtd">\n' +
            '<svg xmlns="http://www.w3.org/2000/svg">',
        ),
      ),
    ).toBe("image/svg+xml");
  });

  test("does not take other markup for SVG", () => {
    expect(sniffContentType(text("<html><svg></svg></html>"))).toBeNull();
    expect(sniffContentType(text("<svgx>"))).toBeNull();
    expect(sniffContentType(text("hello <svg>"))).toBeNull();
    expect(sniffContentType(new Uint8Array([0xc3, 0x28, 0x3c]))).toBeNull();
  });
});

describe("resolveContentType", () => {
  const png = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);

  test("prefers the bytes over the header", () => {
    expect(resolveContentType("application/octet-stream", png)).toBe(
      "image/png",
    );
    expect(resolveContentType("image/jpeg", png)).toBe("image/png");
  });

  test("refuses an image type the bytes do not back", () => {
    expect(resolveContentType("image/svg+xml", text("<html>"))).toBeNull();
  });

  test("keeps an unprovable header, normalized", () => {
    expect(resolveContentType("Text/CSV; charset=utf-8", text("a,b"))).toBe(
      "text/csv",
    );
  });
});

describe("filenameWithExtension", () => {
  test("keeps a matching extension", () => {
    expect(filenameWithExtension("Logo.SVG", "image/svg+xml")).toBe("Logo.SVG");
    expect(filenameWithExtension("photo.jpeg", "image/jpeg")).toBe(
      "photo.jpeg",
    );
  });

  test("adds the extension to a name without one", () => {
    expect(filenameWithExtension("logo", "image/svg+xml")).toBe("logo.svg");
    expect(filenameWithExtension("my.logo v2", "image/png")).toBe(
      "my.logo v2.png",
    );
  });

  test("replaces an extension the type contradicts", () => {
    expect(filenameWithExtension("banner.jpg", "image/png")).toBe("banner.png");
    expect(filenameWithExtension(".png", "image/svg+xml")).toBe(".png.svg");
  });

  test("leaves a type with no known extension alone", () => {
    expect(filenameWithExtension("blob", "application/x-unknown")).toBe("blob");
  });

  test("extensionOf reads the last segment only", () => {
    expect(extensionOf("a.b/c")).toBe("");
    expect(extensionOf("dir/c.PNG")).toBe("png");
  });
});

describe("peekStream", () => {
  test("returns the head and replays the whole body", async () => {
    const chunks = [text("abc"), text("defgh"), text("ij")];
    const source = new ReadableStream<Uint8Array>({
      start(c) {
        for (const chunk of chunks) c.enqueue(chunk);
        c.close();
      },
    });
    const { head, stream } = await peekStream(source, 4);
    expect(new TextDecoder().decode(head)).toBe("abcdefgh");
    expect(await new Response(stream).text()).toBe("abcdefghij");
  });

  test("handles a body shorter than the window", async () => {
    const { head, stream } = await peekStream(new Response("ab").body!, 100);
    expect(new TextDecoder().decode(head)).toBe("ab");
    expect(await new Response(stream).text()).toBe("ab");
  });
});
