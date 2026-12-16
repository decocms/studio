import { page } from "./page";
import { projects } from "./projects.ts";
import { virtualMcp } from "./virtual-mcp.ts";
import { user } from "./user.ts";
import { tools } from "./tools.ts";
import { thread } from "./thread.ts";
import { tasksPanel } from "./tasks-panel.ts";
import { taskBoard } from "./task-board.ts";
import { sidebar } from "./sidebar.ts";
import { sectionsEditor } from "./sections-editor.ts";
import { routes } from "./routes.ts";
import { reports } from "./reports.ts";
import { releaseChannel } from "./release-channel.ts";
import { orgs } from "./orgs.ts";
import { monitoring } from "./monitoring.ts";
import { orderMonitor } from "./order-monitor.ts";
import { ingestionConsent } from "./ingestion-consent.ts";
import { monitor } from "./monitor.ts";
import { monitorAnalyticsLive } from "./monitor-analytics-live.ts";
import { monitorAnalyticsFilters } from "./monitor-analytics-filters.ts";
import { monitorAnalyticsPanels } from "./monitor-analytics-panels.ts";
import { mainPanelTabs } from "./main-panel-tabs.ts";
import { markdownEditor } from "./markdown-editor.ts";
import { library } from "./library.ts";
import { layouts } from "./layouts.ts";
import { layoutTour } from "./layout-tour.ts";
import { imageUpload } from "./image-upload.ts";
import { home } from "./home.ts";
import { header } from "./header.ts";
import { filePicker } from "./file-picker.ts";
import { details } from "./details.ts";
import { deck } from "./deck.ts";
import { discover } from "./discover.ts";
import { commandPalette } from "./command-palette.ts";
import { connections } from "./connections.ts";
import { experiments } from "./experiments.ts";
import { releases } from "./releases.ts";
import { siteTokens } from "./site-tokens.ts";
import { common } from "./common.ts";
import { reportsOnboarding } from "./reports-onboarding.ts";
import { collections } from "./collections.ts";
import { chooseEditor } from "./choose-editor.ts";
import { decoServe } from "./deco-serve.ts";
import { siteEditor } from "./site-editor.ts";
import { chat } from "./chat.ts";
import { credits } from "./credits.ts";
import { automations } from "./automations.ts";
import { agentShellLayout } from "./agent-shell-layout.ts";
import { admin } from "./admin.ts";
import { sandbox } from "./sandbox.ts";
import { settings } from "./settings.ts";
import { announcements } from "./announcements.ts";
import { assets } from "./assets.ts";
import { plan } from "./plan.ts";
import { channels } from "./channels.ts";
import { channelsSharing } from "./channels-sharing.ts";
import { channelsIngest } from "./channels-ingest.ts";

// English is the source of truth: every domain file is spread here and
// TranslationKey is derived from the result. pt-BR mirrors this structure
// and is type-checked against it, so `bun run check` proves completeness.
export const en = {
  ...virtualMcp,
  ...user,
  ...tools,
  ...thread,
  ...tasksPanel,
  ...taskBoard,
  ...sidebar,
  ...sectionsEditor,
  ...routes,
  ...reports,
  ...releaseChannel,
  ...orgs,
  ...monitoring,
  ...orderMonitor,
  ...ingestionConsent,
  ...monitor,
  ...monitorAnalyticsLive,
  ...monitorAnalyticsFilters,
  ...monitorAnalyticsPanels,
  ...mainPanelTabs,
  ...experiments,
  ...releases,
  ...siteTokens,
  ...markdownEditor,
  ...library,
  ...layouts,
  ...layoutTour,
  ...imageUpload,
  ...home,
  ...header,
  ...filePicker,
  ...details,
  ...deck,
  ...discover,
  ...commandPalette,
  ...connections,
  ...common,
  ...reportsOnboarding,
  ...collections,
  ...chooseEditor,
  ...decoServe,
  ...siteEditor,
  ...chat,
  ...credits,
  ...automations,
  ...agentShellLayout,
  ...admin,
  ...sandbox,
  ...settings,
  ...announcements,
  ...assets,
  ...plan,
  ...channels,
  ...channelsSharing,
  ...channelsIngest,
  ...projects,
  ...page,
} as const;

export type TranslationKey = keyof typeof en;
