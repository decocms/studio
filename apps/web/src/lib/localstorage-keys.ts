import type { ProjectLocator } from "@/sdk";

/**
 * Known localStorage keys for the studio app.
 * When adding a new use of useLocalStorage, add the key to this object.
 * This is used to avoid inline key definitions and to ensure consistency.
 */
export const LOCALSTORAGE_KEYS = {
  chatSelectedImageModel: (locator: ProjectLocator) =>
    `studio:chat:selectedImageModel:${locator}`,
  chatSelectedWebSearchModel: (locator: ProjectLocator) =>
    `studio:chat:selectedWebSearchModel:${locator}`,
  chatSelectedDeepResearchModel: (locator: ProjectLocator) =>
    `studio:chat:selectedDeepResearchModel:${locator}`,
  chatSimpleModeTier: (locator: ProjectLocator) =>
    `studio:chat:simpleModeTier:${locator}`,
  chatAutosend: (locator: ProjectLocator | string, taskId: string) =>
    `studio:chat:autosend:${locator}:${taskId}`,
  chatThreadIntent: (locator: ProjectLocator | string, taskId: string) =>
    `studio:chat:threadIntent:${locator}:${taskId}`,
  homeTaskMode: (locator: ProjectLocator | string) =>
    `home-task-mode:${locator}`,
  chatDraft: (locator: ProjectLocator | string, taskKey: string) =>
    `studio:chat:draft:${locator}:${taskKey}`,
  /** One entry per locator holding that org's recently-viewed task PR cards. */
  taskBoardPrs: (locator: ProjectLocator) => `studio:task-board-prs:${locator}`,
  /** Whether the task feed shows agent-to-agent handoff and run posts. */
  taskFeedBehindTheScenes: () => `studio:task-feed:behind-the-scenes`,
  /** The assignee filter the org's task board opens on for this user. */
  taskBoardAssignee: (orgId: string, userId: string) =>
    `studio:task-board-assignee:${orgId}:${userId}`,
  /** Whether a site's pages refused to load in the heatmap's frame last time. */
  heatmapFrameRefused: (origin: string) =>
    `studio:heatmap:frame-refused:${origin}`,
  /** One entry per org holding the apps last opened in it — see
   *  `lib/recent-apps.ts`. */
  recentApps: (orgSlug: string) => `studio:recent-apps:${orgSlug}`,
  /** The projects last opened in the org, newest first — the rail's recents. */
  recentProjects: (orgSlug: string) => `studio:recent-projects:${orgSlug}`,
  /** Not scoped to an org — this is the list of orgs themselves. */
  recentOrgs: () => `studio:recent-orgs`,
  railOrgPrefs: () => `studio:rail-org-prefs`,
  sidePanelWidth: () => `studio:side-panel:width`,
  sidebarOpen: () => `studio:sidebar-open`,
  preferences: () => `studio:user:preferences`,
  lastOrgSlug: () => `studio:last-org-slug`,
  lastLocation: () => `studio:last-location`,
  connectionsTab: (org: string) => `studio:connections:tab:${org}`,
  /** Plan's setup stops asking for the site's repository: someone skipped
   *  it, or picked one, which the next run reads. */
  planRepoNeedDismissed: (orgId: string) =>
    `studio:plan:repo-need-dismissed:${orgId}`,
  taskLastViewed: (locator: ProjectLocator) =>
    `studio:chat:task-last-viewed:${locator}`,
  /** Whether a sidebar project section (`folderId`, or "loose") is unfolded. */
  sidebarSectionOpen: (locator: ProjectLocator, folderId: string) =>
    `studio:sidebar:section-open:${locator}:${folderId}`,
  ptBrAnnouncementSeen: (userId: string) =>
    `studio:announcement:pt-br:${userId}`,
  /** sessionStorage: set when the legacy admin's redirect lands here, cleared
   *  when the welcome card is dismissed. */
  legacyAdminArrival: () => `studio:legacy-admin-arrival`,
  /** Per-project "Local" preview override — a tunnel URL the CMS + preview point
   *  at instead of the managed sandbox/production. Per-browser: a tunnel to a
   *  dev server only this machine can reach, so it never belongs on shared
   *  project metadata. */
  localPreviewUrl: (virtualMcpId: string) =>
    `studio:local-preview-url:${virtualMcpId}`,
  previewDeviceSize: (virtualMcpId: string, mobileApp = false) =>
    `studio:preview:device-size:${mobileApp ? "app:" : ""}${virtualMcpId}`,
  previewEditingMode: (virtualMcpId: string) =>
    `studio:preview:editing-mode:${virtualMcpId}`,
  /** A mobile-app project's "View on phone" popover was opened once: its highlight stops. */
  mobileAppQrSeen: (virtualMcpId: string) =>
    `studio:preview:mobile-app-qr-seen:${virtualMcpId}`,
  /** Which monorepo app the preview shows, and whether it splits beside the main one. */
  previewAppLayout: (virtualMcpId: string) =>
    `studio:preview:app-layout:${virtualMcpId}`,
  /** Whether CMS list fields open one item at a time or expand items in place. */
  arrayFieldLayout: () => `studio:cms:array-field-layout`,
  /** A Blocks v8 project's Localhost choice (the `deco serve` endpoint), per
   *  user and project, per-browser for the same reason as the tunnel URL. */
  decoServeConnection: (userId: string, virtualMcpId: string) =>
    `studio:deco-serve-connection:${userId}:${virtualMcpId}`,
  /** The `deco serve` endpoint a project last connected to, kept after
   *  Localhost is turned off so choosing it again goes back there. */
  decoServeEndpoint: (userId: string, virtualMcpId: string) =>
    `studio:deco-serve-endpoint:${userId}:${virtualMcpId}`,
} as const;
