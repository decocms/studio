import { orgFlagEnabled } from "@decocms/shared/organization/schema";
import { z } from "zod";
import { ConflictError } from "@/core/conflict-error";
import { defineTool } from "@/core/define-tool";
import {
  getUserId,
  requireAuth,
  requireOrganization,
  type StudioContext,
} from "@/core/studio-context";
import {
  type ChannelReadScope,
  LabelKeySchema,
  LabelValueSchema,
} from "@/storage/channels";
import {
  CONNECT_SOURCES,
  type ConnectAdapter,
  ConnectStatusSchema,
  ConnectTargetSchema,
  connectAdapter,
  type WorkerCall,
} from "./connect";
import {
  CONNECT_TTL_MS,
  mintConnectToken,
  verifyConnectToken,
} from "./connect-token";
import {
  actionAllowed,
  callWorkerTool,
  listWorkerTools,
  scopeOf,
} from "./worker";

const SOURCES = [
  "whatsapp",
  "discord",
  "slack",
  "grain",
  "gchat",
  "teams",
] as const;

const ConnectionSchema = z.object({
  id: z.string(),
  source: z.string(),
  external_id: z.string(),
  name: z.string().nullable(),
  kind: z.string().nullable(),
  created_by: z.string().nullable(),
  created_at: z.string(),
  updated_at: z.string(),
  last_event_at: z.string().nullable(),
});

const LabelSchema = z.object({
  key_id: z.string(),
  key: z.string(),
  value_id: z.string(),
  value: z.string(),
});

const VisibilitySchema = z.enum(["internal", "external"]);

const ConversationSchema = z.object({
  connection_id: z.string(),
  id: z.string(),
  kind: z.string(),
  title: z.string().nullable(),
  parent_id: z.string().nullable(),
  space: z.string().nullable(),
  started_at: z.string().nullable(),
  last_message_at: z.string().nullable(),
  /** internal: only this org; external: also share keys for one of its labels. */
  visibility: VisibilitySchema,
  labels: z.array(LabelSchema),
});

const MessageSchema = z.object({
  connection_id: z.string(),
  conversation_id: z.string(),
  id: z.string(),
  author_id: z.string().nullable(),
  author_name: z.string().nullable(),
  ts: z.string(),
  text: z.string().nullable(),
  derived_text: z.string().nullable(),
  kind: z.string().nullable(),
  reply_to: z.string().nullable(),
  thread_id: z.string().nullable(),
  attachments: z.unknown(),
  offset_ms: z.number().nullable(),
  duration_ms: z.number().nullable(),
  edited_at: z.string().nullable(),
  deleted_at: z.string().nullable(),
  /** Sensitive at the source: no content was kept, say so instead. */
  withheld: z.boolean(),
});

const limit = (max: number) => z.number().int().min(1).max(max).default(50);

const LabelValueIds = z.array(z.string().min(1).max(100)).min(1).max(50);

/** What `CHANNELS_SHARE_KEY_CREATE` writes in a key's metadata. */
const ChannelsScopeSchema = z.object({
  labelValueIds: z.array(z.string().min(1).max(100)).max(50),
  visibility: z.literal("external"),
});

/** The read-only tools a share key gets, and nothing else. */
const SHARE_KEY_TOOLS = [
  "CHANNELS_CONNECTION_LIST",
  "CHANNELS_CONNECTION_GET",
  "CHANNELS_CONVERSATION_LIST",
  "CHANNELS_MESSAGE_LIST",
  "CHANNELS_MESSAGE_SEARCH",
  "CHANNELS_LABEL_LIST",
];

/**
 * The narrowing a share key carries (`metadata.channelsScope`), or null for a
 * caller without one. Malformed narrowing reads nothing, never everything.
 */
function readScopeOf(ctx: StudioContext): ChannelReadScope | null {
  const raw = ctx.auth.apiKey?.metadata?.channelsScope;
  if (raw === undefined) return null;
  const parsed = ChannelsScopeSchema.safeParse(raw);
  return { labelValueIds: parsed.success ? parsed.data.labelValueIds : [] };
}

/** Access first, then the product flag: the flag never widens access. */
async function channelsOrg(ctx: StudioContext) {
  requireAuth(ctx);
  const org = requireOrganization(ctx);
  await ctx.access.check();
  const settings = await ctx.storage.organizationSettings.get(org.id);
  if (!orgFlagEnabled(settings?.flags, "channels_enabled")) {
    throw new Error("Channels are not enabled for this organization");
  }
  return org;
}

/** A read, narrowed by the caller's share key when it holds one. */
async function channelsRead(ctx: StudioContext) {
  const org = await channelsOrg(ctx);
  return { org, scope: readScopeOf(ctx) };
}

/**
 * A connection as a share key sees it: which channel it is, not the owning
 * org's account id, name or who created it.
 */
function forScope<
  T extends {
    external_id: string;
    name: string | null;
    created_by: string | null;
  },
>(connection: T, scope: ChannelReadScope | null): T {
  return scope
    ? { ...connection, external_id: "", name: null, created_by: null }
    : connection;
}

/** A change: never through a share key, whatever its permissions say. */
async function channelsWrite(ctx: StudioContext) {
  const org = await channelsOrg(ctx);
  if (readScopeOf(ctx)) {
    throw new Error("A shared channels key can only read.");
  }
  return org;
}

const NOT_FOUND = "Channel connection not found";

export const CHANNELS_CONNECTION_CREATE = defineTool({
  name: "CHANNELS_CONNECTION_CREATE",
  description:
    "Connect an account at a channel source (a WhatsApp number, a Discord bot…) so its worker can push conversations into Studio. Returns the worker's ingestion token, shown only this once.",
  annotations: {
    title: "Create Channel Connection",
    readOnlyHint: false,
    destructiveHint: false,
    idempotentHint: false,
    openWorldHint: false,
  },
  inputSchema: z.object({
    source: z.enum(SOURCES),
    external_id: z.string().trim().min(1).max(512),
    name: z.string().trim().min(1).max(200).optional(),
    kind: z.string().trim().min(1).max(64).optional(),
  }),
  outputSchema: z.object({ connection: ConnectionSchema, token: z.string() }),
  handler: async (input, ctx) => {
    const org = await channelsWrite(ctx);
    const created = await ctx.storage.channels.createConnection({
      organizationId: org.id,
      source: input.source,
      externalId: input.external_id,
      name: input.name,
      kind: input.kind,
      createdBy: getUserId(ctx) ?? null,
    });
    if (!created) {
      throw new ConflictError(
        "This account is already connected in this organization.",
      );
    }
    return created;
  },
});

export const CHANNELS_CONNECTION_ROTATE_TOKEN = defineTool({
  name: "CHANNELS_CONNECTION_ROTATE_TOKEN",
  description:
    "Issue a new ingestion token for a channel connection. The old token stops working at once; the new one is shown only this once.",
  annotations: {
    title: "Rotate Channel Token",
    readOnlyHint: false,
    destructiveHint: true,
    idempotentHint: false,
    openWorldHint: false,
  },
  inputSchema: z.object({ id: z.string().min(1).max(100) }),
  outputSchema: z.object({ token: z.string() }),
  handler: async (input, ctx) => {
    const org = await channelsWrite(ctx);
    const token = await ctx.storage.channels.rotateToken(org.id, input.id);
    if (!token) throw new Error(NOT_FOUND);
    return { token };
  },
});

export const CHANNELS_CONNECTION_LIST = defineTool({
  name: "CHANNELS_CONNECTION_LIST",
  description: "List the organization's channel connections.",
  annotations: {
    title: "List Channel Connections",
    readOnlyHint: true,
    destructiveHint: false,
    idempotentHint: true,
    openWorldHint: false,
  },
  inputSchema: z.object({}),
  outputSchema: z.object({ connections: z.array(ConnectionSchema) }),
  handler: async (_, ctx) => {
    const { org, scope } = await channelsRead(ctx);
    const connections = await ctx.storage.channels.listConnections(
      org.id,
      scope,
    );
    return { connections: connections.map((c) => forScope(c, scope)) };
  },
});

export const CHANNELS_CONNECTION_GET = defineTool({
  name: "CHANNELS_CONNECTION_GET",
  description:
    "Get a channel connection: how many conversations, messages and people it holds, its last event, and where its copy from the channels hub stands.",
  annotations: {
    title: "Get Channel Connection",
    readOnlyHint: true,
    destructiveHint: false,
    idempotentHint: true,
    openWorldHint: false,
  },
  inputSchema: z.object({ id: z.string().min(1).max(100) }),
  outputSchema: z.object({
    connection: ConnectionSchema,
    counts: z.object({
      conversations: z.number(),
      messages: z.number(),
      people: z.number(),
    }),
    last_event_at: z.string().nullable(),
    sync: z.object({
      linked_at: z.string().nullable(),
      source_cursor_at: z.string().nullable(),
      last_error: z.string().nullable(),
    }),
  }),
  handler: async (input, ctx) => {
    const { org, scope } = await channelsRead(ctx);
    const detail = await ctx.storage.channels.getConnection(
      org.id,
      input.id,
      scope,
    );
    if (!detail) throw new Error(NOT_FOUND);
    return { ...detail, connection: forScope(detail.connection, scope) };
  },
});

export const CHANNELS_CONNECTION_DELETE = defineTool({
  name: "CHANNELS_CONNECTION_DELETE",
  description:
    "Delete a channel connection with every conversation, person and message it brought in. Its token stops working.",
  annotations: {
    title: "Delete Channel Connection",
    readOnlyHint: false,
    destructiveHint: true,
    idempotentHint: true,
    openWorldHint: false,
  },
  inputSchema: z.object({ id: z.string().min(1).max(100) }),
  outputSchema: z.object({ deleted: z.boolean() }),
  handler: async (input, ctx) => {
    const org = await channelsWrite(ctx);
    return {
      deleted: await ctx.storage.channels.deleteConnection(org.id, input.id),
    };
  },
});

export const CHANNELS_CONVERSATION_LIST = defineTool({
  name: "CHANNELS_CONVERSATION_LIST",
  description:
    "List channel conversations, newest activity first, with their visibility and labels. Filter by connection, by a piece of the title, or by label values (any of them, ids from CHANNELS_LABEL_LIST); page with the returned cursor.",
  annotations: {
    title: "List Channel Conversations",
    readOnlyHint: true,
    destructiveHint: false,
    idempotentHint: true,
    openWorldHint: false,
  },
  inputSchema: z.object({
    connection_id: z.string().min(1).max(100).optional(),
    query: z.string().trim().min(1).max(200).optional(),
    label_value_ids: LabelValueIds.optional(),
    limit: limit(200),
    cursor: z.string().max(2000).optional(),
  }),
  outputSchema: z.object({
    conversations: z.array(ConversationSchema),
    next_cursor: z.string().nullable(),
  }),
  handler: async (input, ctx) => {
    const { org, scope } = await channelsRead(ctx);
    const page = await ctx.storage.channels.listConversations(
      org.id,
      {
        connectionId: input.connection_id,
        query: input.query,
        labelValueIds: input.label_value_ids,
        limit: input.limit,
        cursor: input.cursor,
      },
      scope,
    );
    return {
      conversations: page.conversations,
      next_cursor: page.nextCursor,
    };
  },
});

export const CHANNELS_MESSAGE_LIST = defineTool({
  name: "CHANNELS_MESSAGE_LIST",
  description:
    "Read a channel conversation's messages, newest first. Pass the returned `next_before` as `before` for older ones.",
  annotations: {
    title: "List Channel Messages",
    readOnlyHint: true,
    destructiveHint: false,
    idempotentHint: true,
    openWorldHint: false,
  },
  inputSchema: z.object({
    connection_id: z.string().min(1).max(100),
    conversation_id: z.string().min(1).max(512),
    limit: limit(500),
    before: z.string().max(2000).optional(),
  }),
  outputSchema: z.object({
    messages: z.array(MessageSchema),
    next_before: z.string().nullable(),
  }),
  handler: async (input, ctx) => {
    const { org, scope } = await channelsRead(ctx);
    const page = await ctx.storage.channels.listMessages(
      org.id,
      {
        connectionId: input.connection_id,
        conversationId: input.conversation_id,
        limit: input.limit,
        before: input.before,
      },
      scope,
    );
    return { messages: page.messages, next_before: page.nextBefore };
  },
});

export const CHANNELS_MESSAGE_SEARCH = defineTool({
  name: "CHANNELS_MESSAGE_SEARCH",
  description:
    "Full-text search over channel messages (their text and transcriptions), newest first. Accepts web-search syntax: quotes, OR, -word. Narrow by connection or by label values (any of them).",
  annotations: {
    title: "Search Channel Messages",
    readOnlyHint: true,
    destructiveHint: false,
    idempotentHint: true,
    openWorldHint: false,
  },
  inputSchema: z.object({
    query: z.string().trim().min(1).max(500),
    connection_id: z.string().min(1).max(100).optional(),
    label_value_ids: LabelValueIds.optional(),
    limit: limit(200),
  }),
  outputSchema: z.object({ messages: z.array(MessageSchema) }),
  handler: async (input, ctx) => {
    const { org, scope } = await channelsRead(ctx);
    return {
      messages: await ctx.storage.channels.searchMessages(
        org.id,
        {
          query: input.query,
          connectionId: input.connection_id,
          labelValueIds: input.label_value_ids,
          limit: input.limit,
        },
        scope,
      ),
    };
  },
});

/** The worker behind an org's connection, after access and the flag. */
async function workerSource(ctx: StudioContext, connectionId: string) {
  const org = await channelsWrite(ctx);
  const source = await ctx.storage.channels.connectionSource(
    org.id,
    connectionId,
  );
  if (!source) throw new Error(NOT_FOUND);
  return source;
}

/** The worker acts as the calling person; an API key acts as its creator. */
async function viewerEmail(ctx: StudioContext): Promise<string> {
  const userId = getUserId(ctx);
  const email =
    ctx.auth.user?.email ??
    (userId && (await ctx.storage.users.findById(userId, userId))?.email);
  if (!email) {
    throw new Error(
      "Channel actions run as a person, and this caller has none.",
    );
  }
  return email;
}

const ActionInput = z.object({
  connection_id: z.string().min(1).max(100),
  tool: z.string().min(1).max(200),
  arguments: z.record(z.string(), z.unknown()).default({}),
});

const ActionOutput = z.object({ result: z.unknown() });

async function runAction(
  input: z.infer<typeof ActionInput>,
  ctx: StudioContext,
) {
  const source = await workerSource(ctx, input.connection_id);
  if (!actionAllowed(source, input.tool)) {
    throw new Error(
      `'${input.tool}' isn't an action Studio runs on ${source}. See CHANNELS_ACTION_LIST.`,
    );
  }
  const viewer = await viewerEmail(ctx);
  return {
    result: await callWorkerTool(source, input.tool, input.arguments, viewer),
  };
}

export const CHANNELS_ACTION_LIST = defineTool({
  name: "CHANNELS_ACTION_LIST",
  description:
    "List what a channel connection's worker can do (pair a number, connect a bot, send a message…), with each action's input schema and the capability it needs. Run `channels:send` actions with CHANNELS_ACTION_SEND and the others with CHANNELS_ACTION_CALL.",
  annotations: {
    title: "List Channel Actions",
    readOnlyHint: true,
    destructiveHint: false,
    idempotentHint: true,
    openWorldHint: true,
  },
  inputSchema: z.object({ connection_id: z.string().min(1).max(100) }),
  outputSchema: z.object({
    actions: z.array(
      z.object({
        name: z.string(),
        description: z.string().nullable(),
        scope: z.enum(["channels:send", "connections:manage"]),
        input_schema: z.unknown(),
      }),
    ),
  }),
  handler: async (input, ctx) => ({
    actions: await listWorkerTools(
      await workerSource(ctx, input.connection_id),
    ),
  }),
});

export const CHANNELS_ACTION_CALL = defineTool({
  name: "CHANNELS_ACTION_CALL",
  description:
    "Run one of a channel connection's worker actions that set the channel up (pairing, bots, groups…), as you. Sending goes through CHANNELS_ACTION_SEND.",
  annotations: {
    title: "Run Channel Action",
    readOnlyHint: false,
    destructiveHint: true,
    idempotentHint: false,
    openWorldHint: true,
  },
  inputSchema: ActionInput,
  outputSchema: ActionOutput,
  handler: async (input, ctx) => {
    if (scopeOf(input.tool) === "channels:send") {
      throw new Error(
        `'${input.tool}' sends or changes what was sent: run it with CHANNELS_ACTION_SEND.`,
      );
    }
    return runAction(input, ctx);
  },
});

export const CHANNELS_ACTION_SEND = defineTool({
  name: "CHANNELS_ACTION_SEND",
  description:
    "Send, edit or cancel a message through a channel connection's worker, as you (send_message, update_message, cancel_message, list_outbox). See CHANNELS_ACTION_LIST for their inputs.",
  annotations: {
    title: "Send Through a Channel",
    readOnlyHint: false,
    destructiveHint: true,
    idempotentHint: false,
    openWorldHint: true,
  },
  inputSchema: ActionInput,
  outputSchema: ActionOutput,
  handler: async (input, ctx) => {
    if (scopeOf(input.tool) !== "channels:send") {
      throw new Error(
        `'${input.tool}' isn't a send action: run it with CHANNELS_ACTION_CALL.`,
      );
    }
    return runAction(input, ctx);
  },
});

// ---------------------------------------------------------------------------
// Connecting an account from Studio: start, follow, pick, done.
// ---------------------------------------------------------------------------

const SetupToken = z.string().min(1).max(4000);

const ConnectProgress = ConnectStatusSchema.extend({
  /** What the linked account can bring in; null until it is connected. */
  targets: z.array(ConnectTargetSchema).nullable(),
});

/** The caller's own pairing, as its setup token names it. */
async function connectSession(ctx: StudioContext, setupToken: string) {
  const org = await channelsWrite(ctx);
  const userId = getUserId(ctx);
  const grant =
    userId &&
    verifyConnectToken(setupToken, { organizationId: org.id, userId });
  if (!grant) {
    throw new Error("This setup expired or isn't yours. Start again.");
  }
  const viewer = await viewerEmail(ctx);
  const call: WorkerCall = (tool, args, timeoutMs) =>
    callWorkerTool(grant.source, tool, args, viewer, timeoutMs);
  return { org, userId, grant, call, adapter: connectAdapter(grant.source) };
}

async function progressOf(
  adapter: ConnectAdapter,
  call: WorkerCall,
  account: string,
  status: z.infer<typeof ConnectStatusSchema>,
): Promise<z.infer<typeof ConnectProgress>> {
  if (status.state !== "connected") return { ...status, targets: null };
  try {
    return { ...status, targets: await adapter.targets(call, account) };
  } catch (error) {
    // Just linked: the worker may not have the account's list yet.
    return {
      ...status,
      targets: null,
      message: error instanceof Error ? error.message : String(error),
    };
  }
}

export const CHANNELS_CONNECT_START = defineTool({
  name: "CHANNELS_CONNECT_START",
  description:
    "Start connecting a channel account to this organization from Studio (WhatsApp: the phone number, with country code). Returns a `setup_token` for CHANNELS_CONNECT_STATUS and CHANNELS_CONNECT_SELECT, and where the pairing stands: a `code` to type on the phone and/or a QR to scan. A pairing you already started is resumed.",
  annotations: {
    title: "Start Connecting a Channel",
    readOnlyHint: false,
    destructiveHint: false,
    idempotentHint: false,
    openWorldHint: true,
  },
  inputSchema: z.object({
    source: z.enum(CONNECT_SOURCES),
    handle: z.string().trim().min(1).max(64),
  }),
  outputSchema: z.object({
    setup_token: z.string(),
    expires_at: z.string(),
    status: ConnectProgress,
  }),
  handler: async (input, ctx) => {
    const org = await channelsWrite(ctx);
    const userId = getUserId(ctx);
    if (!userId) {
      throw new Error("Connecting a channel needs a person, not only a key.");
    }
    const adapter = connectAdapter(input.source);
    const handle = adapter.normalizeHandle(input.handle);
    const viewer = await viewerEmail(ctx);
    const call: WorkerCall = (tool, args, timeoutMs) =>
      callWorkerTool(input.source, tool, args, viewer, timeoutMs);
    const { account, status } = await adapter.start(call, handle);
    const expiresAt = Date.now() + CONNECT_TTL_MS;
    return {
      setup_token: mintConnectToken({
        organizationId: org.id,
        userId,
        source: input.source,
        account,
        handle,
        expiresAt,
      }),
      expires_at: new Date(expiresAt).toISOString(),
      status: await progressOf(adapter, call, account, status),
    };
  },
});

export const CHANNELS_CONNECT_STATUS = defineTool({
  name: "CHANNELS_CONNECT_STATUS",
  description:
    "Where a pairing started with CHANNELS_CONNECT_START stands: `starting`, `pairing` (a QR to scan; `code` when a new one had to be made), `connected` (with `targets`, what the account can bring in) or `failed`. Poll about every 3 s.",
  annotations: {
    title: "Channel Connect Status",
    readOnlyHint: false,
    destructiveHint: false,
    idempotentHint: true,
    openWorldHint: true,
  },
  inputSchema: z.object({ setup_token: SetupToken }),
  outputSchema: z.object({ status: ConnectProgress }),
  handler: async (input, ctx) => {
    const { grant, call, adapter } = await connectSession(
      ctx,
      input.setup_token,
    );
    const status = await adapter.status(call, grant.account, grant.handle);
    return {
      status: await progressOf(adapter, call, grant.account, status),
    };
  },
});

export const CHANNELS_CONNECT_SELECT = defineTool({
  name: "CHANNELS_CONNECT_SELECT",
  description:
    "Finish connecting: choose which of the account's `targets` (WhatsApp groups) Studio brings in, by id, and create the channel connection already linked to the hub. Only works once CHANNELS_CONNECT_STATUS says `connected`.",
  annotations: {
    title: "Finish Connecting a Channel",
    readOnlyHint: false,
    destructiveHint: false,
    idempotentHint: true,
    openWorldHint: true,
  },
  inputSchema: z.object({
    setup_token: SetupToken,
    target_ids: z.array(z.string().min(1).max(512)).min(1).max(2000),
    name: z.string().trim().min(1).max(200).optional(),
  }),
  outputSchema: z.object({
    connection: ConnectionSchema,
    saved: z.number(),
  }),
  handler: async (input, ctx) => {
    const { org, userId, grant, call, adapter } = await connectSession(
      ctx,
      input.setup_token,
    );
    const status = await adapter.status(call, grant.account, grant.handle);
    if (status.state !== "connected") {
      throw new Error("This account isn't linked yet.");
    }
    const taken = () =>
      new ConflictError(
        "This account is already connected to another organization.",
      );
    // Before the worker starts indexing for an org that can't have it.
    if (
      await ctx.storage.channels.linkedElsewhere(
        org.id,
        grant.source,
        grant.account,
      )
    ) {
      throw taken();
    }
    const { saved } = await adapter.select(call, grant.account, [
      ...new Set(input.target_ids),
    ]);
    const connection = await ctx.storage.channels.createLinkedConnection({
      organizationId: org.id,
      source: grant.source,
      externalId: grant.account,
      name: input.name ?? adapter.defaultName(grant.handle),
      kind: adapter.kind,
      linkedBy: userId,
    });
    if (!connection) throw taken();
    return { connection, saved };
  },
});

// ---------------------------------------------------------------------------
// Labels and share keys: the owning org decides who else reads what.
// ---------------------------------------------------------------------------

export const CHANNELS_LABEL_LIST = defineTool({
  name: "CHANNELS_LABEL_LIST",
  description:
    "List the organization's channel labels: each key (such as `account`) with its values. Pick from these before creating new ones.",
  annotations: {
    title: "List Channel Labels",
    readOnlyHint: true,
    destructiveHint: false,
    idempotentHint: true,
    openWorldHint: false,
  },
  inputSchema: z.object({}),
  outputSchema: z.object({
    keys: z.array(
      z.object({
        id: z.string(),
        key: z.string(),
        values: z.array(z.object({ id: z.string(), value: z.string() })),
      }),
    ),
  }),
  handler: async (_, ctx) => {
    const { org, scope } = await channelsRead(ctx);
    return { keys: await ctx.storage.channels.listLabels(org.id, scope) };
  },
});

export const CHANNELS_LABEL_CREATE = defineTool({
  name: "CHANNELS_LABEL_CREATE",
  description:
    "Create a channel label key, and a value under it when given. An existing key or value is returned instead of a duplicate.",
  annotations: {
    title: "Create Channel Label",
    readOnlyHint: false,
    destructiveHint: false,
    idempotentHint: true,
    openWorldHint: false,
  },
  inputSchema: z.object({
    key: LabelKeySchema,
    value: LabelValueSchema.optional(),
  }),
  outputSchema: z.object({
    key: z.object({ id: z.string(), key: z.string() }),
    value: z.object({ id: z.string(), value: z.string() }).nullable(),
  }),
  handler: async (input, ctx) => {
    const org = await channelsWrite(ctx);
    return ctx.storage.channels.createLabel(org.id, input);
  },
});

export const CHANNELS_LABEL_DELETE = defineTool({
  name: "CHANNELS_LABEL_DELETE",
  description:
    "Delete a channel label value, or a whole key with its values. Conversations lose it, and share keys stop reading through it.",
  annotations: {
    title: "Delete Channel Label",
    readOnlyHint: false,
    destructiveHint: true,
    idempotentHint: true,
    openWorldHint: false,
  },
  inputSchema: z.union([
    z.object({ value_id: z.string().min(1).max(100) }),
    z.object({ key_id: z.string().min(1).max(100) }),
  ]),
  outputSchema: z.object({ deleted: z.boolean() }),
  handler: async (input, ctx) => {
    const org = await channelsWrite(ctx);
    return {
      deleted: await ctx.storage.channels.deleteLabel(
        org.id,
        "value_id" in input
          ? { valueId: input.value_id }
          : { keyId: input.key_id },
      ),
    };
  },
});

export const CHANNELS_CONVERSATION_LABEL = defineTool({
  name: "CHANNELS_CONVERSATION_LABEL",
  description:
    "Add or remove label values on a channel conversation and set its visibility (external = readable by share keys for one of its labels). Labels and visibility a connected hub keeps come back on its next pass.",
  annotations: {
    title: "Label Channel Conversation",
    readOnlyHint: false,
    destructiveHint: false,
    idempotentHint: true,
    openWorldHint: false,
  },
  inputSchema: z.object({
    connection_id: z.string().min(1).max(100),
    conversation_id: z.string().min(1).max(512),
    add: z.array(z.string().min(1).max(100)).max(50).default([]),
    remove: z.array(z.string().min(1).max(100)).max(50).default([]),
    visibility: VisibilitySchema.optional(),
  }),
  outputSchema: z.object({
    visibility: VisibilitySchema,
    labels: z.array(LabelSchema),
  }),
  handler: async (input, ctx) => {
    const org = await channelsWrite(ctx);
    const result = await ctx.storage.channels.labelConversation(org.id, {
      connectionId: input.connection_id,
      conversationId: input.conversation_id,
      add: input.add,
      remove: input.remove,
      visibility: input.visibility,
    });
    if (!result) {
      throw new Error(
        "Conversation not found, or a label value isn't this organization's.",
      );
    }
    return result;
  },
});

export const CHANNELS_SHARE_KEY_CREATE = defineTool({
  name: "CHANNELS_SHARE_KEY_CREATE",
  description:
    "Create an API key another organization can save as an MCP connection to read this organization's external conversations that carry one of the given label values, and nothing else. Revoke it like any API key. The key is shown only this once.",
  annotations: {
    title: "Create Channel Share Key",
    readOnlyHint: false,
    destructiveHint: true,
    idempotentHint: false,
    openWorldHint: false,
  },
  inputSchema: z.object({
    name: z.string().trim().min(1).max(64),
    label_value_ids: LabelValueIds,
    expires_in_days: z.number().int().min(1).max(3650).optional(),
  }),
  outputSchema: z.object({
    id: z.string(),
    name: z.string(),
    key: z.string(),
    expires_at: z.string().nullable(),
  }),
  handler: async (input, ctx) => {
    const org = await channelsWrite(ctx);
    const labelValueIds = [...new Set(input.label_value_ids)];
    const known = await ctx.storage.channels.labelValuesOf(
      org.id,
      labelValueIds,
    );
    if (known.length !== labelValueIds.length) {
      throw new Error("A label value isn't this organization's.");
    }
    const permissions = { self: SHARE_KEY_TOOLS };
    if (!(await ctx.access.canGrant(permissions))) {
      throw new Error(
        "Insufficient privileges: a share key cannot read what you can't.",
      );
    }
    const created = await ctx.boundAuth.apiKey.create({
      name: input.name,
      permissions,
      expiresIn: input.expires_in_days
        ? input.expires_in_days * 24 * 60 * 60
        : undefined,
      metadata: {
        channelsScope: { labelValueIds, visibility: "external" },
        organization: ctx.organization,
      },
    });
    const expiresAt = created.expiresAt
      ? new Date(created.expiresAt).toISOString()
      : null;
    return {
      id: created.id,
      name: created.name ?? input.name,
      key: created.key,
      expires_at: expiresAt,
    };
  },
});
