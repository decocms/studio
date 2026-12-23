/**
 * The run a thread MCP request belongs to.
 *
 * The sandbox-hosted harness reaches Studio over HTTP at
 * `/api/<slug>/mcp/thread/<threadId>`, so the run it is serving is in the URL
 * — not in any tool's input. That is deliberate: the per-run API key is minted
 * with full access, so a `threadId` argument would let a run act on another
 * run's sandbox. The route puts the path value here; `TASK_ADD_REPO` reads it.
 */

import { AsyncLocalStorage } from "node:async_hooks";
import { ForbiddenError } from "@/core/access-control";
import { TASK_RUN_INSTRUCTIONS_KEY } from "@/harnesses/claude-code-env";
import {
  APP_DEFAULT_MEMBER_PERMISSIONS,
  EDITOR_PERMISSIONS,
} from "@decocms/shared/app-catalog";
import {
  CMS_PERMISSIONS,
  MANAGEMENT_TOOLS,
  type ToolName,
} from "@decocms/shared/tools/registry-metadata";
import type { ThreadMetadata } from "@decocms/shared/entities";
import {
  isReviewerThreadTitle,
  REVIEWER_KINDS,
} from "@decocms/shared/task-board";

export interface TaskRunContext {
  /** The run thread this MCP session belongs to. */
  threadId: string;
}

export const taskRunContextStore = new AsyncLocalStorage<TaskRunContext>();

/**
 * True for a run the board dispatched on a card (the Super Agent, a reviewer,
 * a Jira-triggered run), as opposed to a person's chat on the same endpoint.
 * `enqueueAgentRunForTask` stamps every one of them with the instructions its
 * later turns reuse; a chat never has them.
 */
export function isBoardRunThread(
  thread: { metadata?: ThreadMetadata | null } | null | undefined,
): boolean {
  const instructions = (
    thread?.metadata as Record<string, unknown> | null | undefined
  )?.[TASK_RUN_INSTRUCTIONS_KEY];
  return typeof instructions === "string" && instructions.length > 0;
}

export function requireTaskRunContext(): TaskRunContext {
  const ctx = taskRunContextStore.getStore();
  if (!ctx) {
    throw new ForbiddenError(
      "This tool is only available on a thread's MCP endpoint " +
        "(/api/<org>/mcp/thread/<threadId>).",
    );
  }
  return ctx;
}

/**
 * The tools a task run reports its work through — the base of every surface
 * but Jira's.
 *
 * A narrow surface, not the whole management catalog: the harness used to get
 * every Studio tool (~200) and had to find the two it needed in that list.
 *
 * Deliberately absent: `TASK_BOARD_REVIEW_DECISION` and
 * `TASK_BOARD_PROMOTE_TO_PRODUCTION` — an agent must not approve or merge its
 * own work. A REVIEWER's run is a different run on a different thread, and
 * gets `REVIEW_RUN_TOOL_NAMES` below.
 */
export const TASK_RUN_TOOL_NAMES: readonly ToolName[] = [
  "TASK_ADD_REPO",
  "TASK_BOARD_ITEM_LIST",
  "TASK_BOARD_ITEM_UPDATE",
  "TASK_BOARD_ACTIVITY_LIST",
  "TASK_BOARD_COMMENT_LIST",
  "TASK_BOARD_COMMENT_CREATE",
  "TASK_BOARD_COMMENT_UPDATE",
];

/**
 * The same surface plus `TASK_BOARD_REVIEW_DECISION`, for a REVIEWER's run.
 *
 * A reviewer is told "end the run by calling `TASK_BOARD_REVIEW_DECISION`" — it
 * has to actually have it. It didn't: reviewer runs went out on Decopilot, which
 * aggregates no connections, so every review ended with `enable_tool` answering
 * `not_found` for both this and `TASK_BOARD_ITEM_PRS_GET`. Reviewers did the
 * whole review, reached a verdict, and had no way to record it — the task then
 * sat In Review forever.
 *
 * Still keyed to the run: `resolveReviewRunToolNames` hands this list out only
 * for a thread the board created as a reviewer thread, so the invariant above
 * ("an agent must not approve its own work") holds — a Super Agent run's own
 * endpoint never serves it.
 */
export const REVIEW_RUN_TOOL_NAMES: readonly ToolName[] = [
  ...TASK_RUN_TOOL_NAMES,
  // The PR under review. Reviewer-only: a Super Agent run works on the branch
  // it was given and never needs to look its own pull request up — the board
  // does that for it now (`pr-by-branch.ts`).
  "TASK_BOARD_ITEM_PRS_GET",
  "TASK_BOARD_REVIEW_DECISION",
];

/**
 * The surface for a run the Jira integration started: the issue's tools, and
 * NONE of the board's. The card behind such a run is only its anchor, and a
 * board tool there would let the agent "update the task" on a card nobody
 * reads instead of the issue everybody does.
 */
export const JIRA_RUN_TOOL_NAMES: readonly ToolName[] = [
  "TASK_ADD_REPO",
  "JIRA_ISSUE_GET",
  "JIRA_COMMENT_ADD",
  "JIRA_ISSUE_TRANSITION",
  "JIRA_ATTACHMENT_DOWNLOAD",
  "JIRA_REMOTE_LINK_ADD",
  "JIRA_ISSUE_CREATE",
  "JIRA_ISSUE_SEARCH",
];

/**
 * Never on a chat's surface. `TASK_BOARD_REVIEW_DECISION` and
 * `TASK_BOARD_PROMOTE_TO_PRODUCTION`: an agent must not approve its own work.
 * The board prompt writes: Decopilot only ran them behind an
 * approval this path does not have.
 */
const NOT_ON_A_CHAT: ReadonlySet<ToolName> = new Set<ToolName>([
  "TASK_BOARD_REVIEW_DECISION",
  "TASK_BOARD_PROMOTE_TO_PRODUCTION",
  "TASK_BOARD_PROMPT_UPSERT",
  "TASK_BOARD_PROMPT_DELETE",
]);

/**
 * What every chat's endpoint serves, the Super Agent's included: the whole
 * Studio catalog `/mcp/self` serves — Jira's tools with it — but the few above.
 *
 * Mounted directly rather than behind `CONNECTION_TOOLS_SEARCH`: Claude Code
 * defers each schema until the model looks it up, so the catalog costs a name
 * per tool on the first turn, not a schema. The key is still cut down to what
 * the dispatcher may call themselves (`selfToolGrantsFor`).
 */
export const THREAD_TOOL_NAMES: readonly ToolName[] = MANAGEMENT_TOOLS.map(
  (tool) => tool.name,
).filter((name) => !NOT_ON_A_CHAT.has(name));

type SurfaceThread =
  | { title?: string | null; metadata?: ThreadMetadata | null }
  | null
  | undefined;

/**
 * Tools a run gets because of what the run IS, not because of who dispatched
 * it — the run's key carries them whatever the dispatcher's role. Everything
 * else a thread serves is bounded by the dispatcher's own grants.
 *
 * Per surface: a chat's run-scoped part is only its task-run tools. The rest
 * of a chat's surface is the whole catalog, and its Jira tools spend the org's
 * Jira credential — run-scoped there, any member's chat could.
 */
export function resolveRunScopedToolNames(
  thread: SurfaceThread,
): ReadonlySet<string> {
  const served = resolveThreadToolNames(thread);
  return new Set(served === THREAD_TOOL_NAMES ? TASK_RUN_TOOL_NAMES : served);
}

/**
 * The hosted CMS resource keys a run's key asks for: read and write on the
 * chat surface, so a chat saves drafts through `/api/cms` as its dispatcher
 * would, plus the app permissions every member holds (`editor:site.read`,
 * `editor:draft.write`), so the `deco` CLI's editor token exchange names the
 * site, and `editor:settings.write`, which `deco drafts preview` needs to
 * point the site's preview at a draft. That one is not basic usage:
 * `cmsKeyGrantsFor` keeps it only when the dispatcher's own role grants it.
 * Not tools, so never served by the endpoint. Publish, rollback and
 * site-token issue are left out: a run asks for them with a permission
 * request. Reviewer and Jira runs get none.
 */
export function resolveRunCmsKeys(thread: SurfaceThread): readonly string[] {
  return resolveThreadToolNames(thread) === THREAD_TOOL_NAMES
    ? [
        CMS_PERMISSIONS.read,
        CMS_PERMISSIONS.write,
        ...APP_DEFAULT_MEMBER_PERMISSIONS,
        EDITOR_PERMISSIONS.settingsWrite,
      ]
    : [];
}

/**
 * The org filesystem resource keys a run's key asks for: read and write on
 * the chat surface, so the `decocms` CLI reaches `/api/<org>/fs` and a file
 * the run names by its home path (a channel send's `image_path`) as its
 * dispatcher would. The run's sandbox already mounts the home folder with a
 * key that holds both. Not tools, so never served by the endpoint. Reviewer
 * and Jira runs get none.
 */
export function resolveRunOrgFsKeys(thread: SurfaceThread): readonly string[] {
  return resolveThreadToolNames(thread) === THREAD_TOOL_NAMES
    ? ["ORG_FS_READ", "ORG_FS_WRITE"]
    : [];
}

/**
 * Which tool surface a thread's MCP session gets, from the thread.
 *
 * A Jira-triggered run is stamped in its metadata at dispatch. A reviewer is
 * told apart by the title, which is how the rest of the board already tells a
 * reviewer thread from a Super Agent one (`isReviewerThreadTitle`). Every other
 * thread — a chat, or a Super Agent task run — gets the chat surface, which
 * includes the task-run tools. A missing thread gets it too: the route is
 * org-scoped, so a foreign thread id finds nothing to act on.
 */
export function resolveThreadToolNames(
  thread: SurfaceThread,
): readonly ToolName[] {
  if (thread?.metadata?.source === "jira") return JIRA_RUN_TOOL_NAMES;
  const isReviewer = REVIEWER_KINDS.some((kind) =>
    isReviewerThreadTitle(thread?.title, kind),
  );
  return isReviewer ? REVIEW_RUN_TOOL_NAMES : THREAD_TOOL_NAMES;
}
