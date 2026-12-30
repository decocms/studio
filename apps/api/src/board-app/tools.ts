import { promisify } from "node:util";
import { gzip } from "node:zlib";
import {
  BOARD_APP_CHANGES_TOOL,
  BOARD_APP_MAX_CALLS,
  BOARD_APP_OPEN_TOOL,
  BOARD_APP_READ_TOOL,
  BOARD_APP_READS,
  BOARD_APP_UPLOAD_TOOL,
  BOARD_APP_WRITE_TOOL,
  BOARD_APP_WRITES,
  type BoardAppChanges,
  type BoardAppSession,
} from "@decocms/shared/task-board-app";
import { z } from "zod";
import { defineTool } from "@/core/define-tool";
import { requireAuth, requireOrganization } from "@/core/studio-context";
import { runBoardCalls } from "./calls";
import { waitForBoardChanges } from "./changes";
import { linkImages, linkUpload } from "./files";
import { readBoardSession } from "./session";

export const BOARD_PAGE_URI = "ui://studio/task-board";

/** The board's own permission: whoever can't list its cards sees none of it. */
const BOARD_PERMISSION = "TASK_BOARD_ITEM_LIST";

/** Hidden from the model. Without a `resourceUri`: some hosts take a tool that
 *  has one for a page. */
const PAGE_ONLY = { ui: { visibility: ["app"] } };

const CallsSchema = z
  .array(
    z.object({ tool: z.string(), input: z.record(z.string(), z.unknown()) }),
  )
  .max(BOARD_APP_MAX_CALLS);

/**
 * What the page is sent, as gzipped JSON in base64: a host may cut a tool's
 * answer at 4 MB, and a board of 3,000 cards is 7 MB of JSON.
 */
const PackedSchema = z.object({ gzip: z.string() });

const compress = promisify(gzip);

async function pack(json: string): Promise<z.infer<typeof PackedSchema>> {
  const packed = await compress(json);
  return { gzip: packed.toString("base64") };
}

/** `BoardAppAnswers`, from results that are JSON already. */
function answersJson(results: string[], session?: BoardAppSession): string {
  const about = session ? `"session":${JSON.stringify(session)},` : "";
  return `{${about}"results":[${results.join(",")}]}`;
}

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

export const TASK_BOARD_APP_READ = defineTool({
  name: BOARD_APP_READ_TOOL,
  description: "Runs what the task board's page reads.",
  annotations: {
    title: "Task board page",
    readOnlyHint: true,
    destructiveHint: false,
    idempotentHint: true,
    openWorldHint: true,
  },
  _meta: PAGE_ONLY,
  inputSchema: z.object({
    session: z.boolean().optional(),
    calls: CallsSchema,
  }),
  outputSchema: PackedSchema,
  modelSummary: () => "Done.",
  handler: async (input, ctx) => {
    requireAuth(ctx);
    await ctx.access.check(BOARD_PERMISSION);
    const [results, session] = await Promise.all([
      runBoardCalls(ctx, BOARD_APP_READS, input.calls),
      input.session ? readBoardSession(ctx) : undefined,
    ]);
    return pack(answersJson(results, session));
  },
});

export const TASK_BOARD_APP_WRITE = defineTool({
  name: BOARD_APP_WRITE_TOOL,
  description: "Runs what the person changes on the task board's page.",
  annotations: {
    title: "Task board page: changes",
    readOnlyHint: false,
    destructiveHint: true,
    idempotentHint: false,
    openWorldHint: true,
  },
  _meta: PAGE_ONLY,
  inputSchema: z.object({ calls: CallsSchema }),
  outputSchema: PackedSchema,
  modelSummary: () => "Done.",
  handler: async (input, ctx) => {
    requireAuth(ctx);
    await ctx.access.check(BOARD_PERMISSION);
    const results = await runBoardCalls(ctx, BOARD_APP_WRITES, input.calls);
    return pack(answersJson(results));
  },
});

export const TASK_BOARD_APP_CHANGES = defineTool({
  name: BOARD_APP_CHANGES_TOOL,
  description: "Waits for the next changes on the task board's page.",
  annotations: {
    title: "Task board page: live changes",
    readOnlyHint: true,
    destructiveHint: false,
    idempotentHint: true,
    openWorldHint: false,
  },
  _meta: PAGE_ONLY,
  inputSchema: z.object({
    cursor: z.object({ at: z.number(), seen: z.array(z.string()).max(1_000) }),
  }),
  outputSchema: PackedSchema,
  modelSummary: () => "Done.",
  handler: async ({ cursor }, ctx, call) => {
    requireAuth(ctx);
    await ctx.access.check(BOARD_PERMISSION);
    const changes = await waitForBoardChanges(ctx, cursor, call?.signal);
    const markdown = changes.events.map(
      ({ data }) =>
        (data as { description?: string | null } | null)?.description ?? "",
    );
    const answer: BoardAppChanges = {
      ...changes,
      images: await linkImages(ctx, markdown),
    };
    return pack(JSON.stringify(answer));
  },
});

export const TASK_BOARD_APP_UPLOAD_LINK = defineTool({
  name: BOARD_APP_UPLOAD_TOOL,
  description: "Gives the task board's page a link to store an attached file.",
  annotations: {
    title: "Task board page: attached files",
    readOnlyHint: false,
    destructiveHint: false,
    idempotentHint: false,
    openWorldHint: false,
  },
  _meta: PAGE_ONLY,
  inputSchema: z.object({
    name: z.string().max(1_000),
    type: z.string().max(200),
  }),
  outputSchema: z.object({
    uploadUrl: z.string(),
    path: z.string(),
    images: z.record(z.string(), z.string()),
  }),
  modelSummary: () => "Done.",
  handler: async (file, ctx) => {
    requireAuth(ctx);
    // Apart, because one grant would let the second check pass.
    await ctx.access.fork().check(BOARD_PERMISSION);
    await ctx.access.check("ORG_FS_WRITE");
    return linkUpload(ctx, file);
  },
});
