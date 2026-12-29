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
  /**
   * Every organization member holds it (basic usage, like `CMS_READ` /
   * `CMS_WRITE`), and a custom role cannot take it away. Otherwise only roles
   * grant it: owners and admins always (the admin bypass), custom roles when
   * they list it.
   */
  memberDefault: boolean;
}

export interface AppManifest {
  /** The path segment of the token route: `/api/_apps/<id>/token`. */
  id: string;
  /** The token's `aud`. Distinct per app, never Studio's own base URL. */
  audience: string;
  permissions: readonly AppPermission[];
  /**
   * Its tokens name one site and carry that site's `analyticsSiteId`, proven
   * to be the project's (`apps/api/src/analytics/site-id.ts`).
   */
  analyticsSiteId?: true;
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
      memberDefault: true,
      description: "Open a site: drafts list, releases, settings.",
      cms: "read",
    },
    {
      id: EDITOR_PERMISSIONS.draftWrite,
      memberDefault: true,
      description: "Create, edit, rename and discard drafts.",
      cms: "write",
    },
    {
      id: EDITOR_PERMISSIONS.sitePublish,
      memberDefault: false,
      description: "Publish a draft to the live site.",
      cms: "write",
    },
    {
      id: EDITOR_PERMISSIONS.releaseRollback,
      memberDefault: false,
      description: "Roll the live site back to an earlier release.",
      cms: "write",
    },
    {
      id: EDITOR_PERMISSIONS.settingsWrite,
      memberDefault: false,
      description: "Change the site's editor settings (preview address).",
      cms: "write",
    },
  ],
};

export const PLP_PERMISSIONS = {
  read: "plp:read",
  operate: "plp:operate",
} as const;

/**
 * PLP optimizer (decocms/plp-optimizer): ranks a storefront's product listing
 * pages and runs A/B tests on them. A proxy token names every site the caller
 * can read in the org (up to 100), each with its own `perms`. The instance
 * must verify `aud` ("deco:plp"), `typ` ("at+jwt"), `iss` and `org.id`, then
 * use only `sites[<its own site slug>].perms` and ignore other sites.
 */
export const PLP_APP: AppManifest = {
  id: "plp",
  audience: "deco:plp",
  permissions: [
    {
      id: PLP_PERMISSIONS.read,
      memberDefault: true,
      description: "See the dashboard, tests, predictions and reports.",
      cms: "read",
    },
    {
      id: PLP_PERMISSIONS.operate,
      memberDefault: false,
      description:
        "Change the live store: apply rankings, start or stop tests, change settings.",
      cms: "write",
    },
  ],
};

export const PRODUCT_MATCH_PERMISSIONS = {
  read: "product-match:read",
  operate: "product-match:operate",
} as const;

/**
 * Product Match (decocms/product-match): similar-products shelves for a
 * store's product pages. One instance serves many stores (tenants); the
 * token's organization picks which ones the caller sees.
 */
export const PRODUCT_MATCH_APP: AppManifest = {
  id: "product-match",
  audience: "deco:product-match",
  permissions: [
    {
      id: PRODUCT_MATCH_PERMISSIONS.read,
      memberDefault: true,
      description: "See the stores' shelves, similars, runs and rules.",
      cms: "read",
    },
    {
      id: PRODUCT_MATCH_PERMISSIONS.operate,
      memberDefault: false,
      description:
        "Change the live shelves: publish rules, run the pipeline, change a store's settings.",
      cms: "write",
    },
  ],
};

export const ANALYTICS_PERMISSIONS = {
  settingsRead: "analytics:settings.read",
  settingsWrite: "analytics:settings.write",
} as const;

/**
 * Deco Analytics' admin API (decocms/analytics): which hosts may send a
 * site's browser data. The API picks the site by `analyticsSiteId`: the
 * site's slug, or its older id. `settingsWrite` also gates creating a key pair, and so the browser key.
 * It doesn't gate the private key alone: `CMS_SITE_TOKEN_ISSUE` still issues
 * one, and every member holds it.
 */
export const ANALYTICS_APP: AppManifest = {
  id: "analytics",
  audience: "deco:analytics",
  analyticsSiteId: true,
  permissions: [
    {
      id: ANALYTICS_PERMISSIONS.settingsRead,
      memberDefault: true,
      description: "See a site's allowed and refused hosts.",
      cms: "read",
    },
    {
      id: ANALYTICS_PERMISSIONS.settingsWrite,
      memberDefault: false,
      description: "Change a site's allowed hosts and create its key pairs.",
      cms: "write",
    },
  ],
};

const CATALOG: ReadonlyMap<string, AppManifest> = new Map([
  [EDITOR_APP.id, EDITOR_APP],
  [PLP_APP.id, PLP_APP],
  [PRODUCT_MATCH_APP.id, PRODUCT_MATCH_APP],
  [ANALYTICS_APP.id, ANALYTICS_APP],
]);

/** The manifest of a first-party app, or null for any other id. */
export function appManifest(id: string): AppManifest | null {
  return CATALOG.get(id) ?? null;
}

/**
 * Permissions every organization member holds (basic usage), as today's
 * `CMS_READ` / `CMS_WRITE`: reading a site and writing drafts. Publishing,
 * rolling back and changing settings come from the role (owners and admins
 * by default; Gimenes, 2026-12-05). An API key holds only what its own
 * allowlist lists.
 */
export const APP_DEFAULT_MEMBER_PERMISSIONS: readonly string[] = [
  ...CATALOG.values(),
].flatMap((app) =>
  app.permissions.filter((p) => p.memberDefault).map((p) => p.id),
);
