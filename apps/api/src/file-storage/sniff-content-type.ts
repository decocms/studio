/**
 * The media type of an upload, read from its bytes rather than trusted from the
 * client's `Content-Type` header, and the extension its object key ends with.
 *
 * Both matter downstream: the asset host serves an object with the type it was
 * stored with, and the site image optimizer infers the format from the key's
 * extension. An SVG stored as `application/octet-stream` under a key with no
 * extension renders nowhere — the raw URL downloads, and the optimizer answers
 * 415 because it cannot tell what it is.
 */

/**
 * How many leading bytes {@link sniffContentType} reads. Enough for every
 * binary signature and for the prologue (XML declaration, comments, doctype)
 * an editor writes before an SVG's root element.
 */
export const SNIFF_BYTES = 8 * 1024;

/** Canonical extension per sniffable type, then the others it accepts. */
const EXTENSIONS: Record<string, readonly string[]> = {
  "image/png": ["png"],
  "image/jpeg": ["jpg", "jpeg", "jpe", "jfif"],
  "image/gif": ["gif"],
  "image/webp": ["webp"],
  "image/avif": ["avif"],
  "image/svg+xml": ["svg"],
  "video/mp4": ["mp4", "m4v"],
  "video/webm": ["webm"],
  "video/quicktime": ["mov"],
  "application/pdf": ["pdf"],
  "font/woff": ["woff"],
  "font/woff2": ["woff2"],
  // Types the bytes cannot prove, keyed so a missing extension is still added.
  "audio/mpeg": ["mp3"],
  "audio/wav": ["wav"],
  "audio/ogg": ["ogg", "oga"],
  "application/json": ["json"],
  "application/zip": ["zip"],
  "text/plain": ["txt"],
  "text/csv": ["csv"],
  "text/markdown": ["md", "markdown"],
  "font/ttf": ["ttf"],
  "font/otf": ["otf"],
};

/**
 * Image types an upload may only claim when its bytes agree. A client that
 * labels an HTML page `image/svg+xml` must not get it published as one.
 */
const VERIFIED_IMAGE_TYPES = new Set([
  "image/png",
  "image/jpeg",
  "image/gif",
  "image/webp",
  "image/avif",
  "image/svg+xml",
]);

function startsWith(bytes: Uint8Array, sig: number[], offset = 0): boolean {
  if (bytes.length < offset + sig.length) return false;
  return sig.every((b, i) => bytes[offset + i] === b);
}

function ascii(bytes: Uint8Array, from: number, to: number): string {
  return String.fromCharCode(...bytes.subarray(from, to));
}

/** ISO-BMFF (`ftyp`) brands: AVIF, MP4, QuickTime. */
function sniffFtyp(bytes: Uint8Array): string | null {
  if (bytes.length < 12 || ascii(bytes, 4, 8) !== "ftyp") return null;
  const boxSize =
    ((bytes[0]! << 24) | (bytes[1]! << 16) | (bytes[2]! << 8) | bytes[3]!) >>>
    0;
  const end = Math.min(bytes.length, Math.max(16, boxSize));
  const brands = [ascii(bytes, 8, 12)];
  for (let i = 16; i + 4 <= end; i += 4) brands.push(ascii(bytes, i, i + 4));
  if (brands.some((b) => b === "avif" || b === "avis")) return "image/avif";
  if (brands[0] === "qt  ") return "video/quicktime";
  return "video/mp4";
}

/**
 * True when the text's first element is `<svg`, after an optional BOM, XML
 * declaration, processing instructions, comments and doctype. Anything else
 * first — an `<html>`, a `<script>` — is not an SVG document.
 */
function looksLikeSvg(bytes: Uint8Array): boolean {
  const text = new TextDecoder("utf-8").decode(bytes);
  // Invalid UTF-8 is binary. The window may cut a multi-byte character at its
  // end, so the last few decoded characters are let off.
  if (text.slice(0, -3).includes("\uFFFD")) return false;
  let rest = text.replace(/^\uFEFF/, "");
  for (;;) {
    rest = rest.trimStart();
    if (rest.startsWith("<?")) {
      const end = rest.indexOf("?>");
      if (end < 0) return false;
      rest = rest.slice(end + 2);
    } else if (rest.startsWith("<!--")) {
      const end = rest.indexOf("-->");
      if (end < 0) return false;
      rest = rest.slice(end + 3);
    } else if (/^<!doctype\s/i.test(rest)) {
      // A doctype may carry an internal subset in brackets.
      const bracket = rest.indexOf("[");
      const close = rest.indexOf(">");
      if (close < 0) return false;
      if (bracket >= 0 && bracket < close) {
        const end = rest.indexOf("]>", bracket);
        if (end < 0) return false;
        rest = rest.slice(end + 2);
      } else {
        rest = rest.slice(close + 1);
      }
    } else {
      return /^<svg[\s>/]/i.test(rest) || /^<[a-z0-9_-]+:svg[\s>/]/i.test(rest);
    }
  }
}

/**
 * The media type the leading bytes prove, or `null` when they prove none
 * (plain text, CSV, JSON and audio carry no reliable signature).
 */
export function sniffContentType(head: Uint8Array): string | null {
  if (startsWith(head, [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])) {
    return "image/png";
  }
  if (startsWith(head, [0xff, 0xd8, 0xff])) return "image/jpeg";
  if (
    startsWith(head, [0x47, 0x49, 0x46, 0x38, 0x37, 0x61]) ||
    startsWith(head, [0x47, 0x49, 0x46, 0x38, 0x39, 0x61])
  ) {
    return "image/gif";
  }
  if (
    startsWith(head, [0x52, 0x49, 0x46, 0x46]) &&
    startsWith(head, [0x57, 0x45, 0x42, 0x50], 8)
  ) {
    return "image/webp";
  }
  const ftyp = sniffFtyp(head);
  if (ftyp) return ftyp;
  if (startsWith(head, [0x1a, 0x45, 0xdf, 0xa3])) return "video/webm";
  if (startsWith(head, [0x25, 0x50, 0x44, 0x46, 0x2d])) {
    return "application/pdf";
  }
  if (startsWith(head, [0x77, 0x4f, 0x46, 0x46])) return "font/woff";
  if (startsWith(head, [0x77, 0x4f, 0x46, 0x32])) return "font/woff2";
  if (looksLikeSvg(head)) return "image/svg+xml";
  return null;
}

function normalize(contentType: string): string {
  return contentType.split(";")[0]!.trim().toLowerCase();
}

/**
 * The type to store an upload with. What the bytes prove wins over the
 * header; a verified image type the bytes do not back is refused (`null`), and
 * anything else unprovable keeps the client's header.
 */
export function resolveContentType(
  declared: string,
  head: Uint8Array,
): string | null {
  const sniffed = sniffContentType(head);
  if (sniffed) return sniffed;
  const claimed = normalize(declared);
  if (VERIFIED_IMAGE_TYPES.has(claimed)) return null;
  return claimed;
}

/** The lowercased extension of a filename's last segment, or "". */
export function extensionOf(filename: string): string {
  const name = filename.split("/").pop() ?? "";
  const dot = name.lastIndexOf(".");
  return dot > 0 ? name.slice(dot + 1).toLowerCase() : "";
}

/**
 * The filename the object key is built from: the original name when its
 * extension matches the stored type, otherwise with that type's canonical
 * extension in place of (or added to) whatever it had. A type with no known
 * extension leaves the name alone.
 */
export function filenameWithExtension(
  filename: string,
  contentType: string,
): string {
  const allowed = EXTENSIONS[normalize(contentType)];
  if (!allowed) return filename;
  const ext = extensionOf(filename);
  if (allowed.includes(ext)) return filename;
  const base =
    ext && /^[a-z0-9]{1,10}$/.test(ext)
      ? filename.slice(0, filename.length - ext.length - 1)
      : filename;
  return `${base || "file"}.${allowed[0]}`;
}

/**
 * Reads at least `bytes` (whole chunks) from the front of a stream without
 * consuming it: the returned stream replays that head before the rest.
 */
export async function peekStream(
  stream: ReadableStream<Uint8Array>,
  bytes: number = SNIFF_BYTES,
): Promise<{ head: Uint8Array; stream: ReadableStream<Uint8Array> }> {
  const reader = stream.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  let done = false;
  while (total < bytes) {
    const next = await reader.read();
    if (next.done) {
      done = true;
      break;
    }
    chunks.push(next.value);
    total += next.value.byteLength;
  }
  const joined = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    joined.set(chunk, offset);
    offset += chunk.byteLength;
  }
  const replay = new ReadableStream<Uint8Array>({
    start(controller) {
      if (total > 0) controller.enqueue(joined);
      if (done) controller.close();
    },
    async pull(controller) {
      try {
        const next = await reader.read();
        if (next.done) controller.close();
        else controller.enqueue(next.value);
      } catch (err) {
        controller.error(err);
      }
    },
    cancel(reason) {
      return reader.cancel(reason);
    },
  });
  return { head: joined, stream: replay };
}
