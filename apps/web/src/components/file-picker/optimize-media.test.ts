import { describe, expect, it } from "bun:test";
import {
  fitWithin,
  imageOutputType,
  isAnimatedImage,
  keepEncoded,
  MAX_IMAGE_SIDE,
  skipImage,
  videoBitrate,
} from "./optimize-media";

const bytes = (...parts: (string | number[])[]) =>
  new Uint8Array(
    parts.flatMap((p) =>
      typeof p === "string" ? [...p].map((c) => c.charCodeAt(0)) : p,
    ),
  );
const u32 = (n: number) => [
  n >>> 24,
  (n >>> 16) & 255,
  (n >>> 8) & 255,
  n & 255,
];
const pngChunk = (type: string, length: number) =>
  bytes(u32(length), type, new Array(length + 4).fill(0));
const png = (...chunks: Uint8Array[]) =>
  new Uint8Array([
    ...bytes([0x89], "PNG\r\n", [0x1a, 0x0a]),
    ...chunks.flatMap((c) => [...c]),
  ]);
const webp = (chunk: string, flags = 0) =>
  bytes("RIFF", [0, 0, 0, 0], "WEBP", chunk, [10, 0, 0, 0], [flags, 0, 0, 0]);

describe("isAnimatedImage", () => {
  it("finds APNG's acTL before the first IDAT", () => {
    expect(
      isAnimatedImage(png(pngChunk("IHDR", 13), pngChunk("acTL", 8))),
    ).toBe(true);
    expect(
      isAnimatedImage(png(pngChunk("IHDR", 13), pngChunk("IDAT", 4))),
    ).toBe(false);
  });

  it("reads the animation flag of an extended WebP", () => {
    expect(isAnimatedImage(webp("VP8X", 0x02))).toBe(true);
    expect(isAnimatedImage(webp("VP8X", 0x10))).toBe(false);
    expect(isAnimatedImage(webp("VP8 "))).toBe(false);
  });

  it("is false for a JPEG", () => {
    expect(isAnimatedImage(bytes([0xff, 0xd8, 0xff, 0xe0]))).toBe(false);
  });
});

describe("skipImage", () => {
  const big = 2 * 1024 * 1024;
  const file = (type: string, size = big, animated = false) => ({
    type,
    size,
    animated,
    destination: "bucket" as const,
  });

  it("leaves SVG, GIF and animated images as they are", () => {
    expect(skipImage(file("image/svg+xml"))).toBe(true);
    expect(skipImage(file("image/gif"))).toBe(true);
    expect(skipImage(file("image/webp", big, true))).toBe(true);
    expect(skipImage(file("image/png", big, true))).toBe(true);
  });

  it("leaves a small image alone unless VTEX cannot resize its format", () => {
    expect(skipImage(file("image/jpeg", 50_000))).toBe(true);
    expect(skipImage(file("image/webp", 50_000))).toBe(true);
    expect(
      skipImage({ ...file("image/webp", 50_000), destination: "vtex" }),
    ).toBe(false);
    expect(
      skipImage({ ...file("image/jpeg", 50_000), destination: "vtex" }),
    ).toBe(true);
  });

  it("re-encodes a large photo", () => {
    expect(skipImage(file("image/jpeg"))).toBe(false);
    expect(skipImage(file("image/png"))).toBe(false);
  });
});

describe("imageOutputType", () => {
  it("never hands VTEX a WebP; PNG only for real alpha", () => {
    expect(imageOutputType("vtex", false)).toBe("image/jpeg");
    expect(imageOutputType("vtex", true)).toBe("image/png");
  });

  it("uses WebP for a bucket served through decoims", () => {
    expect(imageOutputType("bucket", false)).toBe("image/webp");
    expect(imageOutputType("bucket", true)).toBe("image/webp");
  });
});

describe("keepEncoded", () => {
  const facts = {
    originalType: "image/jpeg",
    originalSize: 1000,
    destination: "bucket" as const,
  };

  it("keeps only a smaller result", () => {
    expect(keepEncoded({ ...facts, encodedSize: 999 })).toBe(true);
    expect(keepEncoded({ ...facts, encodedSize: 1000 })).toBe(false);
    expect(keepEncoded({ ...facts, encodedSize: 1500 })).toBe(false);
  });

  it("swaps a WebP or AVIF bound for VTEX even when larger", () => {
    for (const originalType of ["image/webp", "image/avif"]) {
      expect(
        keepEncoded({
          ...facts,
          originalType,
          destination: "vtex",
          encodedSize: 1500,
        }),
      ).toBe(true);
    }
  });
});

describe("fitWithin", () => {
  it("caps the longest side without upscaling", () => {
    expect(fitWithin(6000, 4000, MAX_IMAGE_SIDE)).toEqual({
      width: 2560,
      height: 1707,
    });
    expect(fitWithin(4000, 6000, MAX_IMAGE_SIDE)).toEqual({
      width: 1707,
      height: 2560,
    });
    expect(fitWithin(800, 600, MAX_IMAGE_SIDE)).toEqual({
      width: 800,
      height: 600,
    });
  });

  it("keeps video sides even", () => {
    expect(fitWithin(3840, 2160, 1920, true)).toEqual({
      width: 1920,
      height: 1080,
    });
    expect(fitWithin(1081, 1921, 1920, true)).toEqual({
      width: 1080,
      height: 1920,
    });
  });
});

describe("videoBitrate", () => {
  it("scales with the pixel count, with a floor", () => {
    expect(videoBitrate(1920, 1080)).toBe(4_000_000);
    expect(videoBitrate(1280, 720)).toBe(1_777_778);
    expect(videoBitrate(160, 90)).toBe(800_000);
  });
});
