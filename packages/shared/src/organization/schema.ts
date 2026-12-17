/**
 * Studio Organization Settings Schema
 *
 * Shared zod schemas for organization settings tools.
 * These schemas match the TypeScript interfaces defined in storage/types.ts
 */

import { z } from "zod";

// Bounds a single free-text field below, independent of the array/record size caps.
const MAX_SETTINGS_STRING_LENGTH = 500;

/**
 * Sidebar item schema - matches SidebarItem interface from storage/types.ts
 */
export const SidebarItemSchema = z.object({
  title: z.string().max(MAX_SETTINGS_STRING_LENGTH),
  url: z.string().max(MAX_SETTINGS_STRING_LENGTH),
  icon: z.string().max(MAX_SETTINGS_STRING_LENGTH),
});

export type SidebarItem = z.infer<typeof SidebarItemSchema>;

export const ModelSlotSchema = z
  .object({
    keyId: z.string().max(MAX_SETTINGS_STRING_LENGTH),
    modelId: z.string().max(MAX_SETTINGS_STRING_LENGTH),
    title: z.string().max(MAX_SETTINGS_STRING_LENGTH).optional(),
  })
  .nullable();

export const SimpleModeTierSchema = z.enum([
  "fast",
  "smart",
  "thinking",
  "image",
  "web_search",
  "deep_research",
]);

export type SimpleModeTier = z.infer<typeof SimpleModeTierSchema>;

/**
 * Chat-only tier subset used by automations.
 * Automations only need to pick between the three chat tiers
 * (fast/smart/thinking) — image and web_research are not applicable.
 */
export const ChatTierSchema = z.enum(["fast", "smart", "thinking"]);

export type ChatTier = z.infer<typeof ChatTierSchema>;

/**
 * The tier an interactive chat runs when the person picked none. The chat
 * route and the composer both read it, so they cannot disagree.
 */
export const DEFAULT_CHAT_TIER: ChatTier = "thinking";

export const SimpleModeConfigSchema = z.object({
  tiers: z.object({
    fast: ModelSlotSchema,
    smart: ModelSlotSchema,
    thinking: ModelSlotSchema,
    image: ModelSlotSchema,
    web_search: ModelSlotSchema,
    deep_research: ModelSlotSchema,
  }),
});

export type SimpleModeConfig = z.infer<typeof SimpleModeConfigSchema>;

/**
 * Per-user override of the org's chat tier → model mapping. Only the three
 * chat tiers are user-overridable; an absent tier means "use the org default"
 * (see `resolveTier`). Reuses the org `ModelSlot` shape so the same picker UI
 * and resolution logic apply.
 */
export const UserModelPreferencesSchema = z.object({
  tiers: z.object({
    fast: ModelSlotSchema.optional(),
    smart: ModelSlotSchema.optional(),
    thinking: ModelSlotSchema.optional(),
  }),
});

export type UserModelPreferences = z.infer<typeof UserModelPreferencesSchema>;

/** Cap on git credentials per organization. */
export const GIT_CREDENTIALS_MAX = 50;

/**
 * A bare git hostname with an optional port (e.g. "github.com",
 * "gitlab.example.com:8443"). Single source of truth for the shape: the schema
 * below enforces it, and both the settings UI and the daemon import it.
 */
export const SUBMODULE_HOST_RE = /^[a-zA-Z0-9.-]+(?::[0-9]+)?$/;

/**
 * One of the organization's git credentials, for repositories the clone's own
 * per-repo GitHub App token cannot reach — a submodule or a private `git:`
 * package dependency in another repository or org. The user supplies a PAT
 * (stored as a vault secret) keyed by the remote's host. Studio resolves
 * `secretId` against the credential vault on every SANDBOX_START and posts the
 * token to the daemon on a git-only channel (never the env bag); the daemon
 * installs it in the sandbox's git config, so `git submodule update` AND the
 * git a package manager spawns (`flutter pub get`, `go mod download`, npm,
 * cargo) both authenticate. `host` is the bare hostname (e.g. "github.com");
 * `git@<host>:` SSH URLs are rewritten to HTTPS so the token applies.
 *
 * Org-level, not per-agent: a host's PAT resolves the same dependency for
 * every repo in the org, and a task-board run's sandbox belongs to Decopilot,
 * which has no agent metadata to read one from (see migration 222).
 *
 * Kept named `submoduleCredentials` on the wire — that is the daemon's field.
 */
export const SubmoduleCredentialSchema = z.object({
  // Lowercased: the daemon matches a clone URL's host by exact string compare.
  host: z
    .string()
    .trim()
    .toLowerCase()
    .min(1)
    .max(MAX_SETTINGS_STRING_LENGTH)
    .regex(SUBMODULE_HOST_RE)
    .describe("Git host, e.g. 'github.com' (bare hostname, no scheme)."),
  secretId: z
    .string()
    .min(1)
    .max(MAX_SETTINGS_STRING_LENGTH)
    .describe(
      "Vault secret id holding the PAT used to authenticate this host.",
    ),
});

export type SubmoduleCredential = z.infer<typeof SubmoduleCredentialSchema>;

/**
 * Default home agents config schema - matches DefaultHomeAgentsConfig from storage/types.ts.
 *
 * Each entry is a custom virtual MCP agent id (UUID). The home view renders
 * these tiles in order, capped at the home view's display limit.
 */
export const DefaultHomeAgentsConfigSchema = z.object({
  ids: z
    .array(z.string().max(MAX_SETTINGS_STRING_LENGTH))
    .describe(
      "Ordered list of custom virtual MCP agent ids to show on the home view.",
    ),
});

export type DefaultHomeAgentsConfig = z.infer<
  typeof DefaultHomeAgentsConfigSchema
>;

/** Longest store goal a person can write: one sentence, not a document. */
export const PLAN_OBJECTIVE_MAX_LENGTH = 280;

/**
 * The store goal shown at the top of the Plan page and sent with every business
 * case the page asks for. Who and when are set by the server, never by the
 * caller.
 */
export const PlanObjectiveSchema = z.object({
  statement: z
    .string()
    .max(PLAN_OBJECTIVE_MAX_LENGTH)
    .describe("The store goal in one sentence, in the person's own words."),
  updated_by: z.string().describe("Id of the user who last wrote the goal."),
  updated_at: z.string().datetime().describe("ISO 8601 timestamp"),
});

export type PlanObjective = z.infer<typeof PlanObjectiveSchema>;

/** Whether the org lets Studio ingest its stores' data, and who decided. */
export const IngestionConsentSchema = z.object({
  granted: z.boolean(),
  by: z
    .string()
    .nullable()
    .describe("User id; null for an org ingesting before consent was asked."),
  at: z.string().datetime(),
});

export type IngestionConsent = z.infer<typeof IngestionConsentSchema>;

/**
 * Org-level boolean toggles, stored in the `organization_settings.flags`
 * jsonb bag. THE single source of truth: adding a flag is one line here —
 * storage, the settings tools, and the web hook all derive from this schema.
 *
 * Updates are shallow-merged server-side (omitted keys keep their stored
 * value; explicit `false` persists), so partial writes never wipe neighbors.
 *
 * Only boolean toggles belong here. Anything with its own semantics (ids,
 * structured config, values that would ever need a DB index or constraint)
 * gets its own column instead.
 */
export const OrgFlagsSchema = z.object({
  mcp_secrets_via_fetch: z
    .boolean()
    .optional()
    .describe(
      'Leave secret configuration fields out of the token Studio sends to an MCP whose runtime can read them back from Studio (connections with configuration_secret_delivery "fetch"). Off by default: the token carries the whole configuration.',
    ),
  voice_mode: z.boolean().optional(),
  home_task_intake_enabled: z
    .boolean()
    .optional()
    .describe(
      "Show Task mode on the Home composer and allow reports to start tasks.",
    ),
  demo_mode: z
    .boolean()
    .optional()
    .describe(
      "Curated demo org: the commerce connect modal proceeds without a configured required data source.",
    ),
  demo_board_reset: z
    .boolean()
    .optional()
    .describe(
      "Curated demo org: every morning the task board returns to its captured snapshot, and admins can reset or recapture it on demand.",
    ),
  reports_only: z
    .boolean()
    .optional()
    .describe(
      "Curated Deco Score look: hides agent navigation, the home Customize button, and the Settings/Automations tabs. Defaulted on for orgs created by commerce onboarding.",
    ),
  reviewer_enabled: z
    .boolean()
    .optional()
    .describe(
      "Run the Reviewer on a task's pull request when the card reaches In Review — it reviews the code with the repo's stack-appropriate skills, fixes what it finds on the PR's own branch, then exercises the change on the deploy preview and approves or hands the card to a human.",
    ),
  /** @deprecated Superseded by `reviewer_enabled` — the QA Agent and Code
   *  Reviewer are one run now. Kept readable (a `z.object` strips unknown keys)
   *  so an org that turned BOTH off keeps no automated review; see
   *  `reviewerEnabled`. Drop both keys once no org has them stored. */
  qa_agent_enabled: z
    .boolean()
    .optional()
    .describe("Deprecated: see reviewer_enabled."),
  /** @deprecated See `qa_agent_enabled`. */
  code_reviewer_enabled: z
    .boolean()
    .optional()
    .describe("Deprecated: see reviewer_enabled."),
  auto_merge: z
    .boolean()
    .optional()
    .describe(
      "When a card reaches Ready for Deployment, merge its pull request automatically instead of waiting for someone to press Ship.",
    ),
  auto_resolve_conflicts: z
    .boolean()
    .optional()
    .describe(
      "When a pull request in Ready for Deployment can't be merged because it conflicts with its base branch, hand it back to the Super Agent to resolve the conflict (check out the branch, merge the base, push). Unset, it follows `auto_merge`; set it explicitly to run one without the other.",
    ),
  cheap_reviewer_model: z
    .boolean()
    .optional()
    .describe(
      "Run the Reviewer on a cheaper model than the Super Agent that wrote the code. On by default — turning it off trades cost for some review depth.",
    ),
  coding_agent_org_mcps: z
    .boolean()
    .optional()
    .describe(
      "Give a coding-agent run (the claude-code harness in a sandbox) every MCP connection in the org as its own MCP server, on top of the narrow Studio surface it always gets. Off by default: each connection is one more server the agent connects to at session start, and all of their tools land in its context.",
    ),
  home_chat_org_connections: z
    .boolean()
    .optional()
    .describe(
      "Let a chat a person drives on the organization home reach every active connection the sender's role allows, through Studio rather than mounted as MCP servers. On by default (see DEFAULT_ON_FLAGS); turn it off to leave a home chat with only the connections attached to the default agent. Connections in `coding_agent_mcp_excluded` stay out either way. Board, reviewer, Jira and automation runs are not affected.",
    ),
  task_board_codex: z
    .boolean()
    .optional()
    .describe(
      "Allow tasks to select the Codex harness. Off by default; existing tasks keep Claude Code. Reviewers keep their own runtime.",
    ),
  chat_harness_codex: z
    .boolean()
    .optional()
    .describe(
      "Use Codex for new sandbox chats of members with a Codex credential: their linked ChatGPT subscription, or an org Responses API provider other than the deco gateway. With this off, only a member who linked ChatGPT and has no Claude or Copilot plan (their own or one shared with the org) gets Codex. Everyone else stays on Claude Code. Off by default; requires hosted sandboxes. Existing chats keep their pinned runtime.",
    ),
  sandbox_run_metadata: z
    .boolean()
    .optional()
    .describe(
      "Forward a sandbox run's metadata (such as a webhook trigger's run_metadata) to the MCP tools it calls, as hosted Decopilot runs do. Off by default.",
    ),
  sandbox_chat_user_memory: z
    .boolean()
    .optional()
    .describe(
      "Sandbox chats keep Claude Code's memory in the member's own folder of the organization filesystem, shared by all their chats, and runs started by the task board or an automation get no memory. On by default (see DEFAULT_ON_FLAGS). Off, every sandbox run keeps the harness default: a memory folder local to its sandbox.",
    ),
  auto_assign_report_tasks_to_super_agent: z
    .boolean()
    .optional()
    .describe(
      "When a Deco Score import creates a task board item without an assignee, delegate it to the Super Agent automatically instead of leaving it unassigned.",
    ),
  hosting_enabled: z
    .boolean()
    .optional()
    .describe(
      "Per-site Hosting tab (deployments, domains, deploy outcomes). Off by default. deco.cx staff and local dev always see it; this flag is the per-client lever to open it to one external org. `HOSTING_CONTROL_PLANE_GA` opens it (and its peers) to every org at once.",
    ),
  deco_analytics_enabled: z
    .boolean()
    .optional()
    .describe(
      "Per-site Deco Analytics tab (traffic, realtime, usage & limits). Off by default. deco.cx staff and local dev always see it; this flag is the per-client lever to open it to one external org. `HOSTING_CONTROL_PLANE_GA` opens it (and its peers) to every org at once.",
    ),
  e2e_enabled: z
    .boolean()
    .optional()
    .describe(
      "Per-site E2E tab (end-to-end test runs). Off by default. deco.cx staff and local dev always see it; this flag is the per-client lever to open it to one external org. `HOSTING_CONTROL_PLANE_GA` opens it (and its peers) to every org at once.",
    ),
  experiments_enabled: z
    .boolean()
    .optional()
    .describe(
      "Per-site Experiments tab (A/B tests + variant results). Off by default. deco.cx staff and local dev always see it; this flag is the per-client lever to open it to one external org.",
    ),
  experiments_v2_enabled: z
    .boolean()
    .optional()
    .describe(
      "Rebuilt Experiments tab: describe the test in prose and an agent drafts it, plus inline editing and the implement/preview tools that write the split into the site. Off by default — an org without it keeps the table-and-dialog tab, which only records experiment metadata. Requires `experiments_enabled`, which still decides whether the tab exists at all.",
    ),
  monitor_enabled: z
    .boolean()
    .optional()
    .describe(
      "Per-site Monitor tab (CDN Performance + Audience from the stats-lake warehouse). Off by default. deco.cx staff and local dev always see it; this flag is the per-client lever to open it to one external org. Its own deployment-wide switch `MONITOR_GA` opens it to every org at once (independent of the control-plane trio).",
    ),
  site_create_enabled: z
    .boolean()
    .optional()
    .describe(
      'The "Create a new site" option under New project: generates a GitHub repository from a site template in an account the org connected, and opens it as a project. Off by default, for every org — deco.cx staff included.',
    ),
  new_blocks_editor: z
    .boolean()
    .optional()
    .describe(
      "Use the redesigned blocks editor for every member of the organization. Off by default — the classic editor stays until an admin opts the org in.",
    ),
  editor_v8: z
    .boolean()
    .optional()
    .describe(
      "Deprecated, read by nothing: Editor v8 is now a per-project setting (`editorV8` on COLLECTION_VIRTUAL_MCP_UPDATE). Was: agent runs show a connection tool called through the `decocms` CLI as that tool, so its MCP App (e.g. the site editor) renders in chat; project app views pass the project's `org`/`site` to UI tools that declare them. Off by default.",
    ),
  blog_ai_enabled: z
    .boolean()
    .optional()
    .describe(
      "The blog's brand context tab and its agentic generation — campaigns, post drafting and link suggestions. Off by default; with it off the blog is written by hand and every BLOG_* tool refuses, over MCP and in the app alike, so an agent cannot spend the organization's credits on a feature it turned off.",
    ),
  site_apps_install_enabled: z
    .boolean()
    .optional()
    .describe(
      "Installing a site app from the Apps tab: writes the app module, registers it (the manifest on Deno, APP_REGISTRY on TanStack), adds the npm dependency, then reinstalls dependencies and restarts the dev script on the running sandbox. Off by default — it writes code and restarts the dev server on install, and the restart only works on a daemon new enough to honour a forced step, so an org opts in once its pods are running one. With it off the catalogue stays browsable and nothing is installable, which is also the lever for an org that does not want the CMS writing code.",
    ),
  multi_app_preview: z
    .boolean()
    .optional()
    .describe(
      "Previewing more than one app of a monorepo: an Apps list in project settings, app tabs with a split view in the preview, and a dev server per extra app in the sandbox, served at its own preview host. Off by default.",
    ),
  cms_auto_commit: z
    .boolean()
    .optional()
    .describe(
      "Fast Preview: commit each CMS save to the editing branch. On by default (see DEFAULT_ON_FLAGS). Off, saves are kept in Studio and shown in the editor and the preview, and reach the branch in one commit when someone publishes or submits for review.",
    ),
  cms_background_commit: z
    .boolean()
    .optional()
    .describe(
      "Fast Preview with `cms_auto_commit` on: answer a CMS save once Studio holds it, so the preview shows it without waiting for GitHub, and commit it to the editing branch in the background a few seconds later. Off by default: each save waits for its commit.",
    ),
  cms_vtex_media_upload: z
    .boolean()
    .optional()
    .describe(
      "CMS images (up to 4 MB) and MP4 videos (up to 30 MB) of a project with exactly one VTEX connection go straight to that store's VTEX File Manager through the connection (raw upload, authorized as its VTEX_FILE_MANAGER_UPLOAD tool); videos play through the connection's /media route. Other files, and any refusal or failure, save to Studio's storage. Off by default: turn it on only for orgs whose VTEX key has the \"Upload Image\" License Manager resource.",
    ),
  hide_default_blog_blocks: z
    .boolean()
    .optional()
    .describe(
      "Hide the `deco-cms/blog` app's own blocks (`blog/*`) everywhere a post is written — the inserter, the format briefs, and generated drafts — so only the site's own `site/sections/Blog/Post/*` blocks are eligible, plus, in the inserter, the sections under the blog app's `customSectionPaths`. Off by default. Blocks already present in a post keep rendering; this only governs what can be added.",
    ),
  plan_goals_enabled: z
    .boolean()
    .optional()
    .describe(
      "Plan goals: the Plan page offers the organization's list of goals instead of a single store goal. Any member adds a goal or picks the one they work toward, and each business case is tied to a goal. Off by default; with it off, the Plan page keeps the single store goal.",
    ),
  plan_engine_native: z
    .boolean()
    .optional()
    .describe(
      "The Plan page's store diagnosis uses the engine built into Studio instead of the external diagnosis service. Off by default; with it off, the Studio engine's tools refuse and the Plan page keeps using the external service.",
    ),
  blog_view_enabled: z
    .boolean()
    .optional()
    .describe(
      "Blog as a project view of its own (a sidebar row, an app tile and `/blog`), edited on Blog drafts with each post beside the site's render of it. Off by default: the blog stays in the Site Editor's Content tab, and `blog-draft-` branches are ordinary drafts.",
    ),
  channels_enabled: z
    .boolean()
    .optional()
    .describe(
      "Channels: connect outside sources (WhatsApp, Discord, Slack…) whose workers push conversations into Studio, and read and search them. Off by default; with it off the CHANNELS_* tools refuse. Ingestion still answers for connections already created.",
    ),
  channels_dispatcher: z
    .boolean()
    .optional()
    .describe(
      "Channels dispatcher: messages addressed to the channel's bot (a DM, a mention, a reply to it) in a conversation whose dispatcher is on (CHANNELS_CONVERSATION_DISPATCHER_SET) are handed to an agent. Off by default. Nothing dispatches yet: this release only stores which messages were addressed.",
    ),
  sandbox_snapshot_fallback: z
    .boolean()
    .optional()
    .describe(
      "Freestyle sandboxes start from the repository's last built snapshot while the snapshot of the default branch's newest commit builds: the sandbox fetches that commit, or its own branch, and installs only what changed, instead of cloning and installing from nothing. Off by default.",
    ),
  order_monitor_shopify: z
    .boolean()
    .optional()
    .describe(
      "Order monitoring for Shopify stores: a Shopify connection with its store domain and token gets the order ingest, as a VTEX one does, and its stores show in the Monitor. Turning it on installs the ingest on the Shopify connections the organization already has. Off by default; with it off no Shopify ingest is installed, and one already installed is neither evaluated nor listed, though it keeps writing orders to the lake until its connection is deleted.",
    ),
  order_monitor_wake: z
    .boolean()
    .optional()
    .describe(
      "Order monitoring for Wake stores: a Wake connection with its admin API token gets the order ingest, as a VTEX one does, and its stores show in the Monitor. Turning it on installs the ingest on the Wake connections the organization already has. Off by default; with it off no Wake ingest is installed, and one already installed is neither evaluated nor listed, though it keeps writing orders to the lake until its connection is deleted.",
    ),
});

export type OrgFlags = z.infer<typeof OrgFlagsSchema>;

/**
 * Flags that default ON: an unset (or NULL) value reads as enabled, and only an
 * explicit `false` disables. Every other flag defaults OFF (unset reads as
 * off). New orgs get these behaviors without opting in — a team opts OUT by
 * toggling the flag off, which persists an explicit `false`.
 *
 * The automated Reviewer lives here: it runs on a task's PR by default;
 * disabling it is the deliberate action.
 */
export const DEFAULT_ON_FLAGS: ReadonlySet<keyof OrgFlags> = new Set([
  "reviewer_enabled",
  "cheap_reviewer_model",
  "cms_auto_commit",
  "home_chat_org_connections",
  "sandbox_chat_user_memory",
]);

/** Whether `flag` went from off to on between two reads of an org's flags. */
export function orgFlagTurnedOn(
  before: Record<string, unknown> | null | undefined,
  after: Record<string, unknown> | null | undefined,
  flag: keyof OrgFlags,
): boolean {
  return !orgFlagEnabled(before, flag) && orgFlagEnabled(after, flag);
}

/**
 * Resolve one org flag to its effective boolean. Honors {@link DEFAULT_ON_FLAGS}
 * — a default-on flag is enabled unless stored as exactly `false`; every other
 * flag is enabled only when stored as exactly `true`. The single reader shared
 * by the server gate (`reviewerEnabled`) and the web hook (`useOrgFlag`),
 * so both agree on what "unset" means.
 */
export function orgFlagEnabled(
  flags: Record<string, unknown> | null | undefined,
  flag: keyof OrgFlags,
): boolean {
  const value = flags?.[flag];
  return DEFAULT_ON_FLAGS.has(flag) ? value !== false : value === true;
}

/**
 * Whether an approved-but-conflicting PR is handed back to the Super Agent.
 * Not `orgFlagEnabled`: unset it INHERITS `auto_merge`, which is the behavior
 * every org on auto-merge already has — splitting the two must not silently
 * take conflict resolution away from them. An explicit value wins either way,
 * so an org can resolve conflicts without auto-merging, or vice versa.
 */
export function autoResolveConflictsEnabled(
  flags: Record<string, unknown> | null | undefined,
): boolean {
  const value = flags?.auto_resolve_conflicts;
  return typeof value === "boolean" ? value : flags?.auto_merge === true;
}
