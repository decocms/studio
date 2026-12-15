/**
 * Builds the org-fs payload Studio posts to a sandbox daemon. The daemon
 * validates and relays this shape to its mounter sidecar.
 *
 * The mounted set is hardcoded for now (per the team decision); later this
 * becomes per-agent configurable. Three volumes (org skills are deliberately
 * NOT a cloud volume — skills belong in versioned repos, surfaced through
 * the read-only public sets):
 *   - `home`    → mounted at `/app/org/home` (visible, editable):
 *     the org's shared home folder, free-form — members and agents organize
 *     it with whatever subfolders they want, and knowledge accumulates
 *     across every run (no per-thread scoping). Both the volume NAME and the
 *     mount path are the fixed `home`, so `/app/org/home/` is a stable path that
 *     prompts, skills, and code can hardcode. The Library shows the org's
 *     slug as this folder's display label (see `homeDisplayName`).
 *   - `outputs` → mounted at `/app/org/.outputs` (hidden); the daemon
 *     repoints a per-run symlink `/app/org/output → .outputs/<threadId>`
 *     so the agent sees a bare `output/` that is, externally, that thread's
 *     subtree of the org-wide `outputs` volume (the share-files-back flow).
 *   - `uploads` → mounted at `/app/org/.uploads` (hidden); same per-run
 *     symlink trick (`/app/org/upload → .uploads/<threadId>`) in the inbound
 *     direction — chat attachments the studio writes to the thread's uploads
 *     folder appear in the sandbox with no copy step.
 */

import {
  HOME_MOUNT_PATH,
  SANDBOX_ORG_ROOT,
} from "@decocms/shared/organization/home-mount";
import {
  RUN_SCOPE_METADATA_FIELD,
  mintRunScopeGrant,
} from "../../core/run-scope";
import { mintSignedGrant } from "../../core/signed-grant";
import type { OrgRepoSyncStorage } from "../../storage/org-repo-syncs";
import { validateSyncVolumeName } from "../org-repo-sync";
import {
  getPublicSets,
  isPublicVolume,
  publicVolumeForSet,
} from "../public-sets";

/** Shape the daemon relays to the sidecar (mirrors OrgFsMountConfig). */
interface OrgFsProvisionConfig {
  baseUrl: string;
  orgSlug: string;
  token: string;
  mounts: { volume: string; path: string; readonly?: boolean }[];
}

/** Hidden mount points for the per-thread volumes; the per-run `output` /
 *  `upload` symlinks (daemon-side) point into these. Kept distinct from
 *  `skills` so a stray symlink never collides with a real volume mount. */
const ORG_FS_OUTPUTS_MOUNT_PATH = ".outputs";
const ORG_FS_UPLOADS_MOUNT_PATH = ".uploads";

const DEFAULT_MOUNTS: ReadonlyArray<{ volume: string; path: string }> = [
  { volume: "outputs", path: ORG_FS_OUTPUTS_MOUNT_PATH },
  { volume: "uploads", path: ORG_FS_UPLOADS_MOUNT_PATH },
];

/**
 * The sandbox path an org-fs (volume, path) is reachable at inside a run —
 * the inverse of the mount table above. Lets server-side code (e.g. the agent
 * knowledge block) tell the agent exactly where to read an attached file.
 * Slug-independent: the home volume always mounts at the fixed
 * `/app/org/home`. `path` "" returns the volume's mount root.
 */
export function orgFsSandboxPath(volume: string, path: string): string {
  let mount: string;
  if (volume === "home") mount = HOME_MOUNT_PATH;
  else if (volume === "outputs") mount = ORG_FS_OUTPUTS_MOUNT_PATH;
  else if (volume === "uploads") mount = ORG_FS_UPLOADS_MOUNT_PATH;
  else if (isPublicVolume(volume)) {
    mount = `public/${volume.slice("public-".length)}`;
  } else mount = volume;
  const base = `${SANDBOX_ORG_ROOT}/${mount}`;
  return path ? `${base}/${path}` : base;
}

export function buildOrgFsConfig(opts: {
  baseUrl: string;
  orgSlug: string;
  token: string;
  /** Public skill sets to mount readonly at `/app/org/public/<set>`. */
  publicSets?: string[];
  /** Org repo-sync volumes to mount readonly at `/app/org/<volume>`. */
  syncedVolumes?: string[];
}): OrgFsProvisionConfig {
  return {
    baseUrl: opts.baseUrl.replace(/\/+$/, ""),
    orgSlug: opts.orgSlug,
    token: opts.token,
    mounts: [
      // The org's home folder mounts at the fixed `/app/org/home` (hardcodable path).
      { volume: "home", path: HOME_MOUNT_PATH },
      ...DEFAULT_MOUNTS.map((m) => ({ ...m })),
      ...(opts.publicSets ?? []).map((set) => ({
        volume: publicVolumeForSet(set),
        path: `public/${set}`,
        readonly: true,
      })),
      // Repo syncs are validated at create time (validateSyncVolumeName); the
      // filter is belt-and-suspenders so a bad row can't shadow a fixed mount.
      ...(opts.syncedVolumes ?? [])
        .filter((v) => validateSyncVolumeName(v) === null)
        .map((volume) => ({ volume, path: volume, readonly: true })),
    ],
  };
}

/** API-key lifetime for the org-fs token relayed to a sandbox.
 *  Sandboxes are ephemeral and re-provisioned (re-minting) on restart, so a
 *  generous fixed TTL is fine for now; tie to the sandbox lifecycle later. */
const ORG_FS_KEY_TTL_SECONDS = 60 * 60 * 24 * 7;
export const ORG_FS_KEY_TTL_MS = ORG_FS_KEY_TTL_SECONDS * 1000;

/** A conversation-scoped run's conversations and thread, which its sandbox's mount is narrowed to. */
export interface OrgFsRunScope {
  conversations: { connectionId: string; conversationId: string }[];
  threadId: string;
}

/**
 * The org-fs key's metadata. A scoped run's key carries the same signed
 * `runScope` and thread grant a run key does, so the fs routes narrow the
 * mount exactly as they narrow the run's own calls (`run-fs-scope.ts`).
 */
export function orgFsKeyMetadata(
  organization: { id: string; slug: string },
  runScope: OrgFsRunScope | undefined,
  now: number = Date.now(),
): Record<string, unknown> {
  const metadata: Record<string, unknown> = { organization };
  if (!runScope) return metadata;
  const expiresAt = now + ORG_FS_KEY_TTL_MS;
  metadata[RUN_SCOPE_METADATA_FIELD] = mintRunScopeGrant(
    { conversations: runScope.conversations, canSend: false },
    organization.id,
    expiresAt,
  );
  metadata.threadGrant = mintSignedGrant({
    threadId: runScope.threadId,
    organizationId: organization.id,
    expiresAt,
  });
  return metadata;
}

/**
 * Mint an org-fs API key for the caller and return the JSON config the daemon
 * relays to its sidecar — or `undefined` if minting fails (mounting is then
 * skipped; never breaks sandbox provisioning). Used by both hosted
 * sandbox-ensure paths (SANDBOX_START + dispatch).
 */
export async function mintOrgFsConfigJson(
  ctx: {
    boundAuth: {
      apiKey: {
        create(data: {
          name: string;
          permissions?: Record<string, string[]>;
          expiresIn?: number;
          metadata?: Record<string, unknown>;
        }): Promise<{ key: string }>;
      };
    };
    storage: {
      orgRepoSyncs: Pick<OrgRepoSyncStorage, "listEnabledVolumes">;
    };
  },
  opts: {
    orgSlug: string;
    orgId: string;
    baseUrl: string;
    runScope?: OrgFsRunScope;
  },
): Promise<string | undefined> {
  try {
    const apiKey = await ctx.boundAuth.apiKey.create({
      name: `orgfs-${opts.orgSlug}`,
      // This credential is baked into the sandbox mount and may be read by
      // every collaborator in a shared hosted workspace. Keep it restricted
      // to the two org-fs operations instead of carrying the creator's full
      // management permissions.
      permissions: { self: ["ORG_FS_READ", "ORG_FS_WRITE"] },
      expiresIn: ORG_FS_KEY_TTL_SECONDS,
      metadata: orgFsKeyMetadata(
        { id: opts.orgId, slug: opts.orgSlug },
        opts.runScope,
      ),
    });
    // Config is baked at sandbox boot: a repo sync added mid-session mounts on
    // the next sandbox start (content of already-mounted volumes stays live
    // via the change feed).
    const syncedVolumes = await ctx.storage.orgRepoSyncs
      .listEnabledVolumes(opts.orgId)
      .catch(() => [] as string[]);
    return JSON.stringify(
      buildOrgFsConfig({
        baseUrl: opts.baseUrl,
        orgSlug: opts.orgSlug,
        token: apiKey.key,
        publicSets: getPublicSets().map((s) => s.set),
        syncedVolumes,
      }),
    );
  } catch (err) {
    console.warn(
      "[org-fs] token mint failed; mounts disabled for this sandbox",
      err,
    );
    return undefined;
  }
}
