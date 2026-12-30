/**
 * What the task board's MCP app (apps/web/src/board-app) and its server
 * (apps/api/src/board-app) agree on. The app is the web's own board, running
 * in another product's sandbox: it has no session and no token, so every read
 * and write is a tool call that the host makes for the person.
 */
import type { PublicConfig } from "./config";
import type { StudioToolName } from "./tools/tool-io";

/** Opens the board. The only one of the server's tools a model sees. */
export const BOARD_APP_OPEN_TOOL = "TASK_BOARD_OPEN";
/** Runs the page's calls to Studio's tools, several at once. */
export const BOARD_APP_CALL_TOOL = "TASK_BOARD_APP_CALL";
export const BOARD_APP_MAX_CALLS = 100;

/**
 * The page's script and style, built by apps/web/src/board-app/vite-plugin.ts and
 * served with the files other origins may load.
 */
export const BOARD_APP_ASSET = "/studio-modules/v1/board-app";

/**
 * The Studio tools the page may call: what the board uses, less what it opens
 * in Studio instead (chats, connecting a repository, editing a lane's rules).
 */
export const BOARD_APP_STUDIO_TOOLS = [
  "AI_PLAN_ENTITLEMENTS",
  "AUTOMATION_LIST",
  "COLLECTION_CONNECTIONS_LIST",
  "COLLECTION_VIRTUAL_MCP_GET",
  "COLLECTION_VIRTUAL_MCP_LIST",
  "DEMO_BOARD_RESET",
  "NOTIFICATION_SUBSCRIPTION_LIST",
  "NOTIFICATION_SUBSCRIPTION_SET",
  "ORGANIZATION_SETTINGS_GET",
  "REPOSITORY_LIST",
  "TAGS_CREATE",
  "TAGS_DELETE",
  "TAGS_LIST",
  "TASK_BOARD_ACTIVITY_LIST",
  "TASK_BOARD_COMMENT_CREATE",
  "TASK_BOARD_COMMENT_DELETE",
  "TASK_BOARD_COMMENT_LIST",
  "TASK_BOARD_COMMENT_UPDATE",
  "TASK_BOARD_ITEM_CREATE",
  "TASK_BOARD_ITEM_DELETE",
  "TASK_BOARD_ITEM_LIST",
  "TASK_BOARD_ITEM_PRS_GET",
  "TASK_BOARD_ITEM_RERUN",
  "TASK_BOARD_ITEM_UPDATE",
  "TASK_BOARD_PREVIEW_PROBE",
  "TASK_BOARD_PROMOTE_TO_PRODUCTION",
  "TASK_BOARD_PROMPT_LIST",
  "TASK_BOARD_RESOLVE_CONFLICT",
  "TASK_BOARD_RUN_REVIEWER",
  "TASK_BOARD_SPRINT_COMPLETE",
  "TASK_BOARD_SPRINT_CREATE",
  "TASK_BOARD_SPRINT_DELETE",
  "TASK_BOARD_SPRINT_LIST",
  "TASK_BOARD_SPRINT_START",
  "TASK_BOARD_SPRINT_UPDATE",
] as const satisfies readonly StudioToolName[];

/** Who is looking, and at which board. */
export interface BoardAppSession {
  organization: { id: string; slug: string; name: string };
  user: { id: string; name: string; image: string | null };
  role: string | null;
  capabilities: Record<string, boolean>;
  members: { userId: string; name: string; image: string | null }[];
  /** The projects the address names; null for the organization's board. */
  projects: { id: string; title: string }[] | null;
  config: PublicConfig;
}

export interface BoardAppCalls {
  /** Also answer the session. */
  session?: boolean;
  calls: { tool: string; input: Record<string, unknown> }[];
}

export interface BoardAppAnswers {
  session?: BoardAppSession;
  /** For each call, in order: what `POST /api/:org/tools/:tool` answers. */
  results: { status: number; body: Record<string, unknown> }[];
}
