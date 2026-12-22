/**
 * Jira as a native channel: one connection per Jira site, whose credential
 * is the org's Jira integration (`org_jira_integrations.connection_id`).
 * Connecting a site is `CHANNELS_CONNECTION_CREATE` (`connectJiraChannel`);
 * the setup actions pick the boards that become its conversations, run a
 * board's backfill again, and disconnect the site.
 *
 * The send and read actions name a board's conversation (`board:<id>`) and,
 * when one is about one issue, the issue's root message (`issue:<id>`);
 * `bindAction` and the CHANNELS_ACTION_* tools checked both are the
 * connection's first. Writes go out as the credential's account, so what
 * Studio writes for a person ends with who that was (`AUTHOR_FOOTER`). What
 * an action changed is read back into the channel at once; the webhook that
 * follows is the same upsert. The operations are exported for the `JIRA_*`
 * run tools, so each Jira operation has one implementation.
 */
import { createHash } from "node:crypto";
import { hasAdminRole } from "@decocms/shared/auth/roles";
import { mapBounded } from "@decocms/shared/std";
import type { Kysely } from "kysely";
import { z } from "zod";
import type { StudioContext } from "@/core/studio-context";
import { cachedBoardScope, ingestJiraIssue } from "@/jira/channel-ingest";
import {
  boardConversationEvent,
  commentMessageId,
  issueThreadId,
} from "@/jira/channel-mapper";
import { BACKFILL_DEFAULT_DAYS } from "@/jira/channel-sync";
import {
  dropCachedBoards,
  JiraClient,
  type JiraCreateMeta,
  jiraRefusalOf,
  listAllBoardsCached,
  narrowJql,
  normalizeSiteUrl,
} from "@/jira/client";
import { uploadCommentImages } from "@/jira/comment-images";
import {
  afterJiraEventsStored,
  jiraDeliveryEvents,
  parseChannelWebhook,
  requireJiraChannelRuntime,
} from "@/jira/dbos-jira-channel";
import { enqueueJiraBackfill } from "@/jira/dbos-jira-channel-sync";
import { issueUrl } from "@/jira/issue-prompt";
import { parseWebhookTransition } from "@/jira/webhook-transition";
import type { ChannelsStorage } from "@/storage/channels";
import type { Database, OrgJiraIntegration } from "@/storage/types";
import { taskRunContextStore } from "@/tools/task-board/task-run-context";
import type {
  ActionInventory,
  ActionScope,
  ActionSpec,
} from "../action-binding";
import { JIRA_EVENTS } from "../trigger-events";
import type { ChannelProvider, ChannelTarget } from "../provider";
import { ChannelRefusal } from "../refusal";
import type { WorkerActor, WorkerTool } from "../worker";
import { hmacSha256Matches } from "./webhook";

const BOARD_ID = /^board:(\d+)$/;

/** Boards one selection may hold. */
const MAX_SELECTED_BOARDS = 100;

export const JiraCredentialsSchema = z.object({
  site_url: z.string().trim().min(1).max(255),
  email: z.string().trim().min(1).max(320),
  api_token: z.string().trim().min(1).max(1000),
});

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
  refresh: boolean,
) {
  const client = clientOf(await integrationOf(ctx, target));
  const { boards, truncated } = await listAllBoardsCached(
    target.connectionId,
    client,
    { refresh },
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
  boardIds: readonly (string | number)[],
) {
  const integration = await integrationOf(ctx, target);
  const client = clientOf(integration);
  const picked = [...new Set(boardIds.map(String))];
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
  conversationId: string,
  days: number,
) {
  const integration = await integrationOf(ctx, target);
  return startBackfill(target, integration.id, conversationId, days);
}

/** Where Jira sends this connection's deliveries, and what it signs them
 *  with: the secret for an owner or admin only, since it lets its holder
 *  sign deliveries. */
async function webhookSetup(ctx: StudioContext, target: ChannelTarget) {
  await integrationOf(ctx, target);
  const signingSecret = hasAdminRole(ctx.access.getRole())
    ? await ctx.storage.jiraIntegrations.ensureWebhookSigningSecret(
        target.organizationId,
      )
    : null;
  return {
    webhook_url: `${ctx.baseUrl.replace(/\/+$/, "")}/api/_channels/native/jira/${encodeURIComponent(target.connectionId)}/webhook`,
    signing_secret: signingSecret,
  };
}

/** Status reads in flight at once: a board's columns name each status by id. */
const STATUS_READS = 4;

/** The selected boards' columns with the status names each groups, left
 *  to right: what an `issue_transitioned` trigger names. */
async function listStatuses(ctx: StudioContext, site: JiraSite) {
  const boardIds = await ctx.storage.jiraIntegrations.selectedBoardIds(
    site.channel.organizationId,
    site.channel.connectionId,
  );
  return {
    boards: await mapBounded(boardIds, STATUS_READS, async (id) => ({
      conversation_id: `board:${id}`,
      columns: await site.client.getBoardColumns(id),
    })),
  };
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
  dropCachedBoards(target.connectionId);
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

export const MAX_COMMENT_LENGTH = 50_000;
export const MAX_SEARCH_RESULTS = 100;

/** The last line of a comment or description Studio writes for a person. */
const AUTHOR_FOOTER = (name: string | null) =>
  name ? `via deco Studio, by ${name}` : "via deco Studio";

/** The channel connection a Jira write lands in, to read it back into. */
export interface JiraChannel {
  channels: ChannelsStorage;
  /** What the read-back is written through (`ingestChannelEvents`). */
  db: Kysely<Database>;
  organizationId: string;
  connectionId: string;
  /** Normalized (`normalizeSiteUrl`), as ingestion links issues. */
  siteUrl: string;
}

const errorText = (err: unknown) =>
  err instanceof Error ? err.message : String(err);

/**
 * Read the issue back into the channel after a write, so its thread shows
 * the change before Jira's webhook arrives. Logged, never thrown: the write
 * already happened.
 */
export async function ingestAfterWrite(
  client: JiraClient,
  channel: JiraChannel | null,
  issue: string,
): Promise<void> {
  if (!channel) return;
  try {
    const result = await ingestJiraIssue(
      { channels: channel.channels, db: channel.db, client },
      channel,
      issue,
    );
    if (result.errors.length) {
      console.warn(
        `[jira-channel] connection ${channel.connectionId}: boards skipped after a write: ${result.errors.join("; ")}`,
      );
    }
  } catch (err) {
    console.warn(
      `[jira-channel] connection ${channel.connectionId}: reading back issue ${issue} failed: ${errorText(err)}`,
    );
  }
}

/**
 * A comment from markdown; `/app/org/output/…` images it references are
 * uploaded from the run's outputs when `files` is true.
 */
export async function commentOnIssue(
  ctx: StudioContext,
  client: JiraClient,
  issue: string,
  markdown: string,
  { footer, files }: { footer?: string; files: boolean },
): Promise<{ id: string; embeddedImages: string[] }> {
  const media = await uploadCommentImages({
    client,
    orgFs: files ? ctx.orgFs : null,
    issueIdOrKey: issue,
    threadId: taskRunContextStore.getStore()?.threadId ?? null,
    markdown,
  });
  const { id } = await client.addComment(issue, markdown, { media, footer });
  return { id, embeddedImages: [...media.keys()] };
}

/** Jira never sets a status: it runs the transition that reaches it. */
export async function transitionIssue(
  client: JiraClient,
  issue: string,
  to: string,
): Promise<{ status: string }> {
  const transitions = await client.listTransitions(issue);
  const wanted = to.trim().toLowerCase();
  const match = transitions.find(
    (t) =>
      t.id === to.trim() ||
      t.to.name.toLowerCase() === wanted ||
      t.name.toLowerCase() === wanted,
  );
  if (!match) {
    throw new Error(
      `The issue cannot move to "${to}" from here — reachable: ${
        transitions.map((t) => t.to.name).join(", ") || "none"
      }`,
    );
  }
  await client.transitionIssue(issue, match.id);
  return { status: match.to.name };
}

/** Assign to an account, to the person with an email, or unassign (`null`). */
async function assignIssue(
  client: JiraClient,
  issue: string,
  who: { accountId: string | null } | { email: string },
): Promise<{ accountId: string | null }> {
  const accountId =
    "email" in who ? await client.findUserByEmail(who.email) : who.accountId;
  if ("email" in who && !accountId) {
    throw new Error(
      `No Jira user this integration can see has the email ${who.email}`,
    );
  }
  await client.assignIssue(issue, accountId);
  return { accountId };
}

/**
 * A web link on the issue. `key` makes it idempotent per issue: posting the
 * same one again updates that link.
 */
export async function addRemoteLink(
  client: JiraClient,
  issue: string,
  link: { url: string; title: string; summary?: string; key?: string },
): Promise<{ id: number }> {
  let url: URL;
  try {
    url = new URL(link.url);
  } catch {
    throw new Error(`"${link.url}" is not an absolute URL`);
  }
  if (url.protocol !== "https:" && url.protocol !== "http:") {
    throw new Error(`${url.protocol} is not a linkable scheme`);
  }
  return client.addRemoteLink(issue, {
    url: url.toString(),
    title: link.title,
    ...(link.summary ? { summary: link.summary } : {}),
    // Scoped to the issue so two issues' "preview" links never collide.
    ...(link.key ? { globalId: `studio-${issue}-${link.key}` } : {}),
  });
}

/**
 * A board's scope: as its conversation caches it while fresh (ingestion's
 * rule), else read from Jira.
 */
export async function boardScopeJql(
  client: JiraClient,
  channel: JiraChannel | null,
  boardId: string,
): Promise<string> {
  if (channel) {
    const row = (
      await channel.channels.listConversationRaws(
        channel.organizationId,
        channel.connectionId,
      )
    ).find((r) => r.id === `board:${boardId}`);
    const cached = cachedBoardScope(row?.raw, new Date());
    if (cached) return cached.scopeJql;
  }
  return client.getBoardScopeJql(boardId);
}

interface FoundIssue {
  id: string;
  key: string;
  url: string;
  summary: string;
  status: string;
  type: string | null;
  updated: string;
}

/** A JQL condition narrowed to a scope, each issue once. */
export async function searchIssues(
  client: JiraClient,
  siteUrl: string,
  scopeJql: string,
  jql: string,
  limit: number,
): Promise<{ issues: FoundIssue[]; truncated: boolean }> {
  const page = await client.searchIssues({ jql: narrowJql(scopeJql, jql) });
  const seen = new Set<string>();
  const unique = page.issues.filter(
    (issue) => !seen.has(issue.key) && seen.add(issue.key),
  );
  return {
    issues: unique.slice(0, limit).map((issue) => ({
      id: issue.id,
      key: issue.key,
      url: issueUrl(siteUrl, issue.key),
      summary: issue.fields.summary,
      status: issue.fields.status.name,
      type: issue.fields.issuetype?.name ?? null,
      updated: issue.fields.updated,
    })),
    truncated: unique.length > limit || page.nextPageToken !== null,
  };
}

/**
 * An issue of `issueType` in the project. `fields` builds the rest from
 * what the type takes, and may refuse before anything is written.
 */
export async function createIssue(
  client: JiraClient,
  params: {
    projectKey: string;
    issueType: string;
    summary: string;
    description?: string;
    footer?: string;
    fields?: (
      meta: JiraCreateMeta,
    ) => Record<string, unknown> | Promise<Record<string, unknown>>;
  },
): Promise<{ id: string; key: string }> {
  const meta = await client.getCreateMeta(params.projectKey, params.issueType);
  return client.createIssue({
    projectKey: params.projectKey,
    issueTypeId: meta.issueTypeId,
    summary: params.summary,
    description: params.description,
    footer: params.footer,
    fields: (await params.fields?.(meta)) ?? {},
  });
}

// ---------------------------------------------------------------------------
// The channel actions.
// ---------------------------------------------------------------------------

/** When `create_issue` names no type. */
const DEFAULT_ISSUE_TYPE = "Task";

const NOT_ITS_ISSUE =
  "That issue isn't on that board in Studio, or hasn't reached it yet: try again in a minute.";

interface JiraSite {
  client: JiraClient;
  channel: JiraChannel;
}

const Conversation = z
  .string()
  .regex(/^board:\d+$/)
  .describe("The board's conversation id (`board:<id>`).");
const Issue = z
  .string()
  .regex(/^issue:\d+$/)
  .describe("The issue's root message id (`issue:<id>`).");
const Label = z
  .string()
  .min(1)
  .max(255)
  .regex(/^\S+$/, "A Jira label has no spaces");

/** The stored issue a root message stands for; Jira takes the id where the key is unknown. */
async function issueOf(
  site: JiraSite,
  conversationId: string,
  messageId: string,
): Promise<{ id: string; key: string }> {
  const { channel } = site;
  const raw = await channel.channels.messageRaw(
    channel.organizationId,
    channel.connectionId,
    conversationId,
    messageId,
  );
  if (!raw) throw new Error(NOT_ITS_ISSUE);
  const id = messageId.slice("issue:".length);
  return { id, key: typeof raw.key === "string" && raw.key ? raw.key : id };
}

/**
 * Who the footer names: whoever asked for a send made on their behalf (a
 * channel added with a key, `askedBy` in `index.ts`), else the person acting.
 * By their Studio name when the caller's own org knows it; never by email,
 * since the footer lands in a Jira site people outside the org may read.
 */
async function actingName(
  ctx: StudioContext,
  actor: WorkerActor,
): Promise<string | null> {
  const who = actor.onBehalfOf?.replace(/ \(org [^)]*\)$/, "") ?? actor.viewer;
  const user = ctx.auth.user;
  if (user?.name && user.email?.toLowerCase() === who.toLowerCase()) {
    return user.name;
  }
  const orgId = ctx.organization?.id;
  if (orgId && who.includes("@")) {
    const member = await ctx.storage.channels
      .memberByEmail(orgId, who)
      .catch(() => null);
    if (member?.name) return member.name;
  }
  return who.includes("@") ? null : who;
}

/**
 * A share key used directly reads no organization's files (as a worker
 * send's `image_path`); a member or a channel added with a key reads the
 * caller's.
 */
const readsFiles = (ctx: StudioContext) =>
  ctx.auth.apiKey?.metadata?.channelsScope === undefined;

/**
 * One channel action, declared once: what Studio checks before running it
 * (`action-binding.ts`), what the caller reads, the arguments it takes, and
 * what it runs. `jiraProvider`'s inventory, its tools and its dispatch all
 * come from these. `On` is what the action runs against.
 */
interface JiraAction<On> {
  spec: ActionSpec;
  description: string;
  input: z.ZodType<Record<string, unknown>>;
  /** Called with `input`'s output (`parse`). */
  run(
    ctx: StudioContext,
    on: On,
    args: Record<string, unknown>,
    actor: WorkerActor,
  ): Promise<unknown>;
}

function action<On, S extends z.ZodType<Record<string, unknown>>>(
  spec: ActionSpec,
  description: string,
  input: S,
  run: (
    ctx: StudioContext,
    on: On,
    args: z.output<S>,
    actor: WorkerActor,
  ) => Promise<unknown>,
): JiraAction<On> {
  return {
    spec,
    description,
    input,
    run: (ctx, on, args, actor) => run(ctx, on, args as z.output<S>, actor),
  };
}

type ActionGroup = Record<string, Omit<JiraAction<unknown>, "run">>;

/** The groups' specs, for `action-binding.ts`. */
const specsOf = (...groups: ActionGroup[]): ActionInventory =>
  Object.fromEntries(
    groups.flatMap((group) =>
      Object.entries(group).map(([name, a]) => [name, a.spec]),
    ),
  );

/** The groups' tools, each schema from its arguments. */
const toolsOf = (...groups: ActionGroup[]): WorkerTool[] =>
  groups.flatMap((group) =>
    Object.entries(group).map(([name, a]) => ({
      name,
      description: a.description,
      inputSchema: z.toJSONSchema(a.input, { io: "input" }),
    })),
  );

/**
 * The setup actions (`channels:manage`), on the site's own credential: none
 * takes an account argument.
 */
const SETUP_ACTIONS: Record<string, JiraAction<ChannelTarget>> = {
  list_boards: action(
    { scope: "channels:manage", args: ["refresh"] },
    "The Jira boards the site's credential sees (at most 1000), with whether each is selected as a conversation of this channel. Read again from Jira with `refresh`; otherwise what was read in the last five minutes.",
    z.object({ refresh: z.boolean().optional() }).strict(),
    (ctx, target, args) => listBoards(ctx, target, args.refresh === true),
  ),
  save_board_selection: action(
    { scope: "channels:manage", args: ["board_ids"] },
    "Pick the boards this channel holds, by id (list_boards): each becomes a conversation `board:<id>`, and a newly picked one gets its last 90 days of issues. A board left out stops being read; its messages are kept and come back if it is picked again.",
    z
      .object({
        board_ids: z
          .array(
            z.union([
              z.string().regex(/^\d{1,18}$/),
              z.number().int().positive(),
            ]),
          )
          .max(MAX_SELECTED_BOARDS),
      })
      .strict(),
    (ctx, target, args) => saveBoardSelection(ctx, target, args.board_ids),
  ),
  backfill_board: action(
    {
      scope: "channels:manage",
      conversation: { arg: "conversation_id", shape: BOARD_ID },
      args: ["days"],
    },
    "Read one selected board's issues updated in the last `days` (1 to 3650) again. Asked twice within the hour, the second joins the first.",
    z
      .object({
        conversation_id: z.string().regex(BOARD_ID),
        days: z.number().int().min(1).max(3650),
      })
      .strict(),
    (ctx, target, args) =>
      backfillBoard(ctx, target, args.conversation_id, args.days),
  ),
  webhook_setup: action(
    { scope: "channels:manage", args: [] },
    "The webhook to register in Jira (Settings → System → WebHooks) so Studio hears of a change at once: its URL, and the secret to paste in its Secret field (null for anyone but an owner or admin). Jira's deliveries are taken only signed with that secret.",
    z.object({}).strict(),
    (ctx, target) => webhookSetup(ctx, target),
  ),
  disconnect: action(
    { scope: "channels:manage", args: ["confirm"] },
    "Disconnect the Jira site: its credential and this channel, with everything it brought in, are deleted. Remove the webhook in Jira afterwards.",
    z.object({ confirm: z.literal(true) }).strict(),
    (ctx, target) => disconnect(ctx, target),
  ),
};

const onIssue = z.object({ conversation_id: Conversation, message_id: Issue });

/** A Jira issue's thread, by its root message (`channel-mapper.ts`). */
const JIRA_ISSUE = /^issue:\d+$/;

/** An action on one issue of a board, named by its root message. */
const onIssueSpec = (
  scope: ActionScope,
  args: readonly string[],
): ActionSpec => ({
  scope,
  conversation: {
    arg: "conversation_id",
    message: "message_id",
    shape: BOARD_ID,
    root: JIRA_ISSUE,
  },
  args,
});

/**
 * The send and read actions: the board's conversation is checked against
 * the connection and, where an issue is named, its root message against
 * the board.
 */
const ISSUE_ACTIONS: Record<string, JiraAction<JiraSite>> = {
  send_message: action(
    {
      scope: "channels:send",
      conversation: {
        arg: "conversation_id",
        message: "thread",
        shape: BOARD_ID,
        root: JIRA_ISSUE,
      },
      args: ["text"],
      share: ["text"],
    },
    "Comment on an issue of the board: `thread` is its root message. Markdown is rendered as Jira rich text; the comment ends with a line naming you. Returns the comment's message id.",
    z.object({
      conversation_id: Conversation,
      thread: Issue,
      text: z.string().min(1).max(MAX_COMMENT_LENGTH),
    }),
    async (ctx, site, args, actor) => {
      const issue = await issueOf(site, args.conversation_id, args.thread);
      const { id, embeddedImages } = await commentOnIssue(
        ctx,
        site.client,
        issue.key,
        args.text,
        {
          footer: AUTHOR_FOOTER(await actingName(ctx, actor)),
          files: readsFiles(ctx),
        },
      );
      await ingestAfterWrite(site.client, site.channel, issue.id);
      return {
        ok: true,
        id: commentMessageId(id),
        embedded_images: embeddedImages,
      };
    },
  ),
  transition_issue: action(
    onIssueSpec("channels:send", ["to"]),
    "Move an issue to another status, by the status's name (case-insensitive) or a transition id from list_transitions.",
    onIssue.extend({ to: z.string().trim().min(1).max(255) }),
    async (_ctx, site, args) => {
      const issue = await issueOf(site, args.conversation_id, args.message_id);
      const result = await transitionIssue(site.client, issue.key, args.to);
      await ingestAfterWrite(site.client, site.channel, issue.id);
      return { ok: true, ...result };
    },
  ),
  assign_issue: action(
    onIssueSpec("channels:send", ["account_id", "email"]),
    "Assign an issue to a Jira account (`account_id`, as people appear when you read an issue) or to the person with an `email`, or unassign it with `account_id: null`.",
    onIssue
      .extend({
        account_id: z.string().min(1).max(128).nullable().optional(),
        email: z.email().max(254).optional(),
      })
      .refine(
        (a) => (a.account_id !== undefined) !== (a.email !== undefined),
        "Pass either account_id (null to unassign) or email",
      ),
    async (_ctx, site, args) => {
      const issue = await issueOf(site, args.conversation_id, args.message_id);
      const { accountId } = await assignIssue(
        site.client,
        issue.key,
        args.email !== undefined
          ? { email: args.email }
          : { accountId: args.account_id ?? null },
      );
      await ingestAfterWrite(site.client, site.channel, issue.id);
      return { ok: true, account_id: accountId };
    },
  ),
  edit_labels: action(
    onIssueSpec("channels:send", ["add", "remove"]),
    "Add and remove labels on an issue.",
    onIssue
      .extend({
        add: z.array(Label).max(50).default([]),
        remove: z.array(Label).max(50).default([]),
      })
      .refine(
        (a) => a.add.length + a.remove.length > 0,
        "Name a label to add or remove",
      ),
    async (_ctx, site, args) => {
      const issue = await issueOf(site, args.conversation_id, args.message_id);
      await site.client.editLabels(issue.key, args);
      await ingestAfterWrite(site.client, site.channel, issue.id);
      return { ok: true, added: args.add, removed: args.remove };
    },
  ),
  create_issue: action(
    {
      scope: "channels:send",
      conversation: { arg: "conversation_id", shape: BOARD_ID },
      args: ["summary", "description", "issuetype", "labels", "parent"],
    },
    `Create an issue in the board's project. \`issuetype\` is the type's name as the Jira API names it (default ${DEFAULT_ISSUE_TYPE}); the error lists the project's types. \`parent\` is the root message of an issue of this board. The description ends with a line naming you.`,
    z.object({
      conversation_id: Conversation,
      summary: z.string().trim().min(1).max(255),
      description: z.string().min(1).max(MAX_COMMENT_LENGTH),
      issuetype: z.string().trim().min(1).max(255).optional(),
      labels: z.array(Label).max(50).optional(),
      parent: Issue.optional(),
    }),
    async (ctx, site, args, actor) => {
      const boardId = args.conversation_id.slice("board:".length);
      const parent = args.parent
        ? await issueOf(site, args.conversation_id, args.parent)
        : null;
      const projectKey = await site.client.getBoardProjectKey(boardId);
      const created = await createIssue(site.client, {
        projectKey,
        issueType: args.issuetype ?? DEFAULT_ISSUE_TYPE,
        summary: args.summary,
        description: args.description,
        footer: AUTHOR_FOOTER(await actingName(ctx, actor)),
        fields: () => ({
          ...(args.labels?.length ? { labels: args.labels } : {}),
          ...(parent ? { parent: { key: parent.key } } : {}),
        }),
      });
      await ingestAfterWrite(site.client, site.channel, created.id);
      return {
        ok: true,
        id: issueThreadId(created.id),
        key: created.key,
        url: issueUrl(site.channel.siteUrl, created.key),
      };
    },
  ),
  add_remote_link: action(
    onIssueSpec("channels:send", ["url", "title"]),
    "Put a web link on an issue (its pull request, a preview): what a person clicks on the card.",
    onIssue.extend({
      url: z.string().min(1).max(2000),
      title: z.string().min(1).max(255),
    }),
    async (_ctx, site, args) => {
      const issue = await issueOf(site, args.conversation_id, args.message_id);
      const { id } = await addRemoteLink(site.client, issue.key, args);
      return { ok: true, link_id: id };
    },
  ),
  list_transitions: action(
    onIssueSpec("channels:read", []),
    "The statuses an issue can move to from where it is, with each transition's id.",
    onIssue,
    async (_ctx, site, args) => {
      const issue = await issueOf(site, args.conversation_id, args.message_id);
      const transitions = await site.client.listTransitions(issue.key);
      return {
        transitions: transitions.map((t) => ({
          id: t.id,
          name: t.name,
          to: t.to.name,
        })),
      };
    },
  ),
  list_statuses: action(
    { scope: "channels:read", args: [] },
    "The columns of each selected board, left to right, with the status names each groups: the statuses an issue_transitioned trigger names in `to_status` and `from`.",
    z.object({}).strict(),
    (ctx, site) => listStatuses(ctx, site),
  ),
  search_issues: action(
    {
      scope: "channels:read",
      conversation: { arg: "conversation_id", shape: BOARD_ID },
      args: ["jql", "limit"],
    },
    'Find issues on the board with a JQL condition, e.g. `status = "Code Review"` or `text ~ "checkout" ORDER BY updated DESC`: it is narrowed to the board. Each issue comes with its root message id (`message_id`) for the other actions.',
    z.object({
      conversation_id: Conversation,
      jql: z.string().max(2000),
      limit: z.number().int().min(1).max(MAX_SEARCH_RESULTS).default(20),
    }),
    async (_ctx, site, args) => {
      const boardId = args.conversation_id.slice("board:".length);
      const scope = await boardScopeJql(site.client, site.channel, boardId);
      const { issues, truncated } = await searchIssues(
        site.client,
        site.channel.siteUrl,
        scope,
        args.jql,
        args.limit,
      );
      return {
        issues: issues.map(({ id, ...issue }) => ({
          message_id: issueThreadId(id),
          ...issue,
        })),
        truncated,
      };
    },
  ),
};

const TOOLS = toolsOf(SETUP_ACTIONS, ISSUE_ACTIONS);

/** Jira's own refusal (a 4xx) is the channel's: logged, redacted, masked for a key. */
async function refusing<T>(run: () => Promise<T>): Promise<T> {
  try {
    return await run();
  } catch (err) {
    const refusal = jiraRefusalOf(err);
    throw refusal === null ? err : new ChannelRefusal(refusal);
  }
}

async function runAction(
  ctx: StudioContext,
  target: ChannelTarget,
  tool: string,
  args: Record<string, unknown>,
  actor: WorkerActor,
): Promise<unknown> {
  const setup = Object.hasOwn(SETUP_ACTIONS, tool)
    ? SETUP_ACTIONS[tool]
    : undefined;
  if (setup) {
    return setup.run(ctx, target, parse(setup.input, tool, args), actor);
  }
  const run = Object.hasOwn(ISSUE_ACTIONS, tool)
    ? ISSUE_ACTIONS[tool]
    : undefined;
  if (!run) throw new Error(`'${tool}' is an unknown action on jira.`);
  const integration = await integrationOf(ctx, target);
  const site: JiraSite = {
    client: clientOf(integration),
    channel: {
      channels: ctx.storage.channels,
      db: ctx.db,
      organizationId: target.organizationId,
      connectionId: target.connectionId,
      siteUrl: normalizeSiteUrl(integration.siteUrl),
    },
  };
  return run.run(ctx, site, parse(run.input, tool, args), actor);
}

/**
 * A Jira delivery's id: the hash of its signed body. Jira signs no id of
 * its own (its `X-Atlassian-Webhook-Identifier` header is unsigned), and
 * the body carries the event's time and ids, so the same bytes are the
 * same event: a redelivery joins its run.
 */
export function jiraDeliveryId(rawBody: string): string {
  return createHash("sha256").update(rawBody).digest("hex");
}

/**
 * Whether `header` is Jira's `X-Hub-Signature` of the exact bytes under
 * `secret`: `sha256=<hex HMAC-SHA256>`, compared in constant time. Jira
 * sends it when the webhook was given the integration's signing secret.
 */
export function verifyJiraSignature(
  rawBody: string,
  header: string,
  secret: string,
): boolean {
  return (
    header.startsWith("sha256=") &&
    hmacSha256Matches(secret, rawBody, header.slice("sha256=".length))
  );
}

export const jiraProvider: ChannelProvider = {
  source: "jira",
  runtime: "native",
  credential: "org-integration",
  actions: specsOf(SETUP_ACTIONS, ISSUE_ACTIONS),
  events: JIRA_EVENTS,
  ready: async (ctx, target) => {
    await integrationOf(ctx, target);
  },
  listTools: async () => TOOLS,
  callTool: ({ ctx, target, tool, args, actor }) =>
    refusing(() => runAction(ctx, target, tool, args, actor)),
  // The webhook at `/api/_channels/native/jira/<connection>/webhook`
  // (`webhook_setup`). Jira signs no send time: a delivery is named by its
  // signed body (`jiraDeliveryId`).
  webhookCredential: async (ctx, target) => {
    const integration = await ctx.storage.jiraIntegrations.getByConnection(
      target.organizationId,
      target.connectionId,
    );
    if (!integration) return null;
    const secret =
      await ctx.storage.jiraIntegrations.getWebhookSigningSecret(
        integration.id,
      );
    return secret ? { webhook_secret: secret } : null;
  },
  // The path names no secret, so only a signed delivery is taken in.
  verifyWebhook: async ({ rawBody, headers }, credential) => {
    const secret = credential?.webhook_secret;
    const signature = headers.get("x-hub-signature");
    return secret &&
      signature &&
      verifyJiraSignature(rawBody, signature, secret)
      ? { ok: true, deliveryId: jiraDeliveryId(rawBody) }
      : { ok: false };
  },
  // An issue, comment or attachment event, or a status change: the rest
  // (sprints, worklogs, ...) starts no run.
  acceptsWebhook: (payload) =>
    parseChannelWebhook(payload) !== null ||
    parseWebhookTransition(payload) !== null,
  // Each run re-reads its issue whole: one at a time per issue.
  webhookSerial: (payload) => {
    const event = parseChannelWebhook(payload);
    const issueId =
      event && "issueId" in event
        ? event.issueId
        : (parseWebhookTransition(payload)?.issueId ?? null);
    return issueId ? `issue:${issueId}` : null;
  },
  handleWebhook: (payload, { target }) =>
    jiraDeliveryEvents(requireJiraChannelRuntime(), target, payload),
  afterWebhookStored: afterJiraEventsStored,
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
