/**
 * An image for `send_message`, given as `image_url` (https, which Studio
 * downloads) and handed to the worker as the `image` (base64) + `mimetype`
 * it takes. The worker's own limits are the same: JPEG, PNG or WebP, 5 MB.
 * The bytes are never logged; arguments carry only the URL until this runs.
 */
import {
  createNoRedirectFetch,
  guardAgainstPrivateUrl,
  withTimeout,
} from "@/mcp-clients/url-security";
import { readCapped } from "../blog/product-photo";

export const IMAGE_MAX_BYTES = 5 * 1024 * 1024;
const IMAGE_TIMEOUT_MS = 20_000;
const IMAGE_TYPES = new Set(["image/jpeg", "image/png", "image/webp"]);

export interface ImageDeps {
  guard: (url: string) => Promise<string | null>;
  fetch: (url: string, init?: RequestInit) => Promise<Response>;
}

const defaultDeps: ImageDeps = {
  guard: guardAgainstPrivateUrl,
  fetch: createNoRedirectFetch(),
};

/** Downloads `url` as a worker `image` + `mimetype`, or throws a clear error. */
export async function downloadImage(
  url: string,
  deps: ImageDeps = defaultDeps,
): Promise<{ image: string; mimetype: string }> {
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    throw new Error("image_url must be a valid https URL.");
  }
  if (parsed.protocol !== "https:") {
    throw new Error("image_url must be an https URL.");
  }
  const blocked = await deps.guard(url);
  if (blocked) throw new Error(`image_url refused: ${blocked}`);

  let res: Response;
  try {
    res = await withTimeout(
      deps.fetch(url, { signal: AbortSignal.timeout(IMAGE_TIMEOUT_MS) }),
      IMAGE_TIMEOUT_MS,
      "The image download timed out.",
    );
  } catch (error) {
    throw new Error(
      error instanceof Error &&
        /timed out|Timeout/.test(error.message + error.name)
        ? "The image download timed out."
        : `Couldn't download image_url: ${error instanceof Error ? error.message : "failed"}`,
    );
  }
  if (!res.ok) {
    await res.body?.cancel().catch(() => {});
    throw new Error(`image_url answered HTTP ${res.status}.`);
  }
  const mimetype = (res.headers.get("content-type") ?? "")
    .split(";")[0]!
    .trim()
    .toLowerCase();
  if (!IMAGE_TYPES.has(mimetype)) {
    await res.body?.cancel().catch(() => {});
    throw new Error(
      `image_url is ${mimetype || "of unknown type"}: only JPEG, PNG or WebP can be sent.`,
    );
  }
  const bytes = await readCapped(res, IMAGE_MAX_BYTES);
  if (!bytes) throw new Error("image_url is larger than 5 MB.");
  return { image: Buffer.from(bytes).toString("base64"), mimetype };
}

/**
 * `send_message` arguments with `image_url` replaced by the downloaded
 * `image` + `mimetype`. Giving both is refused; arguments without it, and
 * every other tool, pass through untouched.
 */
export async function withImageUrl(
  tool: string,
  args: Record<string, unknown>,
  deps?: ImageDeps,
): Promise<Record<string, unknown>> {
  if (tool !== "send_message" || args.image_url === undefined) return args;
  const { image_url, ...rest } = args;
  if (typeof image_url !== "string" || !image_url) {
    throw new Error("image_url must be an https URL.");
  }
  if (rest.image !== undefined) {
    throw new Error("Give image_url or image, not both.");
  }
  return { ...rest, ...(await downloadImage(image_url, deps)) };
}
