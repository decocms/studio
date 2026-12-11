/**
 * Jira as a native channel: one connection per Jira site, whose credential
 * is the org's Jira integration (`org_jira_integrations.connection_id`).
 * Connecting a site is `CHANNELS_CONNECTION_CREATE` (`connectJiraChannel`);
 * the setup actions pick the boards that become its conversations, run a
 * board's backfill again, and disconnect the site.
 */
import { z } from "zod";
import type { StudioContext } from "@/core/studio-context";
import { boardConversationEvent } from "@/jira/channel-mapper";
import { BACKFILL_DEFAULT_DAYS } from "@/jira/channel-sync";
import {
  type JiraBoard,
  JiraClient,
  jiraRefusalOf,
  normalizeSiteUrl,
} from "@/jira/client";
import { enqueueJiraBackfill } from "@/jira/dbos-jira-channel-sync";
import type { OrgJiraIntegration } from "@/storage/types";
import type { ActionInventory } from "../action-binding";
import type { ChannelProvider, ChannelTarget } from "../provider";
import { ChannelRefusal } from "../refusal";
import type { WorkerTool } from "../worker";

const BOARD_ID = /^board:(\d+)$/;

/** Boards `list_boards` reads, past Jira's own pages. */
const MAX_LISTED_BOARDS = 1000;

/** Boards one selection may hold. */
const MAX_SELECTED_BOARDS = 100;

/** How long `list_boards` answers from what it read, unless `refresh`. */
const BOARDS_TTL_MS = 5 * 60 * 1000;
const BOARDS_CACHE_SIZE = 100;

const boardsCache = new Map<
  string,
  { at: number; boards: JiraBoard[]; truncated: boolean }
>();

export const JiraCredentialsSchema = z.object({
  site_url: z.string().trim().min(1).max(255),
  email: z.string().trim().min(1).max(320),
  api_token: z.string().trim().min(1).max(1000),
});

const ListBoardsArgs = z.object({ refresh: z.boolean().optional() }).strict();
const SaveSelectionArgs = z
  .object({
    board_ids: z
      .array(
        z.union([z.string().regex(/^\d{1,18}$/), z.number().int().positive()]),
      )
      .max(MAX_SELECTED_BOARDS),
  })
  .strict();
const BackfillArgs = z
  .object({
    conversation_id: z.string().regex(BOARD_ID),
    days: z.number().int().min(1).max(3650),
  })
  .strict();
const DisconnectArgs = z.object({ confirm: z.literal(true) }).strict();

/**
 * What Studio runs of the setup tools below (`action-binding.ts`), on the
 * site's own credential: none takes an account argument.
 */
const SETUP_ACTIONS: ActionInventory = {
  list_boards: { scope: "channels:manage", args: ["refresh"] },
  save_board_selection: { scope: "channels:manage", args: ["board_ids"] },
  backfill_board: {
    scope: "channels:manage",
    conversation: { arg: "conversation_id", shape: BOARD_ID },
    args: ["days"],
  },
  disconnect: { scope: "channels:manage", args: ["confirm"] },
};

const TOOLS: WorkerTool[] = [
  {
    name: "list_boards",
    description:
      "The Jira boards the site's credential sees (at most 1000), with whether each is selected as a conversation of this channel. Read again from Jira with `refresh`; otherwise what was read in the last five minutes.",
    inputSchema: {
      type: "object",
      properties: { refresh: { type: "boolean" } },
    },
  },
  {
    name: "save_board_selection",
    description:
      "Pick the boards this channel holds, by id (list_boards): each becomes a conversation `board:<id>`, and a newly picked one gets its last 90 days of issues. A board left out stops being read; its messages are kept and come back if it is picked again.",
    inputSchema: {
      type: "object",
      properties: {
        board_ids: {
          type: "array",
          items: { type: "string" },
          maxItems: MAX_SELECTED_BOARDS,
        },
      },
      required: ["board_ids"],
    },
  },
  {
    name: "backfill_board",
    description:
      "Read one selected board's issues updated in the last `days` (1 to 3650) again. Asked twice within the hour, the second joins the first.",
    inputSchema: {
      type: "object",
      properties: {
        conversation_id: { type: "string" },
        days: { type: "integer", minimum: 1, maximum: 3650 },
      },
      required: ["conversation_id", "days"],
    },
  },
  {
    name: "disconnect",
    description:
      "Disconnect the Jira site: its credential and this channel, with everything it brought in, are deleted. Remove the webhook in Jira afterwards.",
    inputSchema: {
      type: "object",
      properties: { confirm: { type: "boolean", const: true } },
      required: ["confirm"],
    },
  },
];

const parse = <T>(schema: z.ZodType<T>, tool: string, args: unknown): T => {
  const parsed = schema.safeParse(args);
  if (!parsed.success) {
    throw new Error(
      `'${tool}' arguments: ${parsed.error.issues.map((i) => `${i.path.join(".") || "(root)"} ${i.message}`).join("; ")}`,
    );
  }
  return parsed.data;
};

async function integrationOf(
  ctx: StudioContext,
  target: ChannelTarget,
): Promise<OrgJiraIntegration> {
  const integration = await ctx.storage.jiraIntegrations.getByConnection(
    target.organizationId,
    target.connectionId,
  );
  if (!integration) {
    throw new Error(
      "This Jira channel has no credential any more: connect the site again.",
    );
  }
  return integration;
}

const clientOf = (integration: OrgJiraIntegration) =>
  new JiraClient(integration.siteUrl, integration.email, integration.apiToken);

async function cachedBoards(
  target: ChannelTarget,
  client: JiraClient,
  refresh: boolean,
) {
  const hit = boardsCache.get(target.connectionId);
  if (!refresh && hit && Date.now() - hit.at < BOARDS_TTL_MS) return hit;
  const read = await client.listBoards(undefined, MAX_LISTED_BOARDS + 1);
  const entry = {
    at: Date.now(),
    boards: read.slice(0, MAX_LISTED_BOARDS),
    truncated: read.length > MAX_LISTED_BOARDS,
  };
  boardsCache.delete(target.connectionId);
  boardsCache.set(target.connectionId, entry);
  for (const key of boardsCache.keys()) {
    if (boardsCache.size <= BOARDS_CACHE_SIZE) break;
    boardsCache.delete(key);
  }
  return entry;
}

/** The connection's board conversations: the ones selected, and the rest. */
async function boardConversations(ctx: StudioContext, target: ChannelTarget) {
  const rows = await ctx.storage.channels.listConversationRaws(
    target.organizationId,
    target.connectionId,
    { deleted: true },
  );
  return rows.filter((row) => BOARD_ID.test(row.id));
}

async function listBoards(
  ctx: StudioContext,
  target: ChannelTarget,
  args: z.infer<typeof ListBoardsArgs>,
) {
  const client = clientOf(await integrationOf(ctx, target));
  const { boards, truncated } = await cachedBoards(
    target,
    client,
    args.refresh === true,
  );
  const selected = new Set(
    (await boardConversations(ctx, target))
      .filter((row) => !row.deleted)
      .map((row) => row.id),
  );
  return {
    boards: boards.map((board) => ({
      id: String(board.id),
      name: board.name,
      type: board.type,
      project_key: board.projectKey ?? null,
      project_name: board.projectName ?? null,
      selected: selected.has(`board:${board.id}`),
    })),
    truncated,
  };
}

async function startBackfill(
  target: ChannelTarget,
  integrationId: string,
  conversationId: string,
  days: number,
) {
  const workflowId = await backfillStarter({
    integrationId,
    connectionId: target.connectionId,
    conversationId,
    days,
  });
  return { conversation_id: conversationId, days, workflow_id: workflowId };
}

/**
 * Makes the picked boards the connection's conversations: each read from
 * Jira (a board the credential can't read fails the whole save, before
 * anything changes), created or restored and refreshed; the ones left out
 * soft-deleted. A board that wasn't selected before gets its backfill.
 */
async function saveBoardSelection(
  ctx: StudioContext,
  target: ChannelTarget,
  args: z.infer<typeof SaveSelectionArgs>,
) {
  const integration = await integrationOf(ctx, target);
  const client = clientOf(integration);
  const picked = [...new Set(args.board_ids.map(String))];
  const now = new Date();
  const boards = [];
  for (const id of picked) boards.push(await client.getChannelBoard(id));

  const existing = await boardConversations(ctx, target);
  const byId = new Map(existing.map((row) => [row.id, row]));
  const ids = picked.map((id) => `board:${id}`);
  const fresh = ids.filter((id) => byId.get(id)?.deleted !== false);
  const dropped = existing
    .filter((row) => !row.deleted && !ids.includes(row.id))
    .map((row) => row.id);
  const { channels } = ctx.storage;
  await channels.setConversationsDeleted(
    target.organizationId,
    target.connectionId,
    fresh,
    false,
  );
  const host = new URL(normalizeSiteUrl(integration.siteUrl)).host;
  await channels.ingest(
    target.organizationId,
    target.connectionId,
    boards.map((board) =>
      boardConversationEvent(
        { host },
        board,
        now,
        byId.get(`board:${board.id}`)?.raw?.cursor,
      ),
    ),
  );
  const removed = await channels.setConversationsDeleted(
    target.organizationId,
    target.connectionId,
    dropped,
    true,
  );
  const backfills = [];
  for (const id of fresh) {
    backfills.push(
      await startBackfill(target, integration.id, id, BACKFILL_DEFAULT_DAYS),
    );
  }
  return { selected: ids, removed, backfills };
}

async function backfillBoard(
  ctx: StudioContext,
  target: ChannelTarget,
  args: z.infer<typeof BackfillArgs>,
) {
  const integration = await integrationOf(ctx, target);
  return startBackfill(target, integration.id, args.conversation_id, args.days);
}

async function disconnect(ctx: StudioContext, target: ChannelTarget) {
  const integration = await ctx.storage.jiraIntegrations.getByConnection(
    target.organizationId,
    target.connectionId,
  );
  // Deleting the integration deletes its connection too.
  if (integration) {
    await ctx.storage.jiraIntegrations.delete(target.organizationId);
  } else {
    await ctx.storage.channels.deleteConnection(
      target.organizationId,
      target.connectionId,
    );
  }
  boardsCache.delete(target.connectionId);
  return {
    disconnected: true,
    note: "Studio no longer reads this Jira site. Remove the webhook that points at Studio in Jira (Settings → System → WebHooks), or Jira keeps sending to it.",
  };
}

type BackfillStarter = (args: {
  integrationId: string;
  connectionId: string;
  conversationId: string;
  days: number;
}) => Promise<string>;

let backfillStarter: BackfillStarter = enqueueJiraBackfill;

/** Tests run without DBOS: they record the backfills asked for instead. */
export function __setJiraBackfillStarterForTesting(
  starter: BackfillStarter | null,
): void {
  backfillStarter = starter ?? enqueueJiraBackfill;
}

/** Jira's own refusal (a 4xx) is the channel's: logged, redacted, masked for a key. */
async function refusing<T>(run: () => Promise<T>): Promise<T> {
  try {
    return await run();
  } catch (err) {
    const refusal = jiraRefusalOf(err);
    throw refusal === null ? err : new ChannelRefusal(refusal);
  }
}

function runAction(
  ctx: StudioContext,
  target: ChannelTarget,
  tool: string,
  args: Record<string, unknown>,
): Promise<unknown> {
  switch (tool) {
    case "list_boards":
      return listBoards(ctx, target, parse(ListBoardsArgs, tool, args));
    case "save_board_selection":
      return saveBoardSelection(
        ctx,
        target,
        parse(SaveSelectionArgs, tool, args),
      );
    case "backfill_board":
      return backfillBoard(ctx, target, parse(BackfillArgs, tool, args));
    case "disconnect":
      parse(DisconnectArgs, tool, args);
      return disconnect(ctx, target);
    default:
      throw new Error(`'${tool}' is an unknown action on jira.`);
  }
}

export const jiraProvider: ChannelProvider = {
  source: "jira",
  runtime: "native",
  credential: "org-integration",
  actions: SETUP_ACTIONS,
  ready: async (ctx, target) => {
    await integrationOf(ctx, target);
  },
  listTools: async () => TOOLS,
  callTool: ({ ctx, target, tool, args }) =>
    refusing(() => runAction(ctx, target, tool, args)),
};

/**
 * Connects a Jira site as the org's channel connection, from a credential
 * `/myself` accepts. The connection is named by the site's cloud id (its
 * host when that can't be read); connecting the same site again updates
 * the credential. The webhook signing secret is made here.
 */
export async function connectJiraChannel(
  ctx: StudioContext,
  organizationId: string,
  userId: string,
  credentials: z.infer<typeof JiraCredentialsSchema>,
): Promise<string> {
  const siteUrl = normalizeSiteUrl(credentials.site_url);
  const client = new JiraClient(
    siteUrl,
    credentials.email,
    credentials.api_token,
  );
  try {
    await client.myself();
  } catch (err) {
    throw new Error(
      `Could not authenticate with Jira: ${err instanceof Error ? err.message : String(err)}`,
    );
  }
  const externalId =
    (await client.tenantCloudId()) ?? new URL(siteUrl).host.toLowerCase();
  const integration = await ctx.storage.jiraIntegrations.connectSite({
    organizationId,
    siteUrl,
    email: credentials.email,
    apiToken: credentials.api_token,
    externalId,
    createdBy: userId,
  });
  await ctx.storage.jiraIntegrations.ensureWebhookSigningSecret(organizationId);
  if (!integration.connectionId) {
    throw new Error("The Jira site was saved without its channel connection");
  }
  return integration.connectionId;
}
