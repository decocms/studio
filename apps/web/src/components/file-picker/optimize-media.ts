/**
 * Shrinks a CMS upload in the browser before it is sent, so every copy the
 * CDN caches and every visitor downloads starts from a lean source. Any
 * failure sends the original: optimizing never costs an upload.
 *
 * Images: decoded with EXIF orientation applied, capped at MAX_IMAGE_SIDE,
 * re-encoded without metadata, kept only when clearly smaller (`worthKeeping`).
 * PNG is never re-encoded: it stays lossless, alpha included. The format
 * follows the destination:
 * - VTEX File Manager: JPEG, or PNG when the image has real alpha. Never
 *   WebP: vtexassets serves a WebP source at its original size whatever
 *   `?width=` asks for, while it resizes JPEG/PNG and negotiates WebP per
 *   request itself.
 * - A bucket served through decoims: WebP. decoims resizes and re-encodes a
 *   WebP source exactly like a JPEG one, and WebP is the smaller source.
 *
 * Videos: H.264 MP4 with the index first (playback starts before the whole
 * file arrives), capped at MAX_VIDEO_SIDE, kept only when clearly smaller.
 * Audio is kept: the field cannot tell whether the site renders the video
 * muted, and an editor can unmute it later. WebM goes as is to a bucket; to
 * VTEX, which stores only MP4, every video becomes MP4.
 *
 * Optimizing that outlasts its timeout is dropped and the original goes.
 */

import { sleep } from "@decocms/shared/std";

export type UploadDestination = "vtex" | "bucket";

/**
 * 1280 CSS px at 2x, the widest a full-bleed hero is drawn on common laptop
 * and desktop screens. A wider source only feeds srcset widths no layout
 * asks for, while each CDN derivative still has to decode all of it.
 */
export const MAX_IMAGE_SIDE = 2560;
/** Below this, an image already costs less than the request carrying it. */
const SMALL_IMAGE_BYTES = 100 * 1024;
const JPEG_QUALITY = 0.82;
const WEBP_QUALITY = 0.8;

/** 1080p (and 1080×1920 portrait): what a section ever shows a video at. */
const MAX_VIDEO_SIDE = 1920;
/** H.264 at 1080p30: clean for banners and loops; scaled by pixel count below that. */
const VIDEO_BITRATE_1080P = 4_000_000;

/** A canvas re-encode can only lose a PNG's exactness, so PNG is not here. */
const DECODABLE = new Set(["image/jpeg", "image/webp", "image/avif"]);
/** Sources vtexassets will not resize (WebP) or will not take (AVIF). */
const NOT_FOR_VTEX = new Set(["image/webp", "image/avif"]);

const ascii = (bytes: Uint8Array, start: number, length: number) =>
  String.fromCharCode(...bytes.subarray(start, start + length));

/** An animated WebP (VP8X animation flag), from the file's first bytes. */
export function isAnimatedImage(head: Uint8Array): boolean {
  return (
    ascii(head, 0, 4) === "RIFF" &&
    ascii(head, 8, 4) === "WEBP" &&
    ascii(head, 12, 4) === "VP8X" &&
    (head[20]! & 0x02) !== 0
  );
}

/** Whether an image upload is left exactly as the editor picked it. */
export function skipImage(file: {
  type: string;
  size: number;
  animated: boolean;
  destination: UploadDestination;
}): boolean {
  // SVG is already tiny and resolution-free; GIF is skipped whole, since a
  // still GIF is rare and an animated one would lose its frames; PNG stays
  // lossless.
  if (!DECODABLE.has(file.type) || file.animated) return true;
  const mustLeaveFormat =
    file.destination === "vtex" && NOT_FOR_VTEX.has(file.type);
  return file.size < SMALL_IMAGE_BYTES && !mustLeaveFormat;
}

export function imageOutputType(
  destination: UploadDestination,
  hasAlpha: boolean,
): "image/jpeg" | "image/png" | "image/webp" {
  if (destination === "bucket") return "image/webp";
  return hasAlpha ? "image/png" : "image/jpeg";
}

/** A smaller output must save this share and this many bytes: a marginal win is not worth a generation of loss. */
const MIN_GAIN_RATIO = 0.1;
const MIN_GAIN_BYTES = 16 * 1024;

function worthKeeping(originalSize: number, encodedSize: number) {
  const saved = originalSize - encodedSize;
  return saved >= originalSize * MIN_GAIN_RATIO && saved >= MIN_GAIN_BYTES;
}

/** Keep the re-encoded file: clearly smaller, or the original's format is one VTEX cannot resize. */
export function keepEncoded(file: {
  originalType: string;
  originalSize: number;
  encodedSize: number;
  destination: UploadDestination;
}): boolean {
  return (
    worthKeeping(file.originalSize, file.encodedSize) ||
    (file.destination === "vtex" && NOT_FOR_VTEX.has(file.originalType))
  );
}

/** Fits `width`×`height` within `max` on its longest side, never upscaling; even sides for video encoders. */
export function fitWithin(
  width: number,
  height: number,
  max: number,
  even = false,
) {
  const scale = Math.min(1, max / Math.max(width, height));
  const round = (n: number) =>
    even ? Math.max(2, Math.round((n * scale) / 2) * 2) : Math.round(n * scale);
  return { width: round(width), height: round(height) };
}

export function videoBitrate(width: number, height: number): number {
  return Math.max(
    800_000,
    Math.round((VIDEO_BITRATE_1080P * width * height) / (1920 * 1080)),
  );
}

const EXTENSION: Record<string, string> = {
  "image/jpeg": "jpg",
  "image/png": "png",
  "image/webp": "webp",
  "video/mp4": "mp4",
};

function renamed(name: string, type: string) {
  return `${name.replace(/\.[a-z0-9]{1,5}$/i, "")}.${EXTENSION[type]}`;
}

function hasTransparency(pixels: Uint8ClampedArray) {
  for (let i = 3; i < pixels.length; i += 4) {
    if (pixels[i]! < 255) return true;
  }
  return false;
}

async function optimizeImage(
  file: File,
  destination: UploadDestination,
): Promise<File> {
  const head = new Uint8Array(await file.slice(0, 64 * 1024).arrayBuffer());
  if (
    skipImage({
      type: file.type,
      size: file.size,
      animated: isAnimatedImage(head),
      destination,
    })
  ) {
    return file;
  }
  const bitmap = await createImageBitmap(file, {
    imageOrientation: "from-image",
  });
  const { width, height } = fitWithin(
    bitmap.width,
    bitmap.height,
    MAX_IMAGE_SIDE,
  );
  const canvas = new OffscreenCanvas(width, height);
  const ctx = canvas.getContext("2d");
  if (!ctx) return file;
  ctx.imageSmoothingQuality = "high";
  ctx.drawImage(bitmap, 0, 0, width, height);
  bitmap.close();
  const hasAlpha =
    file.type !== "image/jpeg" &&
    hasTransparency(ctx.getImageData(0, 0, width, height).data);
  const encode = (type: string) =>
    canvas.convertToBlob({
      type,
      quality: type === "image/webp" ? WEBP_QUALITY : JPEG_QUALITY,
    });
  let type = imageOutputType(destination, hasAlpha);
  let blob = await encode(type);
  // A browser that cannot encode WebP (older Safari) hands back a PNG.
  if (blob.type !== type) {
    type = imageOutputType("vtex", hasAlpha);
    blob = await encode(type);
  }
  return keepEncoded({
    originalType: file.type,
    originalSize: file.size,
    encodedSize: blob.size,
    destination,
  })
    ? new File([blob], renamed(file.name, type), { type })
    : file;
}

/**
 * The transcoded video, or the original when this browser has no H.264
 * WebCodecs encoder (Firefox on some systems), when a track could not be
 * carried over, or when the result is not clearly smaller (to VTEX, a video
 * that was not MP4 keeps the MP4 anyway). `stop` cancels it.
 */
async function optimizeVideo(
  file: File,
  destination: UploadDestination,
  onProgress: (progress: number) => void,
  stop: AbortSignal,
): Promise<File> {
  if (typeof VideoEncoder === "undefined") return file;
  const mb = await import("mediabunny");
  const input = new mb.Input({
    source: new mb.BlobSource(file),
    formats: mb.ALL_FORMATS,
  });
  try {
    const track = await input.getPrimaryVideoTrack();
    if (!track) return file;
    const { width, height } = fitWithin(
      track.displayWidth,
      track.displayHeight,
      MAX_VIDEO_SIDE,
      true,
    );
    if (!(await mb.canEncodeVideo("avc", { width, height }))) return file;
    const output = new mb.Output({
      format: new mb.Mp4OutputFormat({ fastStart: "in-memory" }),
      target: new mb.BufferTarget(),
    });
    const conversion = await mb.Conversion.init({
      input,
      output,
      video: {
        width,
        height,
        fit: "contain",
        codec: "avc",
        quality: new mb.Quality({ bitrate: videoBitrate(width, height) }),
        forceTranscode: true,
      },
      audio: { codec: "aac" },
      showWarnings: false,
    });
    // Never ship a video that lost its picture or its sound on the way.
    const lostMedia = conversion.discardedTracks.some(
      ({ track }) => track.isVideoTrack() || track.isAudioTrack(),
    );
    if (!conversion.isValid || lostMedia || stop.aborted) return file;
    stop.addEventListener("abort", () => void conversion.cancel(), {
      once: true,
    });
    conversion.onProgress = (progress) => {
      if (!stop.aborted) onProgress(progress);
    };
    await conversion.execute();
    const bytes = output.target.buffer;
    // Extension point (WebM sibling): a second Output with WebmOutputFormat
    // would be encoded here and uploaded next to this MP4, never instead of
    // it. Its <source> must declare codecs in `type` (e.g.
    // `video/webm; codecs="vp09.00.30.08"`), the H.264 MP4 must be the last
    // <source>, and an AV1 WebM must never be a bare `video/webm` first
    // source: iOS 26.4/26.5 picks it, stalls at readyState 1 and never falls
    // back to the MP4.
    const mustConvert = destination === "vtex" && file.type !== "video/mp4";
    return bytes && (mustConvert || worthKeeping(file.size, bytes.byteLength))
      ? new File([bytes], renamed(file.name, "video/mp4"), {
          type: "video/mp4",
        })
      : file;
  } finally {
    input.dispose();
  }
}

const IMAGE_TIMEOUT_MS = 15_000;
const VIDEO_TIMEOUT_MS = 120_000;

/** The file to upload in place of `file`; the original on any failure or timeout. */
export async function optimizeUpload(
  file: File,
  destination: UploadDestination,
  onVideoProgress: (progress: number) => void,
  timeoutMs?: number,
): Promise<File> {
  const isImage = file.type.startsWith("image/");
  // To a bucket, WebM is uploaded as picked: re-encoding it to MP4 would
  // change its format. VTEX takes only MP4, so there it is converted.
  const isVideo =
    file.type.startsWith("video/") &&
    (destination === "vtex" || file.type !== "video/webm");
  if (!isImage && !isVideo) return file;
  const stop = new AbortController();
  try {
    return await Promise.race([
      isImage
        ? optimizeImage(file, destination)
        : optimizeVideo(file, destination, onVideoProgress, stop.signal),
      sleep(timeoutMs ?? (isImage ? IMAGE_TIMEOUT_MS : VIDEO_TIMEOUT_MS), {
        signal: stop.signal,
      }).then(() => {
        throw new Error("timed out");
      }),
    ]);
  } catch (err) {
    console.warn("Upload optimization skipped:", err);
    return file;
  } finally {
    // Ends the timer, or a conversion still running after the timeout.
    stop.abort();
  }
}
