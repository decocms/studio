/**
 * A short-lived grant to write one org-filesystem file through Studio.
 *
 * `PUT_PRESIGNED_URL` hands one out for `_fs/` keys in place of an S3 URL:
 * bytes sent straight to S3 never pass through `OrgFs.write`, so the Library
 * index never learns the file exists. The grant is the whole authentication
 * of the upload route, so it names the org, the file and the member it was
 * minted for, expires, and is signed. A channel worker gets one per file of
 * a message (`routes/channels-events.ts`), written as a system actor.
 */

import z from "zod";
import { mintSignedGrant, readSignedGrant } from "@/core/signed-grant";

/** Matches the default `PUT_PRESIGNED_URL` lifetime; longer requests are cut to it. */
export const ORG_FS_UPLOAD_MAX_TTL_SEC = 3600;

const UploadGrantSchema = z.object({
  /** Keeps a grant of another type, signed with the same key, out of this route. */
  purpose: z.literal("org-fs-upload"),
  organizationId: z.string().min(1),
  volume: z.string().min(1),
  path: z.string().min(1),
  /** The member the file is written as, or a `system:` actor. */
  userId: z.string().min(1),
  /** A larger body is refused. */
  maxBytes: z.number().int().positive().optional(),
  /**
   * What decides the stored content type instead of the request's header:
   * the file's name, or the bytes, which must then be a raster image.
   */
  typeFrom: z.enum(["name", "image-bytes"]).optional(),
  /** Unix ms. */
  expiresAt: z.number(),
});

export type OrgFsUploadGrant = Omit<
  z.infer<typeof UploadGrantSchema>,
  "purpose"
>;

export function mintOrgFsUploadToken(grant: OrgFsUploadGrant): string {
  return mintSignedGrant({ purpose: "org-fs-upload", ...grant });
}

/** The grant, or null when the token is forged, malformed or expired. */
export function verifyOrgFsUploadToken(
  token: string,
  now: number = Date.now(),
): OrgFsUploadGrant | null {
  const parsed = UploadGrantSchema.safeParse(readSignedGrant(token));
  if (!parsed.success || parsed.data.expiresAt <= now) return null;
  const { purpose: _purpose, ...grant } = parsed.data;
  return grant;
}
