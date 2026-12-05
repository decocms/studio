/**
 * The permission catalog of first-party apps that take a Studio app token
 * (`apps/api/src/hosted/app-token.ts`): each app names its permissions, and a
 * token for that app carries the ones the caller holds, per site.
 *
 * Static for now. This map is the seam for a registration API: when a second
 * app arrives, `appManifest` reads registered manifests instead, and nothing
 * else changes. Rules for a manifest: permission ids are a contract (add
 * only; deprecate with a date), and only first-party apps are listed.
 */

/**
 * One permission of an app. `cms` names the CMS gate the permission rides on
 * (`CMS_READ` or `CMS_WRITE`, with the project scope, plan and blocked-org
 * verdicts of `resolveCmsAccess`): the permission is held only where that
 * gate allows AND the credential holds the permission itself.
 */
export interface AppPermission {
  id: string;
  description: string;
  cms: "read" | "write";
}

export interface AppManifest {
  /** The path segment of the token route: `/api/_apps/<id>/token`. */
  id: string;
  /** The token's `aud`. Distinct per app, never Studio's own base URL. */
  audience: string;
  permissions: readonly AppPermission[];
}

export const EDITOR_PERMISSIONS = {
  siteRead: "editor:site.read",
  draftWrite: "editor:draft.write",
  sitePublish: "editor:site.publish",
  releaseRollback: "editor:release.rollback",
  settingsWrite: "editor:settings.write",
} as const;

export type EditorPermission =
  (typeof EDITOR_PERMISSIONS)[keyof typeof EDITOR_PERMISSIONS];

/** deco Editor (editor.decocms.com): the console of v8 sites. */
export const EDITOR_APP: AppManifest = {
  id: "editor",
  audience: "deco:editor",
  permissions: [
    {
      id: EDITOR_PERMISSIONS.siteRead,
      description: "Open a site: drafts list, releases, settings.",
      cms: "read",
    },
    {
      id: EDITOR_PERMISSIONS.draftWrite,
      description: "Create, edit, rename and discard drafts.",
      cms: "write",
    },
    {
      id: EDITOR_PERMISSIONS.sitePublish,
      description: "Publish a draft to the live site.",
      cms: "write",
    },
    {
      id: EDITOR_PERMISSIONS.releaseRollback,
      description: "Roll the live site back to an earlier release.",
      cms: "write",
    },
    {
      id: EDITOR_PERMISSIONS.settingsWrite,
      description: "Change the site's editor settings (preview address).",
      cms: "write",
    },
  ],
};

const CATALOG: ReadonlyMap<string, AppManifest> = new Map([
  [EDITOR_APP.id, EDITOR_APP],
]);

/** The manifest of a first-party app, or null for any other id. */
export function appManifest(id: string): AppManifest | null {
  return CATALOG.get(id) ?? null;
}

/**
 * Permissions every organization member holds by default, as today's
 * `CMS_READ` / `CMS_WRITE` (basic usage). An API key holds only what its own
 * allowlist lists.
 */
export const APP_DEFAULT_MEMBER_PERMISSIONS: readonly string[] = [
  ...CATALOG.values(),
].flatMap((app) => app.permissions.map((p) => p.id));
