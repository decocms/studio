import { HTTPException } from "hono/http-exception";
import { getUserId, type StudioContext } from "@/core/studio-context";
import { parseOrgFsKey } from "@/file-storage/org-fs-path";
import {
  canReadPersonal,
  canWritePersonal,
} from "@/file-storage/personal-home";

/**
 * Whether the caller may open a storage key. One in `home/users/<id>/` is only
 * that member's, as on the `/api/:org/fs` routes. `key` is the one the storage
 * gets.
 */
export function hasKeyAccess(
  ctx: StudioContext,
  key: string,
  mode: "read" | "write",
): boolean {
  const file = parseOrgFsKey(key);
  const allowed = mode === "read" ? canReadPersonal : canWritePersonal;
  return !file || allowed(file.volume, file.path, getUserId(ctx) ?? "");
}

/** Refuses a key the caller may not open, as those routes refuse the path. */
export function requireKeyAccess(
  ctx: StudioContext,
  key: string,
  mode: "read" | "write",
): void {
  if (!hasKeyAccess(ctx, key, mode)) {
    throw new HTTPException(403, {
      message: "This folder belongs to another member",
    });
  }
}
