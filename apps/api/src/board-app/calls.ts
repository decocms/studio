/**
 * The page's calls to Studio's tools. Each one runs as the REST route runs it,
 * with the person's own permissions, and answers for itself: a refused call
 * leaves the others alone.
 */
import { BOARD_APP_STUDIO_TOOLS } from "@decocms/shared/task-board-app";
import {
  callTool,
  findCallableTool,
  type ToolAnswer,
} from "@/api/utils/tool-call";
import { resolveCardFilter } from "@/core/project-scope";
import type { StudioContext } from "@/core/studio-context";
import type { TaskBoardItem } from "@/storage/types";

const TOOLS: ReadonlySet<string> = new Set(BOARD_APP_STUDIO_TOOLS);

/** What a card shows of a run's last message; the card's own read has it all. */
const LAST_MESSAGE_LENGTH = 300;

export async function runBoardCall(
  ctx: StudioContext,
  { tool, input }: { tool: string; input: Record<string, unknown> },
): Promise<ToolAnswer> {
  const callCtx: StudioContext = {
    ...ctx,
    // A grant is sticky: a shared access control would let the first tool's
    // check pass every later tool.
    access: ctx.access.fork(),
    // The request's timings take a tool's name once.
    timings: { measure: (_name, run) => run() },
  };
  const callable = TOOLS.has(tool)
    ? await findCallableTool(callCtx, tool)
    : null;
  if (!callable) {
    return { status: 404, body: { error: `Unknown tool: ${tool}` } };
  }
  // `org` lets staff read another organization's board (with-org-override.ts).
  if ("org" in input) {
    return {
      status: 400,
      body: { error: "This board has one organization." },
    };
  }
  const answer = await callTool(callCtx, callable, input);
  return answer.status === 200
    ? { ...answer, body: await trimmed(ctx, tool, input, answer.body) }
    : answer;
}

/**
 * A whole board's cards go without what only an open card shows, or the
 * largest boards would not fit in one tool answer. A board of some projects
 * names no other repository of the organization.
 */
async function trimmed(
  ctx: StudioContext,
  tool: string,
  input: Record<string, unknown>,
  body: Record<string, unknown>,
): Promise<Record<string, unknown>> {
  switch (tool) {
    case "TASK_BOARD_ITEM_LIST":
      return {
        ...body,
        repos: await addressedRepos(ctx, body.repos as string[], (r) => r),
        items: input.ids
          ? body.items
          : (body.items as TaskBoardItem[]).map(withoutBody),
      };
    case "REPOSITORY_LIST":
      return {
        ...body,
        repositories: await addressedRepos(
          ctx,
          body.repositories as { path: string }[],
          (repository) => repository.path,
        ),
      };
    case "COLLECTION_CONNECTIONS_LIST":
      return ctx.addressedProjects
        ? { ...body, items: [], totalCount: 0, hasMore: false }
        : body;
    default:
      return body;
  }
}

function withoutBody(card: TaskBoardItem): TaskBoardItem {
  return {
    ...card,
    description: null,
    threads: card.threads.map((thread) => ({
      ...thread,
      lastMessage: thread.lastMessage?.slice(0, LAST_MESSAGE_LENGTH) ?? null,
    })),
  };
}

async function addressedRepos<T>(
  ctx: StudioContext,
  repositories: T[],
  pathOf: (repository: T) => string,
): Promise<T[]> {
  if (!ctx.addressedProjects) return repositories;
  const isVisible = await resolveCardFilter(ctx);
  return repositories.filter(
    (repository) =>
      isVisible?.({
        virtualMcpId: null,
        repo: pathOf(repository),
        threads: [],
      }) ?? true,
  );
}
