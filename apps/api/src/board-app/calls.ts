/**
 * The page's calls to Studio's tools. Each one runs as the REST route runs it,
 * with the person's own permissions, and answers for itself: a refused call
 * leaves the others alone.
 */
import { mapBounded } from "@decocms/shared/std";
import {
  type BoardAppAnswers,
  type BoardAppCall,
  changedCard,
} from "@decocms/shared/task-board-app";
import { callTool, findCallableTool } from "@/api/utils/tool-call";
import { resolveCardFilter } from "@/core/project-scope";
import type { StudioContext } from "@/core/studio-context";
import type { TaskBoardItem } from "@/storage/types";
import { linkImages, markdownOf } from "./files";

const PARALLEL_CALLS = 8;

/** What the answers of one request may add up to before the calls left are
 *  refused. A board of 3,000 cards is 7 MB. */
const MAX_ANSWERS_LENGTH = 32_000_000;

/** What a card shows of a run's last message; the card's own read has it all. */
const LAST_MESSAGE_LENGTH = 300;

/** The answer to each call, as JSON. Only `tools` can be called. */
export async function runBoardCalls(
  ctx: StudioContext,
  tools: readonly string[],
  calls: BoardAppCall[],
): Promise<string[]> {
  const answers: string[] = [];
  let length = 0;
  const queues = Map.groupBy(
    calls.entries(),
    ([index, call]) => changedCard(call) ?? index,
  );
  await mapBounded([...queues.values()], PARALLEL_CALLS, async (queue) => {
    for (const [index, call] of queue) {
      const answer =
        length < MAX_ANSWERS_LENGTH
          ? await runBoardCall(ctx, tools, call)
          : { status: 413, body: { error: "Too much at once." } };
      const json = JSON.stringify(answer);
      answers[index] = json;
      length += json.length;
    }
  });
  return answers;
}

async function runBoardCall(
  ctx: StudioContext,
  tools: readonly string[],
  { tool, input }: BoardAppCall,
): Promise<BoardAppAnswers["results"][number]> {
  const callCtx: StudioContext = {
    ...ctx,
    // A grant is sticky: a shared access control would let the first tool's
    // check pass every later tool.
    access: ctx.access.fork(),
    // The request's timings take a tool's name once.
    timings: { measure: (_name, run) => run() },
  };
  const callable = tools.includes(tool)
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
  if (answer.status !== 200) return answer;
  const body = await trimmed(ctx, tool, input, answer.body);
  const images = await linkImages(ctx, markdownOf(tool, body));
  return { ...answer, body, images };
}

/**
 * A whole board's cards go without what only an open card shows, or the
 * largest boards would not fit in one tool answer. A board of some projects
 * names no other repository of the organization, nor what runs on another
 * project.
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
    case "AUTOMATION_LIST": {
      const { addressedProjects } = ctx;
      const automations = body.automations as {
        system_key: string | null;
        virtual_mcp_id: string;
      }[];
      return addressedProjects
        ? {
            ...body,
            automations: automations.filter(
              ({ system_key, virtual_mcp_id }) =>
                system_key !== null ||
                addressedProjects.includes(virtual_mcp_id),
            ),
          }
        : body;
    }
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
