/**
 * A short-lived grant to show one image of the org filesystem without a
 * session: the task board's MCP app (board-app/files.ts) is a page of another
 * origin, so its `<img>` has none. The grant is the whole authentication of
 * the image route, so it names the org and the file, expires, and is signed.
 */

import z from "zod";
import { mintSignedGrant, readSignedGrant } from "@/core/signed-grant";

const ImageGrantSchema = z.object({
  /** Keeps a grant of another type, signed with the same key, out of this route. */
  purpose: z.literal("org-fs-image"),
  organizationId: z.string().min(1),
  volume: z.string().min(1),
  path: z.string().min(1),
  /** Unix ms. */
  expiresAt: z.number(),
});

export type OrgFsImageGrant = Omit<z.infer<typeof ImageGrantSchema>, "purpose">;

export function mintOrgFsImageToken(grant: OrgFsImageGrant): string {
  return mintSignedGrant({ purpose: "org-fs-image", ...grant });
}

/** The grant, or null when the token is forged, malformed or expired. */
export function verifyOrgFsImageToken(
  token: string,
  now: number = Date.now(),
): OrgFsImageGrant | null {
  const parsed = ImageGrantSchema.safeParse(readSignedGrant(token));
  if (!parsed.success || parsed.data.expiresAt <= now) return null;
  const { purpose: _purpose, ...grant } = parsed.data;
  return grant;
}
