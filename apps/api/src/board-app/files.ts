/**
 * The files of a card, for a page without a session: an address for each
 * stored image that a person was just given in a card, and a link for each
 * file they attach. Both are signed, name one file and expire.
 */
import {
  EDITOR_IMAGE_TYPES,
  EDITOR_UPLOAD_VOLUME,
  maxEditorUploadMb,
  newEditorUpload,
  storedFileOf,
} from "@decocms/shared/editor-uploads";
import type {
  BoardAppImages,
  BoardAppUpload,
} from "@decocms/shared/task-board-app";
import { getBaseUrl } from "@/core/server-constants";
import {
  getUserId,
  requireOrganization,
  type StudioContext,
} from "@/core/studio-context";
import { mintOrgFsImageToken } from "@/file-storage/image-grant";
import { isValidVolume, normalizeFsPath } from "@/file-storage/org-fs-path";
import { canReadPersonal } from "@/file-storage/personal-home";
import { isPublicVolume } from "@/file-storage/public-sets";
import { mintOrgFsUploadToken } from "@/file-storage/upload-grant";
import { detectContentType } from "@/object-storage/key-utils";
import { requireOrgFsWrite } from "@/tools/object-storage/schema";

const UPLOAD_LINK_MS = 5 * 60_000;
/** An image keeps its address for this long, and the address works for as long
 *  again: a card is read many times while it is open. */
const IMAGE_WINDOW_MS = 10 * 60_000;

/** What the page loads from Studio, it loads from here. */
export const studioOrigin = () => new URL(getBaseUrl()).origin;

const BOARD_MARKDOWN_TOOL = /^TASK_BOARD_(ITEM|COMMENT)_(LIST|CREATE|UPDATE)$/;

/** The descriptions and comments in the answer of one of the board's tools. */
export function markdownOf(
  tool: string,
  answer: Record<string, unknown>,
): string[] {
  if (!BOARD_MARKDOWN_TOOL.test(tool)) return [];
  const { items, item, comments, comment } = answer as {
    items?: { description: string | null }[];
    item?: { description: string | null };
    comments?: { body: string }[];
    comment?: { body: string };
  };
  return [
    ...[...(items ?? []), item].map((card) => card?.description),
    ...[...(comments ?? []), comment].map((written) => written?.body),
  ].filter((text) => typeof text === "string");
}

const ADDRESS = /(?:https?:\/\/[^\s/)]+)?\/api\/[^\s)]+/g;

/** Addresses for the stored images that `markdown` refers to. */
export function linkImages(
  ctx: StudioContext,
  markdown: string[],
): Promise<BoardAppImages> {
  const { slug } = requireOrganization(ctx);
  const files = markdown
    .flatMap((text) => text.match(ADDRESS) ?? [])
    .flatMap((address) => {
      const file = storedFileOf(address, studioOrigin());
      return file && file.org === slug ? [file] : [];
    });
  return linkFiles(ctx, files);
}

/** Only for raster images, and for what the person may read in Studio. */
async function linkFiles(
  ctx: StudioContext,
  files: { volume: string; path: string }[],
): Promise<BoardAppImages> {
  const { id: organizationId } = requireOrganization(ctx);
  const userId = getUserId(ctx) ?? "";
  const images = files.filter(
    ({ volume, path }) =>
      EDITOR_IMAGE_TYPES.includes(detectContentType(path)) &&
      isValidVolume(volume) &&
      !isPublicVolume(volume) &&
      path === normalizeFsPath(path) &&
      canReadPersonal(volume, path, userId),
  );
  if (images.length === 0 || !(await ctx.access.can("ORG_FS_READ"))) return {};
  const expiresAt =
    (Math.floor(Date.now() / IMAGE_WINDOW_MS) + 2) * IMAGE_WINDOW_MS;
  return Object.fromEntries(
    images.map(({ volume, path }) => [
      `${volume}/${path}`,
      fileLink(
        ctx,
        volume,
        "image",
        mintOrgFsImageToken({
          organizationId,
          volume,
          path,
          expiresAt,
        }),
      ),
    ]),
  );
}

/** A link that stores one new attachment, at a path that this server picks. */
export async function linkUpload(
  ctx: StudioContext,
  file: { name: string; type: string },
): Promise<BoardAppUpload> {
  const { dir, name } = newEditorUpload(file);
  const { organizationId, userId, volume, path } = await requireOrgFsWrite(
    ctx,
    { volume: EDITOR_UPLOAD_VOLUME, path: `${dir}/${name}` },
  );
  const token = mintOrgFsUploadToken({
    organizationId,
    volume,
    path,
    userId,
    maxBytes: maxEditorUploadMb(file.type) * 1024 * 1024,
    typeFrom: "name",
    expiresAt: Date.now() + UPLOAD_LINK_MS,
  });
  return {
    uploadUrl: fileLink(ctx, volume, "upload", token),
    path,
    images: await linkFiles(ctx, [{ volume, path }]),
  };
}

function fileLink(
  ctx: StudioContext,
  volume: string,
  route: "image" | "upload",
  token: string,
): string {
  const org = encodeURIComponent(requireOrganization(ctx).slug ?? "");
  return `${studioOrigin()}/api/${org}/fs/${volume}/${route}/${token}`;
}
