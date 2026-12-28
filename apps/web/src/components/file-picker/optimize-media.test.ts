import { afterEach, describe, expect, it, spyOn } from "bun:test";
import {
  fitWithin,
  imageOutputType,
  isAnimatedImage,
  keepEncoded,
  MAX_IMAGE_SIDE,
  optimizeUpload,
  skipImage,
  videoBitrate,
} from "./optimize-media";

const bytes = (...parts: (string | number[])[]) =>
  new Uint8Array(
    parts.flatMap((p) =>
      typeof p === "string" ? [...p].map((c) => c.charCodeAt(0)) : p,
    ),
  );
const webp = (chunk: string, flags = 0) =>
  bytes("RIFF", [0, 0, 0, 0], "WEBP", chunk, [10, 0, 0, 0], [flags, 0, 0, 0]);

describe("isAnimatedImage", () => {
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
    expect(skipImage(file("image/webp"))).toBe(false);
  });

  it("never re-encodes a PNG, for either destination", () => {
    expect(skipImage(file("image/png"))).toBe(true);
    expect(skipImage({ ...file("image/png"), destination: "vtex" })).toBe(true);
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

  it("keeps only a result at least 10% and 16 KB smaller", () => {
    const big = { ...facts, originalSize: 1_000_000 };
    expect(keepEncoded({ ...big, encodedSize: 900_000 })).toBe(true);
    expect(keepEncoded({ ...big, encodedSize: 900_001 })).toBe(false);
    expect(keepEncoded({ ...big, encodedSize: 1_500_000 })).toBe(false);
    // 20% smaller, but only 12 KB saved.
    const small = { ...facts, originalSize: 60_000 };
    expect(keepEncoded({ ...small, encodedSize: 48_000 })).toBe(false);
    expect(keepEncoded({ ...small, encodedSize: 40_000 })).toBe(true);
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

describe("optimizeUpload", () => {
  const original = globalThis.createImageBitmap;
  afterEach(() => {
    globalThis.createImageBitmap = original;
  });
  const photo = new File([new Uint8Array(500_000)], "a.jpg", {
    type: "image/jpeg",
  });

  it("uploads the original when optimizing fails", async () => {
    const warn = spyOn(console, "warn").mockImplementation(() => {});
    globalThis.createImageBitmap = () => Promise.reject(new Error("decode"));
    expect(await optimizeUpload(photo, "bucket", () => {})).toBe(photo);
    warn.mockRestore();
  });

  it("uploads the original when optimizing outlasts its timeout", async () => {
    const warn = spyOn(console, "warn").mockImplementation(() => {});
    globalThis.createImageBitmap = () => new Promise(() => {});
    expect(await optimizeUpload(photo, "vtex", () => {}, 20)).toBe(photo);
    expect(String(warn.mock.calls[0]?.[1])).toContain("timed out");
    warn.mockRestore();
  });

  it("leaves a WebM untouched", async () => {
    const webm = new File([new Uint8Array(500_000)], "a.webm", {
      type: "video/webm",
    });
    // With an encoder present, anything but the WebM rule would try (and
    // here fail) to transcode, which warns.
    const g = globalThis as { VideoEncoder?: unknown };
    const encoder = g.VideoEncoder;
    g.VideoEncoder = class {};
    const warn = spyOn(console, "warn").mockImplementation(() => {});
    try {
      expect(await optimizeUpload(webm, "bucket", () => {})).toBe(webm);
      expect(warn).not.toHaveBeenCalled();
    } finally {
      g.VideoEncoder = encoder;
      warn.mockRestore();
    }
  });
});
