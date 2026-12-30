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
/** Run the page's calls to Studio's tools, several at once: the ones that only
 *  read, which a host may run without asking, and the others. */
export const BOARD_APP_READ_TOOL = "TASK_BOARD_APP_READ";
export const BOARD_APP_WRITE_TOOL = "TASK_BOARD_APP_WRITE";
export const BOARD_APP_MAX_CALLS = 100;
/** Answers when something on the board changes, or after a while without. */
export const BOARD_APP_CHANGES_TOOL = "TASK_BOARD_APP_CHANGES";
/** Gives the page a link that stores one file a person attaches. */
export const BOARD_APP_UPLOAD_TOOL = "TASK_BOARD_APP_UPLOAD_LINK";

/**
 * The page's script and style, built by apps/web/src/board-app/vite-plugin.ts and
 * served with the files other origins may load.
 */
export const BOARD_APP_ASSET = "/studio-modules/v1/board-app";

/**
 * The Studio tools the page may call: what the board uses, less what it opens
 * in Studio instead (chats, connecting a repository, editing a lane's rules).
 */
export const BOARD_APP_READS = [
  "AI_PLAN_ENTITLEMENTS",
  "AUTOMATION_LIST",
  "COLLECTION_CONNECTIONS_LIST",
  "COLLECTION_VIRTUAL_MCP_GET",
  "COLLECTION_VIRTUAL_MCP_LIST",
  "NOTIFICATION_SUBSCRIPTION_LIST",
  "ORGANIZATION_SETTINGS_GET",
  "REPOSITORY_LIST",
  "TAGS_LIST",
  "TASK_BOARD_ACTIVITY_LIST",
  "TASK_BOARD_COMMENT_LIST",
  "TASK_BOARD_ITEM_LIST",
  "TASK_BOARD_PREVIEW_PROBE",
  "TASK_BOARD_PROMPT_LIST",
  "TASK_BOARD_SPRINT_LIST",
] as const satisfies readonly StudioToolName[];

export const BOARD_APP_WRITES = [
  "DEMO_BOARD_RESET",
  "NOTIFICATION_SUBSCRIPTION_SET",
  "TAGS_CREATE",
  "TAGS_DELETE",
  "TASK_BOARD_COMMENT_CREATE",
  "TASK_BOARD_COMMENT_DELETE",
  "TASK_BOARD_COMMENT_UPDATE",
  "TASK_BOARD_ITEM_CREATE",
  "TASK_BOARD_ITEM_DELETE",
  // Moves a card whose pull request it finds merged.
  "TASK_BOARD_ITEM_PRS_GET",
  "TASK_BOARD_ITEM_RERUN",
  "TASK_BOARD_ITEM_UPDATE",
  "TASK_BOARD_PROMOTE_TO_PRODUCTION",
  "TASK_BOARD_RESOLVE_CONFLICT",
  "TASK_BOARD_RUN_REVIEWER",
  "TASK_BOARD_SPRINT_COMPLETE",
  "TASK_BOARD_SPRINT_CREATE",
  "TASK_BOARD_SPRINT_DELETE",
  "TASK_BOARD_SPRINT_START",
  "TASK_BOARD_SPRINT_UPDATE",
] as const satisfies readonly StudioToolName[];

export interface BoardAppCall {
  tool: string;
  input: Record<string, unknown>;
}

const WRITES: ReadonlySet<string> = new Set(BOARD_APP_WRITES);

/**
 * The card a call changes. The board saves a card whole, so the changes of one
 * card run one after the other, in the order made.
 */
export function changedCard({ tool, input }: BoardAppCall): string | undefined {
  const id = input.taskBoardItemId ?? input.id;
  return WRITES.has(tool) && typeof id === "string" ? id : undefined;
}

/** Who is looking, and at which board. */
export interface BoardAppSession {
  organization: { id: string; slug: string; name: string };
  user: { id: string; name: string; image: string | null };
  role: string | null;
  capabilities: Record<string, boolean>;
  members: { userId: string; name: string; image: string | null }[];
  /** The projects the address names, in its order; null for the organization's
   *  board. */
  projects: { id: string; title: string }[] | null;
  config: PublicConfig;
  /** Where the page's first wait for changes starts. */
  changes: BoardAppCursor;
}

/** What the page has heard of so far. The server writes it and reads it. */
export interface BoardAppCursor {
  at: number;
  /** Events so recent that another server may still be about to hear them. */
  seen: string[];
}

/**
 * Addresses that show the stored images of the cards in an answer, by volume
 * and path (`uploads/editor-images/x.png`). They need no session, and expire
 * within minutes.
 */
export type BoardAppImages = Record<string, string>;

export interface BoardAppCalls {
  /** Also answer the session. The read tool only. */
  session?: boolean;
  calls: BoardAppCall[];
}

export interface BoardAppAnswers {
  session?: BoardAppSession;
  /** For each call, in order: what `POST /api/:org/tools/:tool` answers. */
  results: {
    status: number;
    body: Record<string, unknown>;
    images?: BoardAppImages;
  }[];
}

export interface BoardAppChanges {
  cursor: BoardAppCursor;
  /** Changes since the page's cursor are gone, so it reads the board again. */
  missed: boolean;
  /** In order, as Studio's event stream (`/api/:org/watch`) sends them. */
  events: { type: string; subject?: string | null; data?: unknown }[];
  images: BoardAppImages;
}

export interface BoardAppUpload {
  /** Takes the file in one `PUT`, without a session, for a few minutes. */
  uploadUrl: string;
  /** Where the file is, in the editor's volume. */
  path: string;
  images: BoardAppImages;
}
