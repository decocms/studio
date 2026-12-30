import { promisify } from "node:util";
import { gzip } from "node:zlib";
import { mapBounded } from "@decocms/shared/std";
import {
  BOARD_APP_CALL_TOOL,
  BOARD_APP_MAX_CALLS,
  BOARD_APP_OPEN_TOOL,
  type BoardAppAnswers,
} from "@decocms/shared/task-board-app";
import { z } from "zod";
import { defineTool } from "@/core/define-tool";
import { requireAuth, requireOrganization } from "@/core/studio-context";
import { runBoardCall } from "./calls";
import { readBoardSession } from "./session";

export const BOARD_PAGE_URI = "ui://studio/task-board";

const PARALLEL_CALLS = 8;

const compress = promisify(gzip);

/** The board's own permission: whoever can't list its cards sees none of it. */
const BOARD_PERMISSION = "TASK_BOARD_ITEM_LIST";

export const TASK_BOARD_OPEN = defineTool({
  name: BOARD_APP_OPEN_TOOL,
  description:
    "Open the organization's task board, where the person sees, creates and " +
    "moves cards. It returns no cards.",
  annotations: {
    title: "Tasks",
    readOnlyHint: true,
    destructiveHint: false,
    idempotentHint: true,
    openWorldHint: false,
  },
  _meta: { ui: { resourceUri: BOARD_PAGE_URI } },
  inputSchema: z.object({}),
  outputSchema: z.object({ organization: z.string() }),
  handler: async (_input, ctx) => {
    requireAuth(ctx);
    await ctx.access.check(BOARD_PERMISSION);
    return { organization: requireOrganization(ctx).name ?? "" };
  },
});

export const TASK_BOARD_APP_CALL = defineTool({
  name: BOARD_APP_CALL_TOOL,
  description: "Runs the task board page's own calls.",
  annotations: {
    title: "Task board page",
    readOnlyHint: false,
    destructiveHint: true,
    idempotentHint: false,
    openWorldHint: false,
  },
  // Without a `resourceUri`: some hosts take a tool that has one for a page.
  _meta: { ui: { visibility: ["app"] } },
  inputSchema: z.object({
    session: z.boolean().optional(),
    calls: z
      .array(
        z.object({
          tool: z.string(),
          input: z.record(z.string(), z.unknown()),
        }),
      )
      .max(BOARD_APP_MAX_CALLS),
  }),
  /**
   * `BoardAppAnswers` as gzipped JSON in base64: a host may cut a tool's
   * answer at 4 MB, and a board of 3,000 cards is 6 MB of JSON.
   */
  outputSchema: z.object({ gzip: z.string() }),
  modelSummary: () => "Done.",
  handler: async (input, ctx) => {
    requireAuth(ctx);
    await ctx.access.check(BOARD_PERMISSION);
    const [session, results] = await Promise.all([
      input.session ? readBoardSession(ctx) : undefined,
      mapBounded(input.calls, PARALLEL_CALLS, (call) =>
        runBoardCall(ctx, call),
      ),
    ]);
    const answers: BoardAppAnswers = { session, results };
    const packed = await compress(JSON.stringify(answers));
    return { gzip: packed.toString("base64") };
  },
});
