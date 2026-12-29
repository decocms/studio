import { getDecopilotId } from "@decocms/shared/sdk";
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
  type ChannelConversation,
  type ChannelReadScope,
  type ChannelThreadContext,
  type ChannelVirtualConnection,
  conversationCursorAfter,
  isNativeSource,
  LabelKeySchema,
  LabelValueSchema,
  MAX_LABEL_RULES,
} from "@/storage/channels";
import {
  countWithinBytes,
  cut,
  decodeFeedCursor,
  encodeFeedCursor,
  FEED_TEXT_LIMIT,
  feedBefore,
  feedPositionOf,
} from "@/storage/channels-feed";
import { API_KEY_MAX_EXPIRES_IN_DAYS } from "../../auth/api-key-expiry";
import {
  apiKeyCreators,
  deleteApiKeyForOrganization,
  getApiKeyForOrganization,
  listApiKeysForOrganization,
} from "../../core/sessionless-api-keys";
import { ApiKeyListInputSchema } from "../apiKeys/schema";
import { MEDIA_VOLUME } from "./hub-media";
import {
  type ActionSpec,
  actionOf,
  type BoundAction,
  bindAction,
  boundResult,
  conversationArgs,
  conversationsNamed,
  listedActions,
  outboxLookup,
  ownerOnly,
  picksLookup,
  shareSendResult,
} from "./action-binding";
import {
  ChannelsScopeSchema,
  fileOf,
  mergeConversations,
  mergeMessages,
  openShareKey,
  originFiles,
  resolveVirtual,
  SHARE_KEY_FEED_TOOL,
  SHARE_KEY_SEND_TOOL,
  SHARE_KEY_TOOLS,
  type ShareScope,
  shareKeyMetadata,
  type VirtualOrigin,
  VIRTUAL_FAN_OUT,
  virtualConversation,
  virtualExternalId,
  virtualFileUrl,
  virtualMessages,
  eventReadSource,
} from "./virtual";
import { keepSentGrantMessage } from "./sent-grant-message";
import { Cron } from "croner";
import { normalizeMessages } from "../automations/normalize-messages";
import { followUpInstruction } from "./follow-up-instruction";
import { displaysOf } from "./conversation-display";
import { nativeProviderOf } from "./native";
import { connectChatChannel } from "./native/chat";
import {
  isSharedMailDomain,
  labelRuleValue,
} from "@/storage/channel-label-rules";
import { ChannelPolicySchema, tidyPolicy } from "./policy";
import { effectivePolicy } from "./policy-gate";
import { connectJiraChannel, JiraCredentialsSchema } from "./native/jira";
import {
  type ChannelProvider,
  type ChannelTarget,
  type LiveMessages,
  type LiveUnavailable,
  providerOf,
  runProviderCall,
} from "./provider";
import { CHANNEL_BROKE, CHANNEL_REFUSED, ChannelRefusal } from "./refusal";
import { withSentFile } from "./send-file";
import type { WorkerActor } from "./worker";

const SOURCES = [
  "whatsapp",
  "discord",
  "slack",
  "grain",
  "gchat",
  "teams",
  "jira",
  "chat",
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
  /**
   * Added with a key (CHANNELS_CONNECTION_ADD) instead of a worker: no
   * ingestion token and no setup actions, and its conversations take no
   * labels. Its `last_event_at` is its newest message.
   */
  virtual: z.boolean(),
  /**
   * How the connection authenticates, from its source's provider: a worker
   * posts with the connection's own token (`connection-token`, which can be
   * rotated); a native source is read with a credential the organization
   * saved (`org-integration`), and has no token.
   */
  credential: z.enum(["connection-token", "org-integration"]),
});

/** A connection as the tools show it: with how it authenticates. */
const shown = <T extends { source: string }>(connection: T) => ({
  ...connection,
  credential: providerOf(connection.source).credential,
});

const LabelSchema = z.object({
  key_id: z.string(),
  key: z.string(),
  value_id: z.string(),
  value: z.string(),
});

/**
 * A label on a conversation. `source` says who keeps it there: a person
 * (`manual`), or the channel's source (`ingest`) or a label rule (`rule`),
 * which put it back. `by_rule`: a label rule gives it, whoever else does.
 */
const ConversationLabelSchema = LabelSchema.extend({
  source: z.enum(["manual", "ingest", "rule"]),
  by_rule: z.boolean(),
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
  /**
   * When the connected account stopped receiving it (it left the conversation
   * or is disconnected), so nothing new arrives; null while it does.
   */
  not_receiving_since: z.string().nullable(),
  /** internal: only this org; external: also share keys for one of its labels. */
  visibility: VisibilitySchema,
  /** Only a label rule made it external: it is shared through its `by_rule` labels alone. */
  external_by_rule: z.boolean(),
  /** A person set the visibility, so no label rule changes it. */
  visibility_by_person: z.boolean(),
  labels: z.array(ConversationLabelSchema),
  /** Whether its dispatcher is on (CHANNELS_CONVERSATION_DISPATCHER_SET). */
  dispatcher_enabled: z.boolean(),
  /**
   * What to call it. Its `title` when the source gave one; without one, a 1:1
   * conversation (a DM) is named after the other person in it and any other
   * after the people who wrote there ("Ana, Bruno, Carla +2"); its `id` when
   * nobody is known. `title` stays what the source sent.
   */
  display_title: z.string(),
  /**
   * The other person's picture in a 1:1 conversation, as a path in the org's
   * `home` volume (`/app/org/home/<path>` in a sandbox); null without one,
   * and always null for a share key, which can't read the org's files.
   */
  display_avatar_path: z.string().nullable(),
  /**
   * That picture in a connection added with a key: a Studio address (it
   * starts with `/api/`) read with the caller's own Studio credentials. Null
   * everywhere else.
   */
  display_avatar_url: z.string().nullable(),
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
  /**
   * Each as `{ name, type, size, url }`. One whose file is in the org's files
   * also has `path`, in the `home` volume (`/app/org/home/<path>` in a
   * sandbox); a share key never gets it, since it can't read the org's files.
   * `media.status` says where the file is: `copied`, `pending` (not there
   * yet) or `at_source` (only the source has it). In a connection added with
   * a key, a copied file has no `path`: its `url` is a Studio address (it
   * starts with `/api/`) read with the caller's own Studio credentials.
   */
  attachments: z.unknown(),
  offset_ms: z.number().nullable(),
  duration_ms: z.number().nullable(),
  edited_at: z.string().nullable(),
  deleted_at: z.string().nullable(),
  /** Sensitive at the source: no content was kept, say so instead. */
  withheld: z.boolean(),
  /**
   * The author's picture, as a path in the org's `home` volume
   * (`/app/org/home/<path>` in a sandbox); null without one, and always
   * null for a share key, which can't read the org's files.
   */
  author_avatar_path: z.string().nullable(),
  /**
   * The author's picture in a connection added with a key, where it is not a
   * file of the org: a Studio address (it starts with `/api/`) read with the
   * caller's own Studio credentials. Null everywhere else.
   */
  author_avatar_url: z.string().nullable(),
  /**
   * An issue's card, on the issue's own message (`kind: "issue"`, Jira): its
   * key, link, status (`status_category`: `new`, `indeterminate`, `done`),
   * assignee, type and priority. Null on every other message.
   */
  issue: z
    .object({
      key: z.string(),
      url: z.string().nullable(),
      status: z.string().nullable(),
      status_category: z.string().nullable(),
      assignee: z
        .object({ id: z.string(), name: z.string().nullable() })
        .nullable(),
      issue_type: z.string().nullable(),
      priority: z.string().nullable(),
    })
    .nullable(),
});

const limit = (max: number) => z.number().int().min(1).max(max).default(50);

const LabelValueIds = z.array(z.string().min(1).max(100)).min(1).max(50);

/**
 * The narrowing a share key carries (`metadata.channelsScope`), or null for a
 * caller without one. Malformed narrowing reads nothing and sends nothing,
 * never everything.
 */
export function readScopeOf(ctx: StudioContext): ShareScope | null {
  const raw = ctx.auth.apiKey?.metadata?.channelsScope;
  if (raw === undefined) return null;
  const parsed = ChannelsScopeSchema.safeParse(raw);
  return parsed.success
    ? {
        labelValueIds: parsed.data.labelValueIds,
        canSend: parsed.data.canSend === true,
      }
    : { labelValueIds: [], canSend: false };
}

/** Every organization has channels: the caller's access is the only gate. */
async function channelsOrg(ctx: StudioContext) {
  requireAuth(ctx);
  const org = requireOrganization(ctx);
  await ctx.access.check();
  return org;
}

/** A read, narrowed by the caller's share key when it holds one. */
async function channelsRead(ctx: StudioContext) {
  const org = await channelsOrg(ctx);
  return { org, scope: readScopeOf(ctx) };
}

/**
 * The org's virtual connections (the one named, when `connectionId` is) and
 * where each reads for a caller running `tool`; one missing from `origins`
 * reads empty. A share key gets none: what a key opened here is not this
 * org's to pass on.
 */
async function virtualConnections(
  ctx: StudioContext,
  orgId: string,
  scope: ChannelReadScope | null,
  tool: string,
  connectionId?: string,
): Promise<{
  rows: ChannelVirtualConnection[];
  origins: Map<string, VirtualOrigin>;
}> {
  if (scope) return { rows: [], origins: new Map() };
  const rows = await ctx.storage.channels.listVirtualConnections(
    orgId,
    connectionId,
  );
  return {
    rows,
    origins:
      rows.length > 0
        ? await resolveVirtual(ctx, orgId, rows, tool)
        : new Map(),
  };
}

/** Refuses what a virtual connection has none of, in the caller's own terms. */
async function refuseVirtual(
  ctx: StudioContext,
  orgId: string,
  connectionId: string,
  refusal: string,
) {
  const rows = await ctx.storage.channels.listVirtualConnections(
    orgId,
    connectionId,
  );
  if (rows.length > 0) throw new Error(refusal);
}

/**
 * Messages with their files narrowed to what this caller can load: an
 * author's picture and an attachment's `path` stay only while the file is
 * there now (one lookup for both), and never for a share key (its scope is
 * channels, not the org's files).
 */
async function withFiles<
  T extends { author_avatar_path: string | null; attachments: unknown },
>(
  ctx: StudioContext,
  scope: ChannelReadScope | null,
  messages: T[],
): Promise<(T & { author_avatar_url: string | null })[]> {
  const attachmentsOf = (m: T): unknown[] =>
    Array.isArray(m.attachments) ? m.attachments : [];
  const paths = [
    ...new Set(
      messages.flatMap((m) => [
        ...(m.author_avatar_path ? [m.author_avatar_path] : []),
        ...attachmentsOf(m).flatMap((a) => fileOf(a)?.path ?? []),
      ]),
    ),
  ];
  const live =
    paths.length === 0 || scope || !ctx.orgFs
      ? new Set<string>()
      : await ctx.orgFs.filesExist(MEDIA_VOLUME, paths);
  return messages.map((m) => ({
    ...m,
    author_avatar_url: null,
    author_avatar_path:
      m.author_avatar_path && live.has(m.author_avatar_path)
        ? m.author_avatar_path
        : null,
    attachments: Array.isArray(m.attachments)
      ? attachmentsOf(m).map((a) => {
          const file = fileOf(a);
          if (!file) return a;
          // A share key is told nothing of the org's files, not even whether
          // one is there.
          if (scope) return file.rest;
          const there = live.has(file.path);
          const { media } = file.rest;
          return {
            ...file.rest,
            ...(there ? { path: file.path } : {}),
            ...(typeof media === "object" && media !== null
              ? { media: { ...media, status: there ? "copied" : "pending" } }
              : {}),
          };
        })
      : m.attachments,
  }));
}

type Displayed<T> = T & {
  display_title: string;
  display_avatar_path: string | null;
  display_avatar_url: string | null;
};

/**
 * The org's own conversations with what each is shown as
 * (`conversation-display.ts`). A picture stays only while its file is there,
 * and never for a share key, as with a message author's.
 */
async function displayed(
  ctx: StudioContext,
  orgId: string,
  scope: ChannelReadScope | null,
  conversations: ChannelConversation[],
): Promise<Displayed<ChannelConversation>[]> {
  const shown = await displaysOf(
    ctx.storage.channels,
    orgId,
    conversations.map((c) => ({ ...c, connectionId: c.connection_id })),
  );
  const paths = [
    ...new Set(shown.flatMap((d) => (d.avatar ? [d.avatar.path] : []))),
  ];
  const live =
    paths.length === 0 || scope || !ctx.orgFs
      ? new Set<string>()
      : await ctx.orgFs.filesExist(MEDIA_VOLUME, paths);
  return conversations.map((c, i) => {
    const avatar = shown[i]?.avatar;
    return {
      ...c,
      display_title: shown[i]?.title ?? c.id,
      display_avatar_path: avatar && live.has(avatar.path) ? avatar.path : null,
      display_avatar_url: null,
    };
  });
}

/**
 * A virtual connection's conversations with what each is shown as, read in
 * the organization that issued the key. A picture is an address of this
 * organization's, through the message of that person's it was found by.
 */
async function virtualDisplayed(
  ctx: StudioContext,
  organizationSlug: string | undefined,
  origin: VirtualOrigin,
  conversations: ChannelConversation[],
): Promise<Displayed<ChannelConversation>[]> {
  const shown = await displaysOf(
    ctx.storage.channels,
    origin.organizationId,
    conversations.map((c) => ({ ...c, connectionId: origin.connectionId })),
  );
  const paths = [
    ...new Set(shown.flatMap((d) => (d.avatar ? [d.avatar.path] : []))),
  ];
  const live =
    paths.length > 0 && organizationSlug
      ? await originFiles(ctx, origin).filesExist(MEDIA_VOLUME, paths)
      : new Set<string>();
  return conversations.map((c, i) => {
    const avatar = shown[i]?.avatar;
    return {
      ...c,
      display_title: shown[i]?.title ?? c.id,
      display_avatar_path: null,
      display_avatar_url:
        avatar && live.has(avatar.path)
          ? virtualFileUrl(organizationSlug ?? "", c.connection_id, {
              conversationId: c.id,
              messageId: avatar.messageId,
              path: avatar.path,
            })
          : null,
    };
  });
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

/**
 * A change: never through a share key, whatever its permissions say. The one
 * thing a share key may do besides reading is `sendThroughShareKey`.
 */
async function channelsWrite(ctx: StudioContext) {
  const org = await channelsOrg(ctx);
  const scope = readScopeOf(ctx);
  if (scope) {
    throw new Error(
      scope.canSend
        ? "A shared channels key can only read and send messages."
        : "A shared channels key can only read.",
    );
  }
  return org;
}

const NOT_FOUND = "Channel connection not found";

export const CHANNELS_CONNECTION_CREATE = defineTool({
  name: "CHANNELS_CONNECTION_CREATE",
  description:
    "Connect an account at a channel source (a WhatsApp number, a Discord bot…) so its worker can push conversations into Studio. Returns the worker's ingestion token, shown only this once. A Jira site is connected with `credentials` ({ site_url, email, api_token }, checked against Jira) instead of `external_id`, and returns no token: Studio reads it itself; pick its boards with the `save_board_selection` action. Connecting the same site again updates its credential. A deco.chat bot (`chat`) takes neither: the new channel's `setup_status` action gives the webhook URL to install the bot with in deco.chat, and `save_bot` saves what deco.chat shows.",
  annotations: {
    title: "Create Channel Connection",
    readOnlyHint: false,
    destructiveHint: false,
    idempotentHint: false,
    openWorldHint: false,
  },
  inputSchema: z.object({
    source: z.enum(SOURCES),
    external_id: z.string().trim().min(1).max(512).optional(),
    /** Jira only: the site and the account Studio reads it as. */
    credentials: JiraCredentialsSchema.optional(),
    name: z.string().trim().min(1).max(200).optional(),
    kind: z.string().trim().min(1).max(64).optional(),
  }),
  outputSchema: z.object({
    connection: ConnectionSchema,
    token: z.string().optional(),
  }),
  handler: async (input, ctx) => {
    const org = await channelsWrite(ctx);
    if (input.source === "chat") {
      if (input.credentials || input.external_id !== undefined) {
        throw new Error(
          "A chat channel takes no `credentials` nor `external_id`: install the bot in deco.chat with the URL its `setup_status` action gives, then run `save_bot`.",
        );
      }
      const userId = getUserId(ctx);
      if (!userId) throw new Error("User ID required");
      const connectionId = await connectChatChannel(
        ctx,
        org.id,
        userId,
        input.name,
      );
      const detail = await ctx.storage.channels.getConnection(
        org.id,
        connectionId,
      );
      if (!detail) throw new Error(NOT_FOUND);
      return { connection: shown(detail.connection) };
    }
    if (isNativeSource(input.source)) {
      if (!input.credentials || input.external_id !== undefined) {
        throw new Error(
          `A ${input.source} channel is connected with \`credentials\` ({ site_url, email, api_token }), not with an \`external_id\` and an ingestion token.`,
        );
      }
      const userId = getUserId(ctx);
      if (!userId) throw new Error("User ID required");
      const connectionId = await connectJiraChannel(
        ctx,
        org.id,
        userId,
        input.credentials,
      );
      const detail = await ctx.storage.channels.getConnection(
        org.id,
        connectionId,
      );
      if (!detail) throw new Error(NOT_FOUND);
      return { connection: shown(detail.connection) };
    }
    if (input.credentials) {
      throw new Error(
        `A ${input.source} connection takes an \`external_id\`, not \`credentials\`.`,
      );
    }
    if (!input.external_id) {
      throw new Error(`A ${input.source} connection needs an \`external_id\`.`);
    }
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
    return { ...created, connection: shown(created.connection) };
  },
});

const KEY_REFUSED = "This key doesn't open a channel here.";

export const CHANNELS_CONNECTION_ADD = defineTool({
  name: "CHANNELS_CONNECTION_ADD",
  description:
    "Add a channel with a channel key you were given. The channel shows the conversations the key opens, one channel per account they are in, and sends to them when the key allows it. The key is stored encrypted and never shown again; a key that stops working leaves the channel empty.",
  annotations: {
    title: "Add Channel With a Key",
    readOnlyHint: false,
    destructiveHint: false,
    idempotentHint: false,
    openWorldHint: false,
  },
  inputSchema: z.object({
    key: z.string().trim().min(1).max(512),
    name: z.string().trim().min(1).max(200).optional(),
  }),
  outputSchema: z.object({ connections: z.array(ConnectionSchema) }),
  handler: async (input, ctx) => {
    const org = await channelsWrite(ctx);
    const key = await openShareKey(ctx, input.key);
    if (
      !key ||
      key.organizationId === org.id ||
      !key.permits("CHANNELS_CONNECTION_LIST")
    ) {
      throw new Error(KEY_REFUSED);
    }
    const origins = await ctx.storage.channels.listConnections(
      key.organizationId,
      key.scope,
    );
    if (origins.length === 0) {
      throw new Error("This key has no conversations to show yet.");
    }
    const encryptedKey = await ctx.vault.encrypt(input.key);
    const connections = [];
    for (const origin of origins) {
      const created = await ctx.storage.channels.createVirtualConnection({
        organizationId: org.id,
        source: origin.source,
        externalId: virtualExternalId(key.keyId, origin.id),
        name: input.name,
        createdBy: getUserId(ctx) ?? null,
        encryptedKey,
        originId: origin.id,
      });
      if (!created) continue;
      connections.push({
        ...shown(created),
        last_event_at: await ctx.storage.channels.lastActivity(
          key.organizationId,
          origin.id,
          key.scope,
        ),
      });
    }
    if (connections.length === 0) {
      throw new ConflictError(
        "This key is already added in this organization.",
      );
    }
    return { connections };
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
    const noToken = "This channel has no ingestion token.";
    await refuseVirtual(ctx, org.id, input.id, noToken);
    const target = await ctx.storage.channels.actionTarget(org.id, input.id);
    if (target && providerOf(target.source).credential !== "connection-token") {
      throw new Error(noToken);
    }
    const token = await ctx.storage.channels.rotateToken(org.id, input.id);
    if (!token) throw new Error(NOT_FOUND);
    return { token };
  },
});

/** A virtual connection's newest message; null while it reads nothing. */
async function virtualActivity(
  ctx: StudioContext,
  origin: VirtualOrigin | undefined,
): Promise<string | null> {
  return origin
    ? ctx.storage.channels.lastActivity(
        origin.organizationId,
        origin.connectionId,
        origin.scope,
      )
    : null;
}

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
    if (scope || !connections.some((c) => c.virtual)) {
      return {
        connections: connections.map((c) => shown(forScope(c, scope))),
      };
    }
    const { origins } = await virtualConnections(
      ctx,
      org.id,
      scope,
      "CHANNELS_CONNECTION_LIST",
    );
    return {
      connections: await Promise.all(
        connections.map(async (c) =>
          c.virtual
            ? {
                ...shown(c),
                last_event_at: await virtualActivity(ctx, origins.get(c.id)),
              }
            : shown(c),
        ),
      ),
    };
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
    if (!detail.connection.virtual) {
      return {
        ...detail,
        connection: shown(forScope(detail.connection, scope)),
      };
    }
    const { origins } = await virtualConnections(
      ctx,
      org.id,
      scope,
      "CHANNELS_CONNECTION_GET",
      input.id,
    );
    const origin = origins.get(input.id);
    const seen = origin
      ? await ctx.storage.channels.getConnection(
          origin.organizationId,
          origin.connectionId,
          origin.scope,
        )
      : null;
    const lastEventAt = await virtualActivity(ctx, origin);
    return {
      connection: { ...shown(detail.connection), last_event_at: lastEventAt },
      counts: seen?.counts ?? { conversations: 0, messages: 0, people: 0 },
      last_event_at: lastEventAt,
      sync: detail.sync,
    };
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
    "List channel conversations, newest activity first, with their visibility and labels. `display_title` is what to call one: a DM without a title is named after the other person in it, a group without one after its people. Filter by connection, by a piece of the title, by visibility, or by label values (any of them, ids from CHANNELS_LABEL_LIST); `conversation_id` with `connection_id` returns that one conversation. Page with the returned cursor.",
  annotations: {
    title: "List Channel Conversations",
    readOnlyHint: true,
    destructiveHint: false,
    idempotentHint: true,
    openWorldHint: false,
  },
  inputSchema: z.object({
    connection_id: z.string().min(1).max(100).optional(),
    conversation_id: z.string().min(1).max(512).optional(),
    query: z.string().trim().min(1).max(200).optional(),
    label_value_ids: LabelValueIds.optional(),
    visibility: VisibilitySchema.optional(),
    limit: limit(200),
    cursor: z.string().max(2000).optional(),
  }),
  outputSchema: z.object({
    conversations: z.array(ConversationSchema),
    next_cursor: z.string().nullable(),
  }),
  handler: async (input, ctx) => {
    const { org, scope } = await channelsRead(ctx);
    const { rows, origins } = await virtualConnections(
      ctx,
      org.id,
      scope,
      "CHANNELS_CONVERSATION_LIST",
      input.connection_id,
    );
    const emptyPage = { conversations: [], nextCursor: null };
    const listVirtual = async (row: ChannelVirtualConnection) => {
      const origin = origins.get(row.id);
      // The label filter names this org's labels, which these never carry,
      // and here every one of them is internal: nobody else reads it.
      if (
        !origin ||
        input.label_value_ids?.length ||
        input.visibility === "external"
      ) {
        return emptyPage;
      }
      const page = await ctx.storage.channels.listConversations(
        origin.organizationId,
        {
          connectionId: origin.connectionId,
          as: row.id,
          byteOrder: true,
          // A conversation's id is only unique inside its connection.
          conversationId: input.connection_id
            ? input.conversation_id
            : undefined,
          query: input.query,
          limit: input.limit,
          cursor: input.cursor,
        },
        origin.scope,
      );
      return {
        conversations: await virtualDisplayed(
          ctx,
          org.slug,
          origin,
          page.conversations.map(virtualConversation),
        ),
        nextCursor: page.nextCursor,
      };
    };
    const [named] = input.connection_id ? rows : [];
    if (named) {
      const page = await listVirtual(named);
      return {
        conversations: page.conversations,
        next_cursor: page.nextCursor,
      };
    }
    const stored = await ctx.storage.channels.listConversations(
      org.id,
      {
        connectionId: input.connection_id,
        // A conversation's id is only unique inside its connection.
        conversationId: input.connection_id ? input.conversation_id : undefined,
        query: input.query,
        labelValueIds: input.label_value_ids,
        visibility: input.visibility,
        limit: input.limit,
        cursor: input.cursor,
        // Merged below with the virtual connections' pages, in one order.
        byteOrder: rows.length > 0,
      },
      scope,
    );
    const own = {
      conversations: await displayed(ctx, org.id, scope, stored.conversations),
      nextCursor: stored.nextCursor,
    };
    if (rows.length === 0) {
      return { conversations: own.conversations, next_cursor: own.nextCursor };
    }
    const pages = [
      own,
      ...(await Promise.all(rows.slice(0, VIRTUAL_FAN_OUT).map(listVirtual))),
    ];
    const conversations = mergeConversations(
      pages.map((p) => p.conversations),
      input.limit,
    );
    const last = conversations.at(-1);
    const more =
      pages.some((p) => p.nextCursor !== null) ||
      pages.reduce((n, p) => n + p.conversations.length, 0) > input.limit;
    return {
      conversations,
      next_cursor: more && last ? conversationCursorAfter(last) : null,
    };
  },
});

/**
 * A conversation's messages read at its source, for a connection whose
 * provider keeps them there (`ChannelProvider.readMessages`), once the
 * conversation is checked as one `scope` reads. Null for every other
 * connection, or when the source can't be read now (a notice when it says
 * why): read what is stored.
 */
async function liveMessages(
  ctx: StudioContext,
  organizationId: string,
  scope: ChannelReadScope | null,
  opts: {
    connectionId: string;
    conversationId: string;
    limit: number;
    before?: string;
    threadId?: string;
  },
): Promise<LiveMessages | LiveUnavailable | null> {
  const target = await ctx.storage.channels.actionTarget(
    organizationId,
    opts.connectionId,
  );
  const provider = target ? nativeProviderOf(target.source) : undefined;
  if (!provider?.readMessages) return null;
  if (
    !(await ctx.storage.channels.holdsConversation(
      organizationId,
      { connectionId: opts.connectionId, conversationId: opts.conversationId },
      scope,
    ))
  ) {
    return { messages: [], nextBefore: null };
  }
  return provider.readMessages({
    ctx,
    target: { organizationId, connectionId: opts.connectionId },
    conversationId: opts.conversationId,
    limit: opts.limit,
    before: opts.before,
    threadId: opts.threadId,
  });
}

export const CHANNELS_MESSAGE_LIST = defineTool({
  name: "CHANNELS_MESSAGE_LIST",
  description:
    "Read a channel conversation's messages, newest first. Pass the returned `next_before` as `before` for older ones. With `thread_id` (a message's `thread_id`), only that thread: its first message and its replies. A deco.chat (`chat`) room is read live in deco.chat, one thread at a time (without `thread_id`, its main conversation), when the channel has a reader; otherwise only the lines sent to its bot.",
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
    thread_id: z.string().min(1).max(512).optional(),
  }),
  outputSchema: z.object({
    messages: z.array(MessageSchema),
    next_before: z.string().nullable(),
    notice: z
      .string()
      .optional()
      .describe(
        "Why the source couldn't be read live and only what Studio stored is listed, when there is something to do about it.",
      ),
  }),
  handler: async (input, ctx) => {
    const { org, scope } = await channelsRead(ctx);
    const { rows, origins } = await virtualConnections(
      ctx,
      org.id,
      scope,
      "CHANNELS_MESSAGE_LIST",
      input.connection_id,
    );
    const [virtual] = rows;
    if (virtual) {
      const origin = origins.get(virtual.id);
      if (!origin) return { messages: [], next_before: null };
      const opts = {
        connectionId: origin.connectionId,
        conversationId: input.conversation_id,
        limit: input.limit,
        before: input.before,
        threadId: input.thread_id,
      };
      const live = await liveMessages(
        ctx,
        origin.organizationId,
        origin.scope,
        opts,
      );
      const page =
        live && "messages" in live
          ? live
          : await ctx.storage.channels.listMessages(
              origin.organizationId,
              opts,
              origin.scope,
            );
      return {
        messages: await virtualMessages(
          ctx,
          org.slug,
          virtual.id,
          origin,
          page.messages,
        ),
        next_before: page.nextBefore,
        ...(live && "notice" in live ? { notice: live.notice } : {}),
      };
    }
    const opts = {
      connectionId: input.connection_id,
      conversationId: input.conversation_id,
      limit: input.limit,
      before: input.before,
      threadId: input.thread_id,
    };
    const live = await liveMessages(ctx, org.id, scope, opts);
    const page =
      live && "messages" in live
        ? live
        : await ctx.storage.channels.listMessages(org.id, opts, scope);
    return {
      messages: await withFiles(ctx, scope, page.messages),
      next_before: page.nextBefore,
      ...(live && "notice" in live ? { notice: live.notice } : {}),
    };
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
    const { rows, origins } = await virtualConnections(
      ctx,
      org.id,
      scope,
      "CHANNELS_MESSAGE_SEARCH",
      input.connection_id,
    );
    const searchVirtual = async (row: ChannelVirtualConnection) => {
      const origin = origins.get(row.id);
      // The label filter names this org's labels, which these never carry.
      if (!origin || input.label_value_ids?.length) return [];
      const found = await ctx.storage.channels.searchMessages(
        origin.organizationId,
        {
          query: input.query,
          connectionId: origin.connectionId,
          limit: input.limit,
        },
        origin.scope,
      );
      return virtualMessages(ctx, org.slug, row.id, origin, found);
    };
    const [named] = input.connection_id ? rows : [];
    if (named) return { messages: await searchVirtual(named) };
    const own = await withFiles(
      ctx,
      scope,
      await ctx.storage.channels.searchMessages(
        org.id,
        {
          query: input.query,
          connectionId: input.connection_id,
          labelValueIds: input.label_value_ids,
          limit: input.limit,
        },
        scope,
      ),
    );
    if (rows.length === 0) return { messages: own };
    return {
      messages: mergeMessages(
        [
          own,
          ...(await Promise.all(
            rows.slice(0, VIRTUAL_FAN_OUT).map(searchVirtual),
          )),
        ],
        input.limit,
      ),
    };
  },
});

const FeedAttachmentSchema = z.object({
  name: z.string().nullable(),
  type: z.string().nullable(),
  size: z.number().nullable(),
  /** In the org's `home` volume, as CHANNELS_MESSAGE_LIST gives it. */
  path: z.string().optional(),
  url: z.string().optional(),
  /** `copied`, `pending` or `at_source`, as CHANNELS_MESSAGE_LIST gives it. */
  status: z.string().optional(),
});

const FeedConversationSchema = z.object({
  connection_id: z.string(),
  id: z.string(),
  title: z.string().nullable(),
  source: z.string(),
});

const FeedMessageSchema = z.object({
  id: z.string(),
  ts: z.string(),
  conversation: FeedConversationSchema,
  author_id: z.string().nullable(),
  author_name: z.string().nullable(),
  text: z.string().nullable(),
  /** A transcription or OCR of the message's media. */
  derived_text: z.string().nullable(),
  /** `text` or `derived_text` was cut; CHANNELS_MESSAGE_LIST has all of it. */
  truncated: z.boolean(),
  kind: z.string().nullable(),
  reply_to: z.string().nullable(),
  thread_id: z.string().nullable(),
  edited_at: z.string().nullable(),
  /** Sensitive at the source: no content was kept, say so instead. */
  withheld: z.boolean(),
  attachments: z.array(FeedAttachmentSchema),
  /**
   * With `include_thread_context`, for a reply: its thread's first message
   * (`thread`) or the message it replies to (`reply`). Null for a message
   * that is neither, or whose parent isn't stored.
   */
  thread_context: z
    .object({
      relation: z.enum(["thread", "reply"]),
      id: z.string(),
      ts: z.string(),
      author_name: z.string().nullable(),
      text: z.string().nullable(),
      truncated: z.boolean(),
      withheld: z.boolean(),
    })
    .nullable()
    .optional(),
});

/** An attachment as the feed lists it: what it is and where to read it. */
function attachmentSummary(attachment: unknown) {
  const a: Record<string, unknown> =
    typeof attachment === "object" && attachment !== null
      ? { ...attachment }
      : {};
  const str = (v: unknown) => (typeof v === "string" ? v : undefined);
  const media = a.media;
  const status =
    typeof media === "object" && media !== null
      ? str((media as Record<string, unknown>).status)
      : undefined;
  return {
    name: str(a.name) ?? null,
    type: str(a.type) ?? null,
    size: typeof a.size === "number" ? a.size : null,
    ...(str(a.path) ? { path: str(a.path) } : {}),
    ...(str(a.url) ? { url: str(a.url) } : {}),
    ...(status ? { status } : {}),
  };
}

/** Where a conversation opens in Studio, for a caller of this org. */
function conversationUrl(
  ctx: StudioContext,
  orgSlug: string | undefined,
  connectionId: string,
  conversationId: string,
): string | null {
  if (!ctx.baseUrl || !orgSlug) return null;
  const search = new URLSearchParams({
    section: "channels",
    connection: connectionId,
    conversation: conversationId,
  });
  return `${ctx.baseUrl.replace(/\/+$/, "")}/${encodeURIComponent(orgSlug)}/library?${search}`;
}

const FEED_DESCRIPTION = `Read channel messages across conversations in one call, in time order: the way to ask "what was said, where, since when". Filters combine (AND): a time window (since inclusive, until exclusive, ISO 8601), label values (any of them, ids from CHANNELS_LABEL_LIST), connections, conversation ids, source, author (a piece of their name or id, any case), query (full-text over text and transcriptions, web-search syntax: quotes, OR, -word), message kinds, and replies_only. Oldest first by default (order: "asc"), so pages run forward from since; order "desc" reads back from now. Each message carries its conversation (id, title, source, connection_id); \`conversations\` counts this page's messages per conversation with a link to open it in Studio. Long texts are cut (truncated: true; read the whole message with CHANNELS_MESSAGE_LIST). Deleted messages are left out; withheld ones come with withheld: true and no content. When next_cursor is not null, call again with the same filters and cursor set to it. max_bytes bounds a page by size: messages stop before the one that would pass it (the first always comes), and max_bytes_reached: true says the page was cut there. It reads exactly what CHANNELS_MESSAGE_LIST reads for you.

Examples:
- New messages in the last hour for a label: {"since": "2026-12-07T14:00:00Z", "label_value_ids": ["chlv_..."]}
- What a person said in a channel this week: {"since": "2026-12-01T00:00:00Z", "conversation_ids": ["120363...@g.us"], "author": "maria"}
- Threads with new replies since T, with what each replies to: {"since": "2026-12-07T09:00:00Z", "replies_only": true, "include_thread_context": true}`;

const FEED_MAX_BYTES = 1_000_000;

export const CHANNELS_MESSAGE_FEED = defineTool({
  name: "CHANNELS_MESSAGE_FEED",
  description: FEED_DESCRIPTION,
  annotations: {
    title: "Channel Message Feed",
    readOnlyHint: true,
    destructiveHint: false,
    idempotentHint: true,
    openWorldHint: false,
  },
  inputSchema: z.object({
    since: z.iso
      .datetime({ offset: true })
      .optional()
      .describe("Messages at or after this time (ISO 8601)."),
    until: z.iso
      .datetime({ offset: true })
      .optional()
      .describe("Messages before this time (ISO 8601)."),
    label_value_ids: LabelValueIds.optional().describe(
      "Conversations carrying any of these label values (CHANNELS_LABEL_LIST).",
    ),
    connection_ids: z
      .array(z.string().min(1).max(100))
      .min(1)
      .max(50)
      .optional()
      .describe("Channel connections (CHANNELS_CONNECTION_LIST)."),
    conversation_ids: z
      .array(z.string().min(1).max(512))
      .min(1)
      .max(100)
      .optional()
      .describe("Conversation ids, as CHANNELS_CONVERSATION_LIST gives them."),
    source: z.enum(SOURCES).optional(),
    author: z
      .string()
      .trim()
      .min(1)
      .max(200)
      .optional()
      .describe("A piece of the author's name or id, any case."),
    query: z
      .string()
      .trim()
      .min(1)
      .max(500)
      .optional()
      .describe(
        "Full-text search over text and transcriptions (web-search syntax).",
      ),
    kinds: z
      .array(z.string().min(1).max(64))
      .min(1)
      .max(20)
      .optional()
      .describe("Message kinds as the source names them (text, image…)."),
    replies_only: z
      .boolean()
      .optional()
      .describe(
        "Only replies: to a message, or in a thread after its first message.",
      ),
    include_thread_context: z
      .boolean()
      .optional()
      .describe(
        "For each reply, a snippet of its thread's first message or of the message it replies to.",
      ),
    order: z.enum(["asc", "desc"]).default("asc"),
    limit: z.number().int().min(1).max(500).default(100),
    cursor: z.string().max(2000).optional(),
    max_bytes: z
      .number()
      .int()
      .min(1)
      .max(FEED_MAX_BYTES)
      .optional()
      .describe(
        "Most bytes of message JSON on this page; the first message comes even when larger.",
      ),
  }),
  outputSchema: z.object({
    messages: z.array(FeedMessageSchema),
    /** Present with `max_bytes`: whether it left messages for the next page. */
    max_bytes_reached: z.boolean().optional(),
    conversations: z.array(
      FeedConversationSchema.extend({
        /** This page's messages in it. */
        messages: z.number(),
        first_ts: z.string(),
        last_ts: z.string(),
        url: z.string().nullable(),
      }),
    ),
    next_cursor: z.string().nullable(),
  }),
  handler: async (input, ctx) => {
    const { org, scope } = await channelsRead(ctx);
    const after = input.cursor ? decodeFeedCursor(input.cursor) : null;
    if (input.cursor && !after) {
      throw new Error("That cursor isn't one this feed returned.");
    }
    if (after && after.o !== input.order) {
      throw new Error(
        `That cursor pages order "${after.o}": pass the same order as the call that returned it.`,
      );
    }
    const filter = {
      since: input.since,
      until: input.until,
      conversationIds: input.conversation_ids,
      author: input.author,
      query: input.query,
      kinds: input.kinds,
      repliesOnly: input.replies_only,
      order: input.order,
      after,
      limit: input.limit,
    };

    // Channels this org added with a key: read as their key reads, under
    // their own ids. Never for a share key, and never with a label filter
    // (these carry no labels of this org).
    const allVirtual =
      scope || input.label_value_ids?.length
        ? []
        : await ctx.storage.channels.listVirtualConnections(org.id);
    const virtualIds = new Set(allVirtual.map((row) => row.id));
    const named = input.connection_ids;
    const virtualRows = (
      named
        ? allVirtual.filter((row) => named.includes(row.id))
        : allVirtual.slice(0, VIRTUAL_FAN_OUT)
    ).filter((row) => !input.source || row.source === input.source);
    // The feed reads what listing a conversation's messages reads, so a
    // stored key opens it when it lets its holder list conversations and
    // their messages.
    const origins =
      virtualRows.length > 0
        ? await resolveVirtual(
            ctx,
            org.id,
            virtualRows,
            "CHANNELS_MESSAGE_LIST",
          )
        : new Map<string, VirtualOrigin>();
    const ownIds = named?.filter((id) => !virtualIds.has(id));

    type Read = {
      /** null: the org's own rows. */
      origin: VirtualOrigin | null;
      messages: Awaited<
        ReturnType<typeof ctx.storage.channels.feedMessages>
      >["messages"];
      more: boolean;
    };
    const reads: Promise<Read>[] = [];
    if (!named || (ownIds && ownIds.length > 0)) {
      reads.push(
        ctx.storage.channels
          .feedMessages(
            org.id,
            {
              ...filter,
              labelValueIds: input.label_value_ids,
              connectionIds: ownIds,
              sources: input.source ? [input.source] : undefined,
            },
            scope,
          )
          .then(async (page) => ({
            origin: null,
            messages: await withFiles(
              ctx,
              scope,
              // The feed carries no pictures: none to look up.
              page.messages.map((m) => ({ ...m, author_avatar_path: null })),
            ),
            more: page.more,
          })),
      );
    }
    for (const row of virtualRows) {
      const origin = origins.get(row.id);
      if (!origin?.permits("CHANNELS_CONVERSATION_LIST")) continue;
      reads.push(
        ctx.storage.channels
          .feedMessages(
            origin.organizationId,
            { ...filter, connectionIds: [origin.connectionId], as: row.id },
            origin.scope,
          )
          .then(async (page) => ({
            origin,
            messages: await virtualMessages(
              ctx,
              org.slug,
              row.id,
              origin,
              page.messages.map((m) => ({ ...m, author_avatar_path: null })),
            ),
            more: page.more,
          })),
      );
    }
    const pages = await Promise.all(reads);

    // One order across every place read; each read its page from the same
    // position, so the merged page continues from its last message.
    const at = pages.map(() => 0);
    const merged: { read: Read; message: Read["messages"][number] }[] = [];
    while (merged.length < input.limit) {
      let pick = -1;
      for (let i = 0; i < pages.length; i++) {
        const head = pages[i]?.messages[at[i] ?? 0];
        if (!head) continue;
        const best =
          pick === -1 ? undefined : pages[pick]?.messages[at[pick] ?? 0];
        if (
          !best ||
          feedBefore(feedPositionOf(head), feedPositionOf(best), input.order)
        ) {
          pick = i;
        }
      }
      const read = pages[pick];
      const message = read?.messages[at[pick] ?? 0];
      if (!read || !message) break;
      merged.push({ read, message });
      at[pick] = (at[pick] ?? 0) + 1;
    }
    const moreRead =
      pages.some((p) => p.more) ||
      pages.reduce((n, p) => n + p.messages.length, 0) > merged.length;

    // Thread context for this page only, read where each message is stored.
    const contexts = new Map<string, ChannelThreadContext>();
    const key = (m: {
      connection_id: string;
      conversation_id: string;
      id: string;
    }) => `${m.connection_id}\u0000${m.conversation_id}\u0000${m.id}`;
    if (input.include_thread_context) {
      for (const read of pages) {
        const mine = merged
          .filter((x) => x.read === read)
          .map((x) => x.message);
        if (mine.length === 0) continue;
        const stored = (m: (typeof mine)[number]) =>
          read.origin ? read.origin.connectionId : m.connection_id;
        const found = await ctx.storage.channels.threadContext(
          read.origin?.organizationId ?? org.id,
          mine.map((m) => ({ ...m, connection_id: stored(m) })),
        );
        for (const m of mine) {
          const context = found.get(key({ ...m, connection_id: stored(m) }));
          if (context) contexts.set(key(m), context);
        }
      }
    }

    const built = merged.map(({ message: m }) => {
      // Withheld at the source: no content, even what a first copy stored.
      const text = cut(m.withheld ? null : m.text, FEED_TEXT_LIMIT);
      const derived = cut(m.withheld ? null : m.derived_text, FEED_TEXT_LIMIT);
      return {
        id: m.id,
        ts: m.ts,
        conversation: {
          connection_id: m.connection_id,
          id: m.conversation_id,
          title: m.conversation_title,
          source: m.source,
        },
        author_id: m.author_id,
        author_name: m.author_name,
        text: text.text,
        derived_text: derived.text,
        truncated: text.cut || derived.cut,
        kind: m.kind,
        reply_to: m.reply_to,
        thread_id: m.thread_id,
        edited_at: m.edited_at,
        withheld: m.withheld,
        attachments:
          !m.withheld && Array.isArray(m.attachments)
            ? m.attachments.map(attachmentSummary)
            : [],
        ...(input.include_thread_context
          ? { thread_context: contexts.get(key(m)) ?? null }
          : {}),
      };
    });
    const kept =
      input.max_bytes === undefined
        ? built.length
        : countWithinBytes(built, input.max_bytes);
    const messages = built.slice(0, kept);
    const cutByBytes = kept < built.length;
    const more = moreRead || cutByBytes;
    const last = merged[kept - 1]?.message;

    const summary = new Map<
      string,
      z.infer<typeof FeedConversationSchema> & {
        messages: number;
        first_ts: string;
        last_ts: string;
      }
    >();
    for (const m of messages) {
      const k = `${m.conversation.connection_id}\u0000${m.conversation.id}`;
      const seen = summary.get(k);
      if (seen) {
        seen.messages++;
        if (m.ts < seen.first_ts) seen.first_ts = m.ts;
        if (m.ts > seen.last_ts) seen.last_ts = m.ts;
      } else {
        summary.set(k, {
          ...m.conversation,
          messages: 1,
          first_ts: m.ts,
          last_ts: m.ts,
        });
      }
    }

    return {
      messages,
      ...(input.max_bytes === undefined
        ? {}
        : { max_bytes_reached: cutByBytes }),
      conversations: [...summary.values()].map((c) => ({
        ...c,
        // A share key's caller is another org: it has no Studio page here.
        url: scope
          ? null
          : conversationUrl(ctx, org.slug, c.connection_id, c.id),
      })),
      next_cursor:
        more && last
          ? encodeFeedCursor(input.order, feedPositionOf(last))
          : null,
    };
  },
});

const UNVERIFIED =
  "This connection's account isn't verified as this organization's, so nothing runs on it: a deployment admin has to link the connection to the channels hub first.";

interface ActionTarget extends ChannelTarget {
  source: string;
  /** What runs the action: the source's worker, or Studio itself. */
  provider: ChannelProvider;
  /** The account at the worker: the only one an action reaches. */
  account: string;
  /** The account's kind at the hub; null until the forwarder copies it. */
  kind: string | null;
  /** Who connected the account at its worker, as the hub has it. */
  ownerEmail: string | null;
}

/**
 * The provider and the account behind an org's connection. Anyone who
 * manages connections can create one naming any account id, so a connection
 * only acts once a deployment admin linked it to that account in the hub; a
 * native connection is created linked. A provider that can't act now (a
 * Studio without that worker configured) says so here, before any argument
 * is checked.
 */
async function actionTarget(
  ctx: StudioContext,
  orgId: string,
  connectionId: string,
  notFound = NOT_FOUND,
  unverified = UNVERIFIED,
): Promise<ActionTarget> {
  const target = await ctx.storage.channels.actionTarget(orgId, connectionId);
  if (!target) throw new Error(notFound);
  if (!target.linked) throw new Error(unverified);
  const provider = providerOf(target.source);
  await provider.ready(ctx, { organizationId: orgId, connectionId });
  return {
    organizationId: orgId,
    connectionId,
    source: target.source,
    provider,
    account: target.externalId,
    kind: target.kind,
    ownerEmail: target.ownerEmail,
  };
}

/**
 * Who connected a person's own account, as Studio knows them: the org's
 * member with that verified email (`member` null when there is none), and
 * whether that is the caller. Null when the hub names nobody (yet).
 */
async function accountOwner(
  ctx: StudioContext,
  orgId: string,
  target: ActionTarget,
): Promise<{
  email: string;
  member: { id: string; name: string | null } | null;
  you: boolean;
} | null> {
  if (!target.ownerEmail) return null;
  const member = await ctx.storage.channels.memberByEmail(
    orgId,
    target.ownerEmail,
  );
  const userId = getUserId(ctx);
  return {
    email: member?.email ?? target.ownerEmail,
    member: member ? { id: member.id, name: member.name } : null,
    you: member !== null && userId !== undefined && member.id === userId,
  };
}

/**
 * Refuses `spec` on a person's own account to anyone but the person who
 * connected it: what of their account the organization reads is theirs to
 * choose. Admins still list it; a bot's or business number's setup stays
 * with whoever has `channels:manage`.
 */
async function requireAccountOwner(
  ctx: StudioContext,
  orgId: string,
  target: ActionTarget,
  spec: ActionSpec,
): Promise<void> {
  if (!ownerOnly(spec, target.kind)) return;
  const owner = await accountOwner(ctx, orgId, target);
  if (owner?.you) return;
  if (!owner) {
    throw new Error(
      "Only the person who connected this account can choose what it ingests, and Studio doesn't know yet who that is: try again in a minute.",
    );
  }
  const who = owner.member?.name ?? owner.email;
  throw new Error(
    owner.member
      ? `Only ${who}, who connected this account, can choose what it ingests.`
      : `Only ${who}, who connected this account, can choose what it ingests, and they aren't a member of this organization.`,
  );
}

/** The calling person's email; an API key's is its creator's. */
async function callerEmail(ctx: StudioContext): Promise<string | undefined> {
  const userId = getUserId(ctx);
  const email =
    ctx.auth.user?.email ??
    (userId && (await ctx.storage.users.findById(userId, userId))?.email);
  return email || undefined;
}

/** The worker acts as the calling person; an API key acts as its creator. */
async function viewerEmail(ctx: StudioContext): Promise<string> {
  const email = await callerEmail(ctx);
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

const SendInput = ActionInput.extend({
  connection_id: ActionInput.shape.connection_id
    .optional()
    .describe(
      "The channel connection to send through. Leave it out to send through the one connection that holds the conversation the arguments name.",
    ),
});

const ActionOutput = z.object({ result: z.unknown() });

export const NOT_ITS_CONVERSATION =
  "That conversation isn't one of this connection's.";

/**
 * A message an action names must be in Studio's copy of the conversation,
 * which the hub forwarder fills about a minute behind the channel.
 */
export const NOT_ITS_MESSAGE =
  "That message isn't in that conversation, or hasn't reached Studio yet: try again in a minute.";

/**
 * Run a bound action: the worker only checks that the account can act where
 * it is told, so the conversation and the queued message it names are
 * checked here first, and the answer is narrowed to the account after.
 */
async function runBound(
  ctx: StudioContext,
  target: ActionTarget,
  tool: string,
  bound: BoundAction,
  /** Who the worker is told acts; the caller, unless said otherwise. */
  actor: () => Promise<WorkerActor> = async () => ({
    viewer: await viewerEmail(ctx),
  }),
) {
  const who = await actor();
  const call = (name: string, args: Record<string, unknown>) =>
    runProviderCall(target.provider, {
      ctx,
      target,
      tool: name,
      args,
      actor: who,
    });
  if (bound.outboxId !== null) {
    const lookup = outboxLookup(target.source, target.account, bound.outboxId);
    if (!lookup.holds(await call("list_outbox", lookup.arguments))) {
      throw new Error(
        "That message isn't one this connection's account queued.",
      );
    }
  }
  if (bound.picks !== null && bound.picks.length > 0) {
    const known = new Set<string>();
    for (const lookup of picksLookup(
      target.source,
      bound.spec,
      target.account,
    )) {
      for (const id of lookup.ids(await call(lookup.tool, lookup.arguments))) {
        known.add(id);
      }
    }
    const stray = bound.picks.filter((id) => !known.has(id));
    if (stray.length > 0) {
      throw new Error(
        `${stray.length} of the picked conversations aren't this connection's account's: refresh the list and pick again.`,
      );
    }
  }
  return call(tool, bound.arguments);
}

/** A member's action on the connection's account, for `scope`'s tool. */
async function runAction(
  input: z.infer<typeof ActionInput>,
  ctx: StudioContext,
  orgId: string,
  runs: (spec: ActionSpec) => void,
) {
  const target = await actionTarget(ctx, orgId, input.connection_id);
  const spec = actionOf(target.source, input.tool);
  runs(spec);
  await requireAccountOwner(ctx, orgId, target, spec);
  const bound = bindAction(
    target.source,
    input.tool,
    input.arguments,
    target.account,
    { kind: target.kind },
  );
  if (bound.conversationId !== null) {
    const conversation = {
      connectionId: input.connection_id,
      conversationId: bound.conversationId,
    };
    if (
      !(await ctx.storage.channels.holdsConversation(orgId, conversation, null))
    ) {
      throw new Error(NOT_ITS_CONVERSATION);
    }
    if (
      bound.messageId !== null &&
      !(await ctx.storage.channels.holdsConversation(
        orgId,
        { ...conversation, messageId: bound.messageId },
        null,
      ))
    ) {
      throw new Error(NOT_ITS_MESSAGE);
    }
  }
  const result = await runBound(
    ctx,
    target,
    input.tool,
    await withSentFile(bound, ctx),
  );
  return { result: boundResult(bound.spec, result, target.account) };
}

const OUT_OF_SCOPE =
  "This key can't send there: the conversation isn't one it reads.";

/** A send through a share key: whose rows it reads, and how refusals read. */
interface ShareSendTarget {
  /** The organization that issued the key, and its connection. */
  organizationId: string;
  connectionId: string;
  scope: ChannelReadScope;
  keyId: string;
  /**
   * The person the worker acts as (whoever created the key) and, from a
   * virtual connection, who asked for the send.
   */
  actor: () => Promise<WorkerActor>;
  /** Who is refused, how a conversation out of reach and an unlinked connection read. */
  who: string;
  outOfScope: string;
  unverified: string;
  /**
   * The organization whose files a send may read by path: a virtual
   * connection's own request. Null for a request made with the key, whose
   * organization is the issuer, never the one whose agent holds it.
   */
  files: StudioContext | null;
}

/**
 * A share key's send, made with the key or from a virtual connection that
 * stores one: only what goes into one conversation (send_message, and on
 * WhatsApp bot_say and react_message), only on a connection a deployment
 * admin linked, and only to a conversation of it the key reads (and a
 * message of that conversation, when the action names one). The worker gets
 * arguments Studio wrote, sends as the connection's account, acts as the
 * person who created the key (it takes no other viewer) and, for a queued
 * message, records the key as its `source` and, from a virtual connection,
 * who asked as `_on_behalf_of`. The caller has already checked the key may
 * send.
 */
async function sendThroughShareKey(
  input: z.infer<typeof ActionInput>,
  ctx: StudioContext,
  key: ShareSendTarget,
) {
  // An unknown connection answers as a conversation out of scope does.
  const target = await actionTarget(
    ctx,
    key.organizationId,
    key.connectionId,
    key.outOfScope,
    key.unverified,
  );
  const bound = bindAction(
    target.source,
    input.tool,
    input.arguments,
    target.account,
    { share: true, who: key.who, kind: target.kind },
  );
  // A key used directly has no organization's files: not a virtual connection.
  if (bound.spec.virtualOnly && !key.files) {
    throw new Error(
      `${key.who} can only run '${input.tool}' from a channel added in an organization.`,
    );
  }
  const conversation = {
    connectionId: key.connectionId,
    conversationId: bound.conversationId ?? "",
  };
  if (
    bound.conversationId === null ||
    !(await ctx.storage.channels.holdsConversation(
      key.organizationId,
      conversation,
      key.scope,
    ))
  ) {
    throw new Error(key.outOfScope);
  }
  if (
    bound.messageId !== null &&
    !(await ctx.storage.channels.holdsConversation(
      key.organizationId,
      { ...conversation, messageId: bound.messageId },
      key.scope,
    ))
  ) {
    throw new Error(NOT_ITS_MESSAGE);
  }
  const sent = await withSentFile(bound, key.files);
  let result: unknown;
  try {
    result = await runBound(
      ctx,
      target,
      input.tool,
      {
        ...sent,
        arguments: {
          ...sent.arguments,
          // Where the worker keeps a sent message's origin (its queue).
          ...(bound.spec.args.includes("source")
            ? { source: `share:${key.keyId}`.slice(0, 40) }
            : {}),
        },
      },
      key.actor,
    );
  } catch (error) {
    // Another organization holds the key: it learns that the send failed,
    // not how the owner's channel is set up. A founder's tool's refusal is
    // about that organization's own DM: what to tell the founder, ids out.
    if (error instanceof ChannelRefusal) {
      if (bound.spec.virtualOnly) throw new Error(error.message);
      throw new Error(error.mayHaveRun ? CHANNEL_BROKE : CHANNEL_REFUSED);
    }
    throw error;
  }
  await keepSentGrantMessage(
    ctx.storage.channels,
    async (args) =>
      runProviderCall(
        target.provider,
        { ctx, target, tool: "list_outbox", args, actor: await key.actor() },
        SENT_LOOKUP_TIMEOUT_MS,
      ),
    {
      organizationId: key.organizationId,
      connectionId: key.connectionId,
      account: target.account,
      conversationId: bound.conversationId,
      tool: input.tool,
      text: input.arguments.text,
      result,
    },
  );
  return { result: shareSendResult(result) };
}

/** How long a send waits to have its message stored (`keepSentGrantMessage`). */
const SENT_LOOKUP_TIMEOUT_MS = 10_000;

const VIRTUAL_READ_ONLY = "This channel can't send messages.";

/**
 * Who asked for a virtual send, as the worker records it next to the
 * message: the caller's email (or user id) and the org they called from.
 * Only a record: a caller without either still sends.
 */
async function askedBy(ctx: StudioContext): Promise<string | undefined> {
  const userId = getUserId(ctx);
  const who =
    (await callerEmail(ctx).catch(() => undefined)) ??
    (userId ? `user ${userId}` : undefined);
  if (!who) return undefined;
  const org = ctx.organization?.slug ?? ctx.organization?.id;
  return org ? `${who} (org ${org})` : who;
}

/**
 * Who created the key behind a virtual connection: the worker acts as them,
 * and records the caller who asked.
 */
const keyCreator =
  (ctx: StudioContext, origin: VirtualOrigin) =>
  async (): Promise<WorkerActor> => {
    const creator = await ctx.storage.users.findById(
      origin.keyUserId,
      origin.keyUserId,
    );
    if (!creator?.email) throw new Error(VIRTUAL_READ_ONLY);
    return { viewer: creator.email, onBehalfOf: await askedBy(ctx) };
  };

/**
 * A send from a virtual connection: the same check as a request made with
 * its key, against the organization that issued it. The message goes out
 * as that connection's account, under the name of whoever created the key.
 */
async function sendThroughVirtual(
  input: z.infer<typeof ActionInput>,
  ctx: StudioContext,
  origin: VirtualOrigin | undefined,
) {
  if (!origin?.scope.canSend) throw new Error(VIRTUAL_READ_ONLY);
  // The worker records the key as the message's source and the caller's
  // email and org slug as `on_behalf_of`; this line keeps their ids.
  console.info(
    JSON.stringify({
      event: "channels_virtual_send",
      organizationId: ctx.organization?.id,
      userId: getUserId(ctx),
      keyId: origin.keyId,
    }),
  );
  return sendThroughShareKey(input, ctx, {
    organizationId: origin.organizationId,
    connectionId: origin.connectionId,
    scope: origin.scope,
    keyId: origin.keyId,
    actor: keyCreator(ctx, origin),
    who: "This channel",
    outOfScope: "That conversation isn't in this channel.",
    // The other side's setup is not this organization's to read about.
    unverified: VIRTUAL_READ_ONLY,
    files: ctx,
  });
}

/**
 * The org's channels added with a key that may send into one of these
 * conversations: the key permits sending and reads the conversation in the
 * issuing organization.
 */
async function virtualHolding(
  ctx: StudioContext,
  orgId: string,
  named: { source: string; conversationId: string }[],
): Promise<string[]> {
  const rows = (
    await ctx.storage.channels.listVirtualConnections(orgId)
  ).filter((row) => named.some((n) => n.source === row.source));
  if (rows.length === 0) return [];
  const origins = await resolveVirtual(ctx, orgId, rows, SHARE_KEY_SEND_TOOL);
  const held = await Promise.all(
    rows.map(async (row) => {
      const origin = origins.get(row.id);
      if (!origin?.scope.canSend) return false;
      for (const { source, conversationId } of named) {
        if (
          source === row.source &&
          (await ctx.storage.channels.holdsConversation(
            origin.organizationId,
            { connectionId: origin.connectionId, conversationId },
            origin.scope,
          ))
        ) {
          return true;
        }
      }
      return false;
    }),
  );
  return rows.filter((_, i) => held[i]).map((row) => row.id);
}

/**
 * The connection a send goes through when the caller names only the
 * conversation, in the tool's own argument (`group_jid`, `chat`,
 * `channel_id`, `conversation_id`): the one this caller can send through
 * that holds it. For a member, a linked connection of the org or a channel
 * added with a key that sends there; for a share key, a linked connection
 * of the issuing org where the key reads the conversation. None or several
 * is refused. The send then runs every check it runs with `connection_id`
 * given, so leaving it out reaches nothing more.
 */
async function connectionOfConversation(
  ctx: StudioContext,
  orgId: string,
  scope: ShareScope | null,
  tool: string,
  args: Record<string, unknown>,
): Promise<string> {
  const named = conversationsNamed(tool, args);
  if (named.length === 0) {
    const argsOf = conversationArgs(tool);
    throw new Error(
      argsOf.length > 0
        ? `Pass connection_id, or name the conversation in 'arguments' (${argsOf.map((a) => `${a.arg} on ${a.source}`).join(", ")}).`
        : `'${tool}' names no conversation: pass connection_id.`,
    );
  }
  const found = [
    ...(await ctx.storage.channels.connectionsHolding(orgId, named, scope)),
    // A share key gets no channel this org added with a key.
    ...(scope ? [] : await virtualHolding(ctx, orgId, named)),
  ];
  const [only] = found;
  if (only !== undefined && found.length === 1) return only;
  if (found.length === 0) {
    throw new Error(
      "No channel connection you can send through holds that conversation: check its id (CHANNELS_CONVERSATION_LIST) or pass connection_id.",
    );
  }
  const names = new Map(
    (await ctx.storage.channels.listConnections(orgId, scope)).map((c) => [
      c.id,
      forScope(c, scope).name,
    ]),
  );
  const candidates = found.map((id) => {
    const name = names.get(id);
    return name ? `${id} (${name})` : id;
  });
  throw new Error(
    `That conversation is in ${found.length} channel connections you can send through: pass connection_id, one of ${candidates.join(", ")}.`,
  );
}

export const CHANNELS_ACTION_LIST = defineTool({
  name: "CHANNELS_ACTION_LIST",
  description:
    "List what can be run on a channel connection's account at its worker (send a message, pick what it indexes, its settings…), with each action's input schema and the capability it needs. The account is always the connection's: the schemas leave it out. Run `channels:send` actions and `channels:read` ones (a live read at the source, such as a Jira issue's transitions) with CHANNELS_ACTION_SEND (which also takes just the conversation, without `connection_id`), and `channels:manage` ones with CHANNELS_ACTION_CALL. Only a connection a deployment admin linked to the channels hub has actions. On a person's own account (a Google Chat, Teams or paired WhatsApp login), the actions that choose what it ingests are `owner_only`: only `owner`, who connected it, runs them.",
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
        scope: z.enum(["channels:send", "channels:read", "channels:manage"]),
        /**
         * Only the person who connected the account runs it (`owner`): it
         * chooses what a person's own account ingests.
         */
        owner_only: z.boolean(),
        input_schema: z.unknown(),
      }),
    ),
    /**
     * Who connected the account, when it is one person's own login: their
     * name in this organization (null when they aren't a member) and whether
     * it is you. Null on a bot's account, or while Studio doesn't know yet.
     */
    owner: z
      .object({
        email: z.string(),
        name: z.string().nullable(),
        you: z.boolean(),
      })
      .nullable(),
  }),
  handler: async (input, ctx) => {
    const org = await channelsWrite(ctx);
    const { rows, origins } = await virtualConnections(
      ctx,
      org.id,
      null,
      SHARE_KEY_SEND_TOOL,
      input.connection_id,
    );
    const [virtual] = rows;
    if (virtual) {
      // All a virtual connection can do is send into a conversation, when
      // its key allows it and the connection it sends through is linked.
      const origin = origins.get(virtual.id);
      if (!origin?.scope.canSend) return { actions: [], owner: null };
      const target = await ctx.storage.channels.actionTarget(
        origin.organizationId,
        origin.connectionId,
      );
      if (!target?.linked) return { actions: [], owner: null };
      return {
        actions: listedActions(
          target.source,
          await providerOf(target.source).listTools(),
          { share: true, virtual: true },
        ),
        owner: null,
      };
    }
    const target = await actionTarget(ctx, org.id, input.connection_id);
    const actions = listedActions(
      target.source,
      await target.provider.listTools(),
      { kind: target.kind },
    );
    const owner = actions.some((a) => a.owner_only)
      ? await accountOwner(ctx, org.id, target)
      : null;
    return {
      actions,
      owner: owner && {
        email: owner.email,
        name: owner.member?.name ?? null,
        you: owner.you,
      },
    };
  },
});

export const CHANNELS_ACTION_CALL = defineTool({
  name: "CHANNELS_ACTION_CALL",
  description:
    "Run one of the setup actions CHANNELS_ACTION_LIST shows for a channel connection (what it indexes, its settings, reconnecting…), as you, on the connection's own account: `arguments` can't name another. An `owner_only` action runs only for the person who connected the account. Sending and live reads (`channels:send` and `channels:read` actions) go through CHANNELS_ACTION_SEND.",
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
    const org = await channelsWrite(ctx);
    await refuseVirtual(
      ctx,
      org.id,
      input.connection_id,
      "This channel has no setup actions.",
    );
    return runAction(input, ctx, org.id, (spec) => {
      if (spec.scope !== "channels:manage") {
        throw new Error(
          `'${input.tool}' sends, changes what was sent or reads the channel live: run it with CHANNELS_ACTION_SEND.`,
        );
      }
    });
  },
});

export const CHANNELS_EVENT_LIST = defineTool({
  name: "CHANNELS_EVENT_LIST",
  description:
    "List the events a channel connection emits, which a channel_trigger (AUTOMATION_TRIGGER_ADD) starts on: each one's `type` (the trigger's `event_type`), what it is, whether it carries a conversation (`conversational`: its trigger takes `params.conversation`, on by default, and runs one chat per segment of a conversation; `conversation_optional`: it may be turned off, one run per event; `addressed_any`: its `params.addressed` may be \"any\", every event but the connection's own account's), and the JSON schema of the `params` that narrow it. An event that isn't conversational starts one run per event.",
  annotations: {
    title: "List Channel Events",
    readOnlyHint: true,
    destructiveHint: false,
    idempotentHint: true,
    openWorldHint: false,
  },
  inputSchema: z.object({ connection_id: z.string().min(1).max(100) }),
  outputSchema: z.object({
    events: z.array(
      z.object({
        type: z.string(),
        label: z.string(),
        description: z.string(),
        conversational: z.boolean(),
        conversation_optional: z.boolean(),
        addressed_any: z.boolean(),
        params_schema: z.unknown(),
      }),
    ),
  }),
  handler: async (input, ctx) => {
    const { org, scope } = await channelsRead(ctx);
    const connection = (
      await ctx.storage.channels.listConnections(org.id, scope)
    ).find((c) => c.id === input.connection_id);
    if (!connection) throw new Error(NOT_FOUND);
    return {
      events: providerOf(connection.source).events.map((e) => ({
        type: e.type,
        label: e.label,
        description: e.description,
        conversational: e.conversational,
        conversation_optional: e.conversational && e.conversationOptional,
        addressed_any: e.conversational && e.addressedAny,
        params_schema: z.toJSONSchema(e.paramsSchema, { io: "input" }),
      })),
    };
  },
});

export const CHANNELS_ACTION_SEND = defineTool({
  name: "CHANNELS_ACTION_SEND",
  description:
    "Send, edit or cancel a message through a channel connection of this organization, or run a live read on it (a `channels:read` action), as you: `connection_id` is the channel connection here (CHANNELS_CONNECTION_LIST), one a deployment admin linked or one added with a key. Leave `connection_id` out when the arguments name the conversation (whatsapp `group_jid` or `chat`, discord `channel_id`, slack or jira `conversation_id`, each the conversation's `id` as CHANNELS_CONVERSATION_LIST returns it): Studio sends through the one connection you can send through that holds it, and asks for `connection_id` when none or several do, so a stored conversation id is enough to send to it later. `tool` is one of what CHANNELS_ACTION_LIST shows for the connection, with its inputs. It goes out as the connection's own account (never name the account: Studio fills it), to a conversation that connection holds; the queue shows only that account's messages. On whatsapp (chats are groups, …@g.us; on a Cloud API number also its customer chats, <digits>@s.whatsapp.net, for send_message): send_message {group_jid, text, reply_to?, image_path?, template?} (`template`, on a Cloud API customer chat more than 24 hours after their last message: the approved template `text` fills, one of dex_daily, dex_update, dex_follow_up, as CHANNELS_ACTION_LIST describes them); bot_say {chat, text}, one short line right away, only where someone wrote to the bot in the last day; react_message {chat, message_id, participant?, emoji}, an emoji on a message of that group (participant: who wrote it; an empty emoji removes the reaction). To send an image, save it in the organization's home folder and pass its path as `image_path` (`/app/org/home/<path>`): Studio reads it with your access and sends it if it is a JPEG, PNG or WebP of at most 5 MB, with `text` as its caption. Studio takes no image in base64 (`image`). A channel added with a key sends `image_path` from your own organization's files; a share key used directly sends no image. A connection added with a key, or a share key, created with `can_send` runs only send_message, bot_say and react_message, in a conversation it reads (and, from a connection added with a key, on a WhatsApp Cloud API number's DM: invite {chat, phone}, daily_ready {chat, image_url, preview_url, summary}, daily_mute {chat, muted}, preview_link {chat, preview_url}); on discord and slack only send_message (`channel_id` / `conversation_id`, `text`, optionally `reply_to` / `thread`), which take no file. On jira (a conversation is a board, `board:<id>`; an issue is its thread, root message `issue:<id>`): send_message {conversation_id, thread, text} comments on the issue, and transition_issue, assign_issue, edit_labels, add_remote_link, create_issue, plus the reads list_transitions and search_issues, as CHANNELS_ACTION_LIST shows them; a key sends only send_message.",
  annotations: {
    title: "Send Through a Channel",
    readOnlyHint: false,
    destructiveHint: true,
    idempotentHint: false,
    openWorldHint: true,
  },
  inputSchema: SendInput,
  outputSchema: ActionOutput,
  handler: async (sent, ctx) => {
    const { org, scope } = await channelsRead(ctx);
    if (scope && !scope.canSend) {
      throw new Error("A shared channels key can only read.");
    }
    const input = {
      ...sent,
      connection_id:
        sent.connection_id ??
        (await connectionOfConversation(
          ctx,
          org.id,
          scope,
          sent.tool,
          sent.arguments,
        )),
    };
    if (scope) {
      return sendThroughShareKey(input, ctx, {
        organizationId: org.id,
        connectionId: input.connection_id,
        scope,
        keyId: ctx.auth.apiKey?.id ?? "",
        actor: async () => ({ viewer: await viewerEmail(ctx) }),
        who: "A shared channels key",
        outOfScope: OUT_OF_SCOPE,
        unverified: UNVERIFIED,
        files: null,
      });
    }
    const { rows, origins } = await virtualConnections(
      ctx,
      org.id,
      scope,
      SHARE_KEY_SEND_TOOL,
      input.connection_id,
    );
    const [virtual] = rows;
    if (virtual) {
      return sendThroughVirtual(input, ctx, origins.get(virtual.id));
    }
    // `channels:read` actions run for whoever runs sends: no new access.
    return runAction(input, ctx, org.id, (spec) => {
      if (spec.scope === "channels:manage") {
        throw new Error(
          `'${input.tool}' is a setup action: run it with CHANNELS_ACTION_CALL.`,
        );
      }
    });
  },
});

/** At least this far ahead: a follow-up is not a way to send now. */
const FOLLOW_UP_MIN_AHEAD_MS = 60_000;
const FOLLOW_UP_MAX_AHEAD_MS = 30 * 24 * 60 * 60 * 1000;
/** A recurring follow-up's runs are at least this far apart. */
const FOLLOW_UP_MIN_EVERY_MS = 12 * 60 * 60 * 1000;
/** Pending per conversation, recurring ones included, so an agent in a loop
 *  can't pile up turns. */
const FOLLOW_UP_MAX_PENDING = 5;
/** Scheduled per conversation in a week, fired or not: a follow-up's run
 *  can schedule the next one, and the chain has to end. */
const FOLLOW_UP_MAX_WEEKLY = 10;
const WEEK_MS = 7 * 24 * 60 * 60 * 1000;

/** The cron's first run, refused when it has none or runs too often. */
function recurringStart(every: string): Date {
  let runs: Date[];
  try {
    runs = new Cron(every, { timezone: "UTC" }).nextRuns(4);
  } catch {
    throw new Error("`every` isn't a cron expression (5 fields, in UTC).");
  }
  const [first] = runs;
  if (!first) throw new Error("`every` has no future runs.");
  for (let i = 1; i < runs.length; i++) {
    if (runs[i]!.getTime() - runs[i - 1]!.getTime() < FOLLOW_UP_MIN_EVERY_MS) {
      throw new Error(
        "A recurring follow-up runs at most every 12 hours: widen `every`.",
      );
    }
  }
  return first;
}

export const CHANNELS_FOLLOW_UP_SCHEDULE = defineTool({
  name: "CHANNELS_FOLLOW_UP_SCHEDULE",
  description:
    'Schedule a message you will send to a channel conversation later, once (`at`) or on a schedule (`every`). Never tell someone you will write back at a time ("tomorrow at 9 I\'ll send you…", "every day at 9…") without scheduling it here in the same turn. Each time, a new chat of your agent starts with `note` and the conversation\'s latest messages, and sends it through the channel. `at` is an ISO time with its offset, from a minute to 30 days ahead. `every` is a cron in UTC (9:00 in Brasília is `0 12 * * *`), at most every 12 hours, and repeats until cancelled; it skips its runs while nobody but you has written in the conversation for 7 days, and AUTOMATION_UPDATE with `active: false` pauses it. A conversation holds 5 pending, and 10 scheduled in a week, at most. `note` says what you promised, for a run that won\'t see this chat. Returns `automation_id`: AUTOMATION_DELETE on it cancels the follow-up.',
  annotations: {
    title: "Schedule a Channel Follow-up",
    readOnlyHint: false,
    destructiveHint: false,
    idempotentHint: false,
    openWorldHint: true,
  },
  inputSchema: z
    .object({
      connection_id: z.string().min(1).max(100),
      conversation_id: z.string().min(1).max(512),
      at: z.iso.datetime({ offset: true }).optional(),
      every: z.string().trim().min(1).max(100).optional(),
      note: z.string().trim().min(1).max(2000),
    })
    .refine((i) => (i.at === undefined) !== (i.every === undefined), {
      message: "Give `at` for once or `every` for a schedule, not both.",
    }),
  outputSchema: z.object({
    id: z.string(),
    automation_id: z.string(),
    at: z.string().describe("When it first runs."),
  }),
  handler: async (input, ctx) => {
    const { org, scope } = await channelsRead(ctx);
    if (scope) {
      throw new Error("A shared channels key can't schedule follow-ups.");
    }
    const userId = getUserId(ctx);
    if (!userId) throw new Error("Unable to determine user identity");
    const at = input.every ? recurringStart(input.every) : new Date(input.at!);
    if (!input.every) {
      const ahead = at.getTime() - Date.now();
      if (ahead < FOLLOW_UP_MIN_AHEAD_MS || ahead > FOLLOW_UP_MAX_AHEAD_MS) {
        throw new Error(
          "`at` must be between a minute and 30 days from now. To write now, use CHANNELS_ACTION_SEND.",
        );
      }
    }
    // Scheduled is cancellable: whoever can't delete automations can't make one.
    if (!(await ctx.access.can("AUTOMATION_DELETE"))) {
      throw new Error(
        "Scheduling a follow-up needs permission to delete automations, which is how one is cancelled.",
      );
    }
    const target = {
      connectionId: input.connection_id,
      conversationId: input.conversation_id,
    };
    if (!(await eventReadSource(ctx, org.id, target))) {
      throw new Error(
        "You can't read that conversation through that connection: check both ids with CHANNELS_CONVERSATION_LIST.",
      );
    }
    // The agent of the chat that promised it; Decopilot outside one.
    const threadId = ctx.auth.boundThreadId ?? ctx.metadata?.threadId;
    const thread = threadId ? await ctx.storage.threads.get(threadId) : null;
    const note = input.note;
    const automation = await ctx.storage.automations.create({
      organization_id: org.id,
      created_by: userId,
      name: `Follow-up: ${note.length > 60 ? `${note.slice(0, 60)}…` : note}`,
      messages: JSON.stringify(
        normalizeMessages(
          followUpInstruction({
            note,
            scheduledAt: new Date().toISOString(),
            when: input.every
              ? `on the schedule \`${input.every}\` (cron, UTC)`
              : `at ${at.toISOString()}`,
            connectionId: input.connection_id,
            conversationId: input.conversation_id,
          }),
        ),
      ),
      models: JSON.stringify({ tier: "smart" }),
      tools: null,
      max_agent_steps: null,
      temperature: 0.5,
      active: true,
      virtual_mcp_id: thread?.virtual_mcp_id ?? getDecopilotId(org.id),
    });
    const followUp = await ctx.storage.channels.createFollowUp({
      organizationId: org.id,
      automationId: automation.id,
      ...target,
      fireAt: at,
      cron: input.every ?? null,
      maxPending: FOLLOW_UP_MAX_PENDING,
      maxRecent: FOLLOW_UP_MAX_WEEKLY,
      recentSince: new Date(Date.now() - WEEK_MS),
    });
    if ("full" in followUp) {
      await ctx.storage.automations.delete(automation.id, org.id);
      throw new Error(
        followUp.full === "pending"
          ? `This conversation already has ${FOLLOW_UP_MAX_PENDING} follow-ups pending: cancel one with AUTOMATION_DELETE first.`
          : `This conversation already had ${FOLLOW_UP_MAX_WEEKLY} follow-ups scheduled this week: wait for the person to write back.`,
      );
    }
    return {
      id: followUp.id,
      automation_id: automation.id,
      at: at.toISOString(),
    };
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
    "Add or remove label values on a channel conversation and set its visibility (external = readable by share keys for one of its labels). A channel source can't set the visibility of a stored conversation, but where a person trusts the participants it reports (CHANNELS_LABEL_RULE_TRUST_SET), reporting one that a label rule matches makes the conversation external. Labels are Studio's too: the channels hub sets none. Only a worker that sends labels through the ingest route keeps its own (`source: ingest`), and those come back with its next event. A label a rule gives (CHANNELS_LABEL_RULE_SAVE, `source: rule`) comes back at once: change the rule, or set the visibility to `internal`. Once visibility is set here no rule changes it. While `external_by_rule` is true, only the rules' labels (`by_rule`) share the conversation; set `external` to share it through every label it carries.",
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
  outputSchema: ConversationSchema.pick({
    visibility: true,
    external_by_rule: true,
    visibility_by_person: true,
    labels: true,
  }),
  handler: async (input, ctx) => {
    const org = await channelsWrite(ctx);
    await refuseVirtual(
      ctx,
      org.id,
      input.connection_id,
      "This channel's conversations can't be labeled or shared.",
    );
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

/** Why a virtual connection has no label rules. */
const VIRTUAL_RULES =
  "A channel added with a key has no label rules: the organization that shared it decides who reads it.";

const LabelRuleSchema = z.object({
  id: z.string(),
  kind: z.enum(["email_domain", "email"]),
  value: z.string(),
  label: LabelSchema,
});

/** Stored conversations a change would open: nothing changed yet. */
const SharingPreviewSchema = z.object({
  count: z.number(),
  /** The first 50. */
  conversations: z.array(
    z.object({ id: z.string(), title: z.string().nullable() }),
  ),
  /** Stands for exactly these: pass it back as `confirm_sharing`. */
  confirm: z.string(),
});
const ConfirmSharingSchema = z
  .string()
  .max(64)
  .optional()
  .describe(
    "The `confirm` of the `to_share` the person was shown and agreed to. If the conversations changed since, nothing changes and the new list comes back.",
  );

export const CHANNELS_LABEL_RULE_LIST = defineTool({
  name: "CHANNELS_LABEL_RULE_LIST",
  description:
    "List a channel connection's label rules: which participants' emails or email domains give its conversations which label. `trusted_at` is since when they act on the participants the source reports; null: they share nothing (CHANNELS_LABEL_RULE_TRUST_SET). `shares` are the latest 50 times a rule opened a conversation to a label's readers: which rule, which label, when. A rule that matched a conversation already shared through the same label isn't listed.",
  annotations: {
    title: "List Channel Label Rules",
    readOnlyHint: true,
    destructiveHint: false,
    idempotentHint: true,
    openWorldHint: false,
  },
  inputSchema: z.object({ connection_id: z.string().min(1).max(100) }),
  outputSchema: z.object({
    rules: z.array(LabelRuleSchema),
    trusted_at: z.string().nullable(),
    shares: z.array(
      z.object({
        conversation_id: z.string(),
        title: z.string().nullable(),
        rule_id: z.string(),
        value: z.string(),
        label: z.string(),
        shared_at: z.string(),
      }),
    ),
  }),
  handler: async (input, ctx) => {
    const org = await channelsWrite(ctx);
    const { channels } = ctx.storage;
    const [rules, trusted_at, shares] = await Promise.all([
      channels.listLabelRules(org.id, input.connection_id),
      channels.participantsTrustedAt(org.id, input.connection_id),
      channels.listLabelRuleShares(org.id, input.connection_id),
    ]);
    return { rules, trusted_at, shares };
  },
});

export const CHANNELS_LABEL_RULE_SAVE = defineTool({
  name: "CHANNELS_LABEL_RULE_SAVE",
  description:
    "Create a channel connection's label rule, or change the one `id` names. A conversation where someone taking part has the email `value` (`kind: email`), or an email at the domain `value` (`kind: email_domain`; exact, a subdomain needs its own rule), gets the label and becomes external: every share key for that label reads it, whole. It applies to conversations already stored and to new ones. Rules act only while the connection's participants are trusted (CHANNELS_LABEL_RULE_TRUST_SET), and never on a conversation that came from another connection. When it would open conversations already stored, nothing is saved: `id` is null and `to_share` lists them. Show them to the person, and only if they agree call again with its `confirm` as `confirm_sharing`. A conversation whose participants are reported later is shared then, without asking; CHANNELS_LABEL_RULE_LIST shows it. A domain anyone can have an address at (gmail.com) is refused: use `kind: email`. An email matches as written, `+tags` included. Participants are the ones the channel's source reports, not whoever wrote: with a source that doesn't report them, no conversation matches. A conversation matching several rules gets all their labels. Labels and visibility a person set stay as they are (`visibility_by_person`); a conversation made internal before label rules existed may not be known as such. Changing or deleting the rule takes back what only it gave. `label_value_id` comes from CHANNELS_LABEL_LIST.",
  annotations: {
    title: "Save Channel Label Rule",
    readOnlyHint: false,
    destructiveHint: true,
    idempotentHint: false,
    openWorldHint: false,
  },
  inputSchema: z.object({
    connection_id: z.string().min(1).max(100),
    id: z.string().min(1).max(100).optional(),
    kind: LabelRuleSchema.shape.kind,
    value: z.string().min(1).max(254),
    label_value_id: z.string().min(1).max(100),
    confirm_sharing: ConfirmSharingSchema,
  }),
  outputSchema: z.object({
    id: z.string().nullable(),
    to_share: SharingPreviewSchema.nullable(),
  }),
  handler: async (input, ctx) => {
    const org = await channelsWrite(ctx);
    await refuseVirtual(ctx, org.id, input.connection_id, VIRTUAL_RULES);
    const value = labelRuleValue(input.kind, input.value);
    if (!value) {
      throw new Error(
        input.kind === "email"
          ? "Not an email: write ana@example.com"
          : "Not a domain: write example.com",
      );
    }
    if (input.kind === "email_domain" && isSharedMailDomain(value)) {
      throw new Error(
        `Anyone can have an address at ${value}, so a rule for it would share other people's conversations. Make a rule for the person's exact email instead.`,
      );
    }
    const saved = await ctx.storage.channels.saveLabelRule(
      org.id,
      input.connection_id,
      {
        id: input.id,
        kind: input.kind,
        value,
        labelValueId: input.label_value_id,
      },
      input.confirm_sharing,
    );
    if (saved === "duplicate") {
      throw new Error("This channel already has that rule.");
    }
    if (saved === "full") {
      throw new Error(`A channel has at most ${MAX_LABEL_RULES} label rules.`);
    }
    if (!saved) {
      throw new Error("Channel connection, label value or rule not found.");
    }
    return "toShare" in saved
      ? { id: null, to_share: saved.toShare }
      : { id: saved.id, to_share: null };
  },
});

export const CHANNELS_LABEL_RULE_TRUST_SET = defineTool({
  name: "CHANNELS_LABEL_RULE_TRUST_SET",
  description:
    "Turn on or off whether a channel connection's label rules act on the participants its source reports. Off until someone turns it on. Studio doesn't verify participants: once on, whoever holds the connection's ingestion token, and on some channels anyone who can add a person to a conversation, can open a conversation to another organization by naming a participant a rule matches. Turn it on only for a source that checks who takes part. When that would open conversations already stored, nothing changes: `to_share` lists them. Show them to the person, and only if they agree call again with its `confirm` as `confirm_sharing`. Turned off, what only a rule shared goes back to internal.",
  annotations: {
    title: "Trust Channel Participants",
    readOnlyHint: false,
    destructiveHint: true,
    idempotentHint: true,
    openWorldHint: false,
  },
  inputSchema: z.object({
    connection_id: z.string().min(1).max(100),
    trusted: z.boolean(),
    confirm_sharing: ConfirmSharingSchema,
  }),
  outputSchema: z.object({
    trusted: z.boolean(),
    to_share: SharingPreviewSchema.nullable(),
  }),
  handler: async (input, ctx) => {
    const org = await channelsWrite(ctx);
    await refuseVirtual(ctx, org.id, input.connection_id, VIRTUAL_RULES);
    const set = await ctx.storage.channels.trustParticipants(
      org.id,
      input.connection_id,
      {
        trusted: input.trusted,
        userId: getUserId(ctx) ?? null,
        confirmed: input.confirm_sharing,
      },
    );
    if ("toShare" in set) return { trusted: false, to_share: set.toShare };
    if (!set.done) throw new Error(NOT_FOUND);
    return { trusted: input.trusted, to_share: null };
  },
});

export const CHANNELS_LABEL_RULE_DELETE = defineTool({
  name: "CHANNELS_LABEL_RULE_DELETE",
  description:
    "Delete a channel connection's label rule. Conversations lose the label it alone gave them, and the ones only a rule shared go back to internal. Labels and visibility a person set stay.",
  annotations: {
    title: "Delete Channel Label Rule",
    readOnlyHint: false,
    destructiveHint: true,
    idempotentHint: true,
    openWorldHint: false,
  },
  inputSchema: z.object({
    connection_id: z.string().min(1).max(100),
    id: z.string().min(1).max(100),
  }),
  outputSchema: z.object({ deleted: z.boolean() }),
  handler: async (input, ctx) => {
    const org = await channelsWrite(ctx);
    return {
      deleted: await ctx.storage.channels.deleteLabelRule(
        org.id,
        input.connection_id,
        input.id,
      ),
    };
  },
});

export const CHANNELS_CONVERSATION_DISPATCHER_SET = defineTool({
  name: "CHANNELS_CONVERSATION_DISPATCHER_SET",
  description:
    "Turn a channel conversation's dispatcher on or off. With it on, messages addressed to the channel's bot in it (a DM, a mention, a reply to it) are handed to an agent. Turned on, it starts after the conversation's newest message: what was said before is not answered. Nothing dispatches yet; the switch is stored.",
  annotations: {
    title: "Set Channel Conversation Dispatcher",
    readOnlyHint: false,
    destructiveHint: false,
    idempotentHint: true,
    openWorldHint: false,
  },
  inputSchema: z.object({
    connection_id: z.string().min(1).max(100),
    conversation_id: z.string().min(1).max(512),
    enabled: z.boolean(),
  }),
  outputSchema: z.object({ dispatcher_enabled: z.boolean() }),
  handler: async (input, ctx) => {
    const org = await channelsWrite(ctx);
    await refuseVirtual(
      ctx,
      org.id,
      input.connection_id,
      "This channel's conversations are dispatched by the organization that shared them.",
    );
    const set = await ctx.storage.channels.setConversationDispatcher(org.id, {
      connectionId: input.connection_id,
      conversationId: input.conversation_id,
      enabled: input.enabled,
    });
    if (!set) throw new Error("Conversation not found");
    return { dispatcher_enabled: input.enabled };
  },
});

/** Why a virtual connection has no policy of its own. */
const VIRTUAL_POLICY =
  "A channel added with a key follows the policy of the connection it reads, which the organization that shared it sets.";

export const CHANNELS_CONNECTION_POLICY_GET = defineTool({
  name: "CHANNELS_CONNECTION_POLICY_GET",
  description:
    "Get a channel connection's policy: whose messages are offered to the organization's automations (`allow`, `addressed_only`, `block`) and what the account says on first contact (`welcome_message`). An empty policy offers every message. A message the policy refuses is still stored, and offered to no automation; a founder's DM it refuses is answered by nobody. A deco.chat connection with no policy saved shows the reply settings it kept before.",
  annotations: {
    title: "Get Channel Connection Policy",
    readOnlyHint: true,
    destructiveHint: false,
    idempotentHint: true,
    openWorldHint: false,
  },
  inputSchema: z.object({ id: z.string().min(1).max(100) }),
  outputSchema: z.object({ policy: ChannelPolicySchema }),
  handler: async (input, ctx) => {
    const org = await channelsWrite(ctx);
    await refuseVirtual(ctx, org.id, input.id, VIRTUAL_POLICY);
    const row = await ctx.storage.channels.connectionPolicy(input.id);
    if (!row || row.organizationId !== org.id) throw new Error(NOT_FOUND);
    const policy = await effectivePolicy(
      {
        channels: ctx.storage.channels,
        credentials: ctx.storage.channelCredentials,
      },
      input.id,
    );
    return { policy: policy ?? {} };
  },
});

export const CHANNELS_CONNECTION_POLICY_SET = defineTool({
  name: "CHANNELS_CONNECTION_POLICY_SET",
  description:
    "Replace a channel connection's policy (null clears it: every message is offered). `allow`: only people matching one of `email_domains` (exact, no subdomains) or `phones` (with the country code, as +15550000000) are answered; `scope` `room` (the default) needs everyone in the conversation to match, `author` only each message's author. `addressed_only`: only messages addressed to the account (a 1:1 conversation, a mention, a reply to it); with `allow` in `author` scope, only mentions from those people. `block`: authors never answered, by email, email domain or phone; with it on, an author the channel can't identify isn't answered either, but one it knows only by phone isn't caught by a blocked email or domain, nor one it knows only by email by a blocked phone. A Brazilian mobile matches with or without its ninth digit. `welcome_message`: said on first contact where the channel can (deco.chat today). Who people are comes from the channel: deco.chat by email; WhatsApp by the phone and email Studio stored for them, or in a 1:1 conversation by its phone. In `room` scope a WhatsApp conversation's people are those who wrote among its newest messages, and the account's own number can count as one of them: add it to `phones` too, or use `author`. An allowlist fails closed: someone the channel can't name is not answered. Messages are checked as they arrive; one already offered is not checked again. The policy decides which messages start a run, not what an agent can read. It covers messages only: a Jira issue changing status still starts the automations on that event.",
  annotations: {
    title: "Set Channel Connection Policy",
    readOnlyHint: false,
    destructiveHint: false,
    idempotentHint: true,
    openWorldHint: false,
  },
  inputSchema: z.object({
    id: z.string().min(1).max(100),
    policy: ChannelPolicySchema.nullable(),
  }),
  outputSchema: z.object({ policy: ChannelPolicySchema }),
  handler: async (input, ctx) => {
    const org = await channelsWrite(ctx);
    await refuseVirtual(ctx, org.id, input.id, VIRTUAL_POLICY);
    const policy = tidyPolicy(input.policy ?? {});
    const set = await ctx.storage.channels.setConnectionPolicy(
      org.id,
      input.id,
      policy,
    );
    if (!set) throw new Error(NOT_FOUND);
    const saved = await ctx.storage.channels.connectionPolicy(input.id);
    if (saved) {
      await nativeProviderOf(saved.source)?.policySaved?.(
        ctx,
        { organizationId: org.id, connectionId: input.id },
        policy,
      );
    }
    return { policy };
  },
});

export const CHANNELS_SHARE_KEY_CREATE = defineTool({
  name: "CHANNELS_SHARE_KEY_CREATE",
  description:
    "Create an API key another organization can save as an MCP connection to read this organization's external conversations that carry one of the given label values, and nothing else. With `can_send` the key also posts messages to those same conversations through CHANNELS_ACTION_SEND; they go out as the channel's bot, recorded under your name. With `events`, new messages there also start the message-trigger automations of the organization that adds the key. Revoke it like any API key. The key is shown only this once.",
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
    can_send: z
      .boolean()
      .optional()
      .describe(
        "Also let the key send messages to the conversations it reads. Off: read only.",
      ),
    events: z
      .boolean()
      .optional()
      .describe(
        "Also let new messages in the conversations it reads start the message-trigger automations of the organization that adds the key. Off: that organization only reads.",
      ),
    expires_in_days: z
      .number()
      .int()
      .min(1)
      .max(API_KEY_MAX_EXPIRES_IN_DAYS)
      .optional()
      .describe(
        `Days until the key expires, at most ${API_KEY_MAX_EXPIRES_IN_DAYS}. Omitted: it never expires.`,
      ),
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
    const base = input.can_send
      ? [...SHARE_KEY_TOOLS, SHARE_KEY_SEND_TOOL]
      : SHARE_KEY_TOOLS;
    const withFeed = { self: [...base, SHARE_KEY_FEED_TOOL] };
    const permissions = (await ctx.access.canGrant(withFeed))
      ? withFeed
      : { self: base };
    if (!(await ctx.access.canGrant(permissions))) {
      throw new Error(
        "Insufficient privileges: a share key cannot read or send what you can't.",
      );
    }
    const created = await ctx.boundAuth.apiKey.create({
      name: input.name,
      permissions,
      expiresIn: input.expires_in_days
        ? input.expires_in_days * 24 * 60 * 60
        : undefined,
      metadata: shareKeyMetadata(ctx.organization, labelValueIds, {
        canSend: input.can_send === true,
        events: input.events === true,
      }),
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

const ShareKeySchema = z.object({
  id: z.string(),
  name: z.string(),
  /** The label value ids in its scope, including ones deleted since. */
  label_value_ids: z.array(z.string()),
  can_send: z.boolean(),
  events: z.boolean(),
  expires_at: z.string().nullable(),
  created_at: z.string().nullable(),
  /** The member who created it; null only when the row names no user. */
  created_by: z
    .object({
      id: z.string(),
      name: z.string().nullable(),
      email: z.string().nullable(),
    })
    .nullable(),
});

const isoOf = (value: unknown): string | null => {
  if (value instanceof Date) return value.toISOString();
  return typeof value === "string" ? value : null;
};

type ApiKeyRecord = NonNullable<
  Awaited<ReturnType<StudioContext["boundAuth"]["apiKey"]["get"]>>
>;

/** A key as a share key of this organization, or null when it isn't one. */
function asShareKey(key: ApiKeyRecord, orgId: string) {
  const metadata: Record<string, unknown> = key.metadata ?? {};
  const owner = z.object({ id: z.string() }).safeParse(metadata.organization);
  if (!owner.success || owner.data.id !== orgId) return null;
  if (metadata.channelsScope === undefined) return null;
  const scope = ChannelsScopeSchema.safeParse(metadata.channelsScope);
  return {
    id: key.id,
    name: key.name ?? "",
    // A malformed scope reads nothing, and is listed as reading nothing.
    label_value_ids: scope.success ? scope.data.labelValueIds : [],
    can_send: scope.success && scope.data.canSend === true,
    events: scope.success && scope.data.events === true,
    expires_at: isoOf(key.expiresAt),
    created_at: isoOf(key.createdAt),
  };
}

/**
 * The organization for a share key list or revoke. These read the key table
 * directly, so they refuse Studio JWTs here: those are minted for downstream
 * MCP servers, which must not read or revoke keys (the bound auth client
 * refuses them the same way).
 */
async function shareKeyAdmin(ctx: StudioContext) {
  const org = await channelsWrite(ctx);
  if (ctx.auth.method === "studioJwt") {
    throw new Error("Share keys can't be listed or revoked with a Studio JWT.");
  }
  return org;
}

/**
 * One page of this organization's share keys, whoever created them. Anyone
 * who may share manages every share key, so a member who left doesn't strand
 * the conversations their keys expose.
 */
async function orgShareKeys(
  ctx: StudioContext,
  orgId: string,
  page: { limit?: number; cursor?: string | null },
) {
  const { keys, nextCursor } = await listApiKeysForOrganization(
    ctx.authInstance,
    orgId,
    { match: (key) => asShareKey(key, orgId) !== null, ...page },
  );
  const creators = await apiKeyCreators(
    ctx.authInstance,
    keys.flatMap((key) => (key.referenceId ? [key.referenceId] : [])),
  );
  return {
    keys: keys.flatMap((key) => {
      const shareKey = asShareKey(key, orgId);
      if (!shareKey) return [];
      const created_by = key.referenceId
        ? (creators.get(key.referenceId) ?? {
            id: key.referenceId,
            name: null,
            email: null,
          })
        : null;
      return [{ ...shareKey, created_by }];
    }),
    next_cursor: nextCursor,
  };
}

export const CHANNELS_SHARE_KEY_LIST = defineTool({
  name: "CHANNELS_SHARE_KEY_LIST",
  description:
    "List every channel share key of this organization, one page at a time (limit: default 50, max 200): who created each, the label values it reads through, whether it also sends, and when it expires. When next_cursor is not null, call again with cursor set to it for the next page. Key values are never shown again.",
  annotations: {
    title: "List Channel Share Keys",
    readOnlyHint: true,
    destructiveHint: false,
    idempotentHint: true,
    openWorldHint: false,
  },
  inputSchema: ApiKeyListInputSchema,
  outputSchema: z.object({
    keys: z.array(ShareKeySchema),
    next_cursor: z
      .string()
      .nullable()
      .describe(
        "Pass as cursor to get the next page; null when this is the last page",
      ),
  }),
  handler: async (input, ctx) => {
    const org = await shareKeyAdmin(ctx);
    return orgShareKeys(ctx, org.id, input);
  },
});

export const CHANNELS_SHARE_KEY_REVOKE = defineTool({
  name: "CHANNELS_SHARE_KEY_REVOKE",
  description:
    "Revoke any channel share key of this organization, whoever created it. It stops reading and sending at once and cannot be restored.",
  annotations: {
    title: "Revoke Channel Share Key",
    readOnlyHint: false,
    destructiveHint: true,
    idempotentHint: true,
    openWorldHint: false,
  },
  inputSchema: z.object({ id: z.string().min(1).max(100) }),
  outputSchema: z.object({ revoked: z.boolean() }),
  handler: async (input, ctx) => {
    const org = await shareKeyAdmin(ctx);
    // Only a share key of this organization: other API keys stay with their
    // owner and have their own tool.
    const key = await getApiKeyForOrganization(
      ctx.authInstance,
      org.id,
      input.id,
    );
    if (!key || !asShareKey(key, org.id)) return { revoked: false };
    await deleteApiKeyForOrganization(ctx.authInstance, org.id, input.id);
    return { revoked: true };
  },
});
