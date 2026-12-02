/**
 * The setup token a channel connect flow carries between its calls. It names
 * the account being connected at the worker, so the browser never does: a
 * caller can only poll or finish the pairing that Studio started for them,
 * in the organization they started it in.
 */
import z from "zod";
import { mintSignedGrant, readSignedGrant } from "@/core/signed-grant";

/** Long enough to find the phone, type the code and pick groups. */
export const CONNECT_TTL_MS = 30 * 60 * 1000;

const ConnectGrantSchema = z.object({
  /** Keeps a grant of another type, signed with the same key, out of here. */
  purpose: z.literal("channels-connect"),
  organizationId: z.string().min(1),
  userId: z.string().min(1),
  source: z.string().min(1),
  /** The account's id at the worker: the connection's `external_id`. */
  account: z.string().min(1),
  /** What the person typed to start (a phone's digits, for WhatsApp). */
  handle: z.string().min(1),
  /** Unix ms. */
  expiresAt: z.number(),
});

export type ConnectGrant = Omit<z.infer<typeof ConnectGrantSchema>, "purpose">;

export function mintConnectToken(grant: ConnectGrant): string {
  return mintSignedGrant({ purpose: "channels-connect", ...grant });
}

/**
 * The grant, or null when the token is forged, malformed, expired, or was
 * minted for another organization or person.
 */
export function verifyConnectToken(
  token: string,
  caller: { organizationId: string; userId: string },
  now: number = Date.now(),
): ConnectGrant | null {
  const parsed = ConnectGrantSchema.safeParse(readSignedGrant(token));
  if (!parsed.success || parsed.data.expiresAt <= now) return null;
  const { purpose: _purpose, ...grant } = parsed.data;
  if (
    grant.organizationId !== caller.organizationId ||
    grant.userId !== caller.userId
  ) {
    return null;
  }
  return grant;
}
