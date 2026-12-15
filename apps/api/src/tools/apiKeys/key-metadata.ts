import { API_KEY_MIN_EXPIRES_IN_SECONDS } from "@/auth/api-key-expiry";
import {
  checkApiKeyPermission,
  intersectPermissions,
} from "@/auth/api-key-permissions";
import { RUN_SCOPE_METADATA_FIELD } from "@/core/run-scope";
import type { StudioContext } from "@/core/studio-context";
import type { Permission } from "@/storage/types";

/**
 * Key metadata fields that narrow what a key may do. A key created by a key
 * carries its parent's, whatever the input says: without them the child would
 * be wider than the key that made it. A new narrowing field belongs here.
 */
export const INHERITED_KEY_METADATA_FIELDS = [
  "channelsScope",
  RUN_SCOPE_METADATA_FIELD,
] as const;

/** The narrowing fields `metadata` holds, to spread over a key's metadata. */
export function inheritedKeyMetadata(
  metadata: Record<string, unknown> | null | undefined,
): Record<string, unknown> {
  const inherited: Record<string, unknown> = {};
  for (const field of INHERITED_KEY_METADATA_FIELDS) {
    if (metadata?.[field] !== undefined) inherited[field] = metadata[field];
  }
  return inherited;
}

/** The API key a context acts as, when it is one. */
export interface ParentKey {
  permissions: Permission;
  metadata?: Record<string, unknown>;
  expiresAt?: Date;
}

/** The key `ctx` authorizes as, or null for any other principal. */
export function parentKeyOf(ctx: StudioContext): ParentKey | null {
  if (!ctx.boundAuth.isApiKeyPrincipal) return null;
  const expiresAt = ctx.auth.apiKey?.expiresAt ?? ctx.auth.credentialExpiresAt;
  return {
    // No allowlist grants nothing, as `checkApiKeyPermission` reads it.
    permissions: ctx.auth.permissions ?? {},
    metadata: ctx.auth.apiKey?.metadata,
    ...(expiresAt ? { expiresAt } : {}),
  };
}

export type ChildKey =
  | {
      permissions: Permission;
      expiresIn: number;
      /** The parent's narrowing fields, to spread last over the metadata. */
      metadata: Record<string, unknown>;
    }
  | { refused: string };

/**
 * A key minted for a principal that is itself a key: the calls both allow,
 * no longer lived than the parent and with its narrowing metadata. Without a
 * parent, `child` as asked. Refused when nothing is left, when the result
 * fails the subset check `API_KEY_CREATE` applies, or when the parent
 * expires before the shortest key Better Auth mints.
 */
export function childKeyUnder(
  parent: ParentKey | null,
  child: { permissions: Permission; expiresIn: number },
  now: number = Date.now(),
): ChildKey {
  if (!parent) return { ...child, metadata: {} };
  const permissions = intersectPermissions(
    parent.permissions,
    child.permissions,
  );
  if (Object.keys(permissions).length === 0) {
    return { refused: "the parent key allows none of its permissions" };
  }
  if (!checkApiKeyPermission(parent.permissions, permissions)) {
    return { refused: "its permissions exceed the parent key" };
  }
  let expiresIn = child.expiresIn;
  if (parent.expiresAt) {
    // A second short, so the time the mint itself takes can't carry the
    // child past the parent.
    const left = Math.floor((parent.expiresAt.getTime() - now) / 1000) - 1;
    // Better Auth refuses a shorter key; minting none beats failing the run.
    if (left < API_KEY_MIN_EXPIRES_IN_SECONDS) {
      return { refused: "the parent key expires too soon" };
    }
    expiresIn = Math.min(expiresIn, left);
  }
  return {
    permissions,
    expiresIn,
    metadata: inheritedKeyMetadata(parent.metadata),
  };
}
