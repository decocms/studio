/**
 * A virtual connection: a channel an organization added with a share key
 * another organization issued (`CHANNELS_SHARE_KEY_CREATE`). It holds no
 * conversations of its own. Every read opens the stored key again and runs,
 * in this process, the same narrowed queries a request made with the key
 * would, against the issuing organization's rows. A key that stopped being
 * valid opens nothing, so the channel reads empty.
 *
 * Nothing here may reach a tool's output except through the functions that
 * present rows under the virtual connection's own id: the issuing
 * organization, its connection and the key stay inside this module's types.
 */
import { createHash } from "node:crypto";
import { orgFlagEnabled } from "@decocms/shared/organization/schema";
import { defaultKeyHasher } from "@better-auth/api-key";
import { z } from "zod";
import { checkApiKeyPermission } from "@/auth/api-key-permissions";
import type { StudioContext } from "@/core/studio-context";
import type {
  ChannelConversation,
  ChannelShareReadScope,
  ChannelsStorage,
  ChannelVirtualConnection,
} from "@/storage/channels";
import { channelOrgFs } from "./channel-org-fs";
import { MEDIA_VOLUME } from "./hub-media";

/** What `CHANNELS_SHARE_KEY_CREATE` writes in a key's metadata. */
export const ChannelsScopeSchema = z.object({
  labelValueIds: z.array(z.string().min(1).max(100)).max(50),
  visibility: z.literal("external"),
  /** Also post to the conversations it reads; keys without it only read. */
  canSend: z.boolean().optional(),
  /**
   * Also start the `channel_message` automations of the organization that
   * added it, on new messages of the conversations it reads.
   */
  events: z.boolean().optional(),
});

/** The read-only tools every share key gets. */
export const SHARE_KEY_TOOLS = [
  "CHANNELS_CONNECTION_LIST",
  "CHANNELS_CONNECTION_GET",
  "CHANNELS_CONVERSATION_LIST",
  "CHANNELS_MESSAGE_LIST",
  "CHANNELS_MESSAGE_SEARCH",
  "CHANNELS_LABEL_LIST",
];

/**
 * Also given to a share key when its creator may grant it. A creator whose
 * own allowlist predates the feed still creates a key, without it.
 */
export const SHARE_KEY_FEED_TOOL = "CHANNELS_MESSAGE_FEED";

/** The one tool a share key created with `can_send` gets besides those. */
export const SHARE_KEY_SEND_TOOL = "CHANNELS_ACTION_SEND";

/** A share key's metadata: the issuing organization and its narrowing. */
export function shareKeyMetadata(
  organization: unknown,
  labelValueIds: string[],
  { canSend, events }: { canSend: boolean; events: boolean },
) {
  const channelsScope: z.infer<typeof ChannelsScopeSchema> = {
    labelValueIds,
    visibility: "external",
    ...(canSend ? { canSend: true } : {}),
    ...(events ? { events: true } : {}),
  };
  return { channelsScope, organization };
}

/** A share key's narrowing: what it reads and whether it may post there. */
export type ShareScope = ChannelShareReadScope & {
  kind: "share";
  canSend: boolean;
};

/** A share key that verified just now, and the organization that issued it. */
export interface OpenedShareKey {
  organizationId: string;
  scope: ShareScope;
  keyId: string;
  /** Who created the key: a send goes out under their name. */
  keyUserId: string;
  /** New messages it reads start the holder's `channel_message` triggers. */
  events: boolean;
  /** Whether the key's own permission list lets it run this tool. */
  permits(tool: string): boolean;
}

/** Where a virtual connection reads right now. */
export interface VirtualOrigin extends OpenedShareKey {
  connectionId: string;
}

/**
 * The share key behind `key`, or null: not a valid key, not a share key (a
 * key without a well-formed narrowing would read a whole organization), or
 * one whose organization has channels turned off, as its own requests would
 * be refused.
 */
export async function openShareKey(
  ctx: StudioContext,
  key: string,
): Promise<OpenedShareKey | null> {
  const verified = await ctx.boundAuth.apiKey.verify(key);
  if (!verified) return null;
  const scope = ChannelsScopeSchema.safeParse(verified.metadata.channelsScope);
  if (!scope.success) return null;
  const organization = z
    .object({ id: z.string().min(1) })
    .safeParse(verified.metadata.organization);
  if (!organization.success) return null;
  const settings = await ctx.storage.organizationSettings.get(
    organization.data.id,
  );
  if (!orgFlagEnabled(settings?.flags, "channels_enabled")) return null;
  return {
    organizationId: organization.data.id,
    scope: {
      kind: "share",
      labelValueIds: scope.data.labelValueIds,
      canSend: scope.data.canSend === true,
    },
    keyId: verified.id,
    keyUserId: verified.userId,
    events: scope.data.events === true,
    permits: (tool) =>
      checkApiKeyPermission(verified.permissions, { self: [tool] }),
  };
}

/**
 * How long a stored key that was just opened is taken as still opening the
 * same way. A page of a conversation asks for its messages and then for each
 * of their files, and every one would otherwise verify the key again (a
 * write to the key's usage row each time). A revoked or narrowed key keeps
 * opening for at most this long, on the pods that opened it just before.
 */
const OPENED_TTL_MS = 5_000;
const OPENED_MAX = 1_000;

/**
 * Keyed by the stored ciphertext, which is unique to the organization that
 * stored it. Oldest first, so the size cap drops the stalest.
 */
const recentlyOpened = new Map<
  string,
  { key: Promise<OpenedShareKey | null>; until: number }
>();

/** Open every stored key anew on its next use. */
export function forgetOpenedShareKeys(): void {
  recentlyOpened.clear();
}

/**
 * How many virtual connections one unfiltered list or search reads besides
 * the organization's own; past it, the rest are read by naming them.
 */
export const VIRTUAL_FAN_OUT = 20;

/**
 * Where each of an organization's virtual connections reads, for a caller
 * running `tool`. One left out reads empty: its key no longer opens, no
 * longer permits that tool, or was issued by this same organization.
 */
export async function resolveVirtual(
  ctx: StudioContext,
  organizationId: string,
  connections: ChannelVirtualConnection[],
  tool: string,
): Promise<Map<string, VirtualOrigin>> {
  const now = Date.now();
  const open = (encryptedKey: string) => {
    const known = recentlyOpened.get(encryptedKey);
    if (known && known.until > now) return known.key;
    const key = ctx.vault
      .decrypt(encryptedKey)
      .then((plain) => openShareKey(ctx, plain))
      // A key that can't be decrypted or checked opens nothing.
      .catch(() => null);
    recentlyOpened.delete(encryptedKey);
    recentlyOpened.set(encryptedKey, { key, until: now + OPENED_TTL_MS });
    for (const [stale, entry] of recentlyOpened) {
      if (entry.until > now && recentlyOpened.size <= OPENED_MAX) break;
      recentlyOpened.delete(stale);
    }
    return key;
  };
  const origins = new Map<string, VirtualOrigin>();
  for (const connection of connections) {
    const key = await open(connection.encryptedKey);
    if (!key || key.organizationId === organizationId || !key.permits(tool)) {
      continue;
    }
    origins.set(connection.id, { ...key, connectionId: connection.originId });
  }
  return origins;
}

/** A virtual connection whose key grants `events`, and the batch's
 *  conversations it reads now. */
export interface EventShare {
  /** The organization that added it. */
  organizationId: string;
  connectionId: string;
  originId: string;
  /** The account the origin connection ingests as: its own messages are
   *  not offered, so a reply sent through the share never comes back. */
  originAccountId: string | null;
  conversationIds: Set<string>;
  /** Of those, the accounts' direct chats with the number, each with
   *  whether the account is mapped to this organization now: from the
   *  cutover, only those are offered, and only a message handed over
   *  (`handed_over`, `dispatchChannelMessages`). Null when that couldn't
   *  be read. */
  dmChats: Map<string, boolean> | null;
}

/** Key metadata as Better Auth stores it: JSON text, at times twice over. */
function keyScope(raw: unknown): { labelValueIds: string[] } | null {
  let value = raw;
  for (let i = 0; i < 2 && typeof value === "string"; i++) {
    try {
      value = JSON.parse(value);
    } catch {
      return null;
    }
  }
  const parsed = z
    .object({ channelsScope: ChannelsScopeSchema })
    .safeParse(value);
  return parsed.success ? parsed.data.channelsScope : null;
}

/**
 * Where messages `organizationId` just stored are also offered: virtual
 * connections in other organizations over the connections holding them,
 * whose key `organizationId` issued, still opens, reads messages and grants
 * `events`, with only the conversations that key reads now.
 *
 * Every provisioned account's direct chat shares one source, so a key is
 * opened (decrypted, verified, which Better Auth records as a use) only
 * after two cheap checks pass: its organization has a `channel_message`
 * trigger that may take the virtual connection (`listening`), and one of
 * the key's labels is on one of the batch's external conversations, read
 * from the stored key row by its hash. The checks that decide stay on the
 * opened key. An account's direct chat with the number says whether the
 * account is mapped to the share's org now (`channelAccountChats`).
 */
export async function eventShares(
  deps: {
    channels: Pick<
      ChannelsStorage,
      | "virtualConnectionsOver"
      | "externalConversationLabels"
      | "apiKeyMetadataByHash"
      | "connectionAccounts"
      | "channelAccountChats"
    >;
    /** Of these virtual connections, the ids a `channel_message` trigger of
     *  their organization may take messages from. */
    listening: (
      virtuals: { organizationId: string; id: string }[],
    ) => Promise<Set<string>>;
    context: () => Promise<StudioContext | null>;
  },
  organizationId: string,
  conversations: { connectionId: string; conversationId: string }[],
): Promise<EventShare[]> {
  const all = await deps.channels.virtualConnectionsOver([
    ...new Set(conversations.map((c) => c.connectionId)),
  ]);
  if (all.length === 0) return [];
  const heard = await deps.listening(all);
  const virtuals = all.filter((v) => heard.has(v.id));
  if (virtuals.length === 0) return [];
  const origins = new Set(virtuals.map((v) => v.originId));
  const labels = await deps.channels.externalConversationLabels(
    organizationId,
    conversations.filter((c) => origins.has(c.connectionId)),
  );
  if (labels.size === 0) return [];

  const ctx = await deps.context();
  if (!ctx) return [];
  const hashOf = new Map<string, string>();
  for (const virtual of virtuals) {
    const plain = await ctx.vault
      .decrypt(virtual.encryptedKey)
      .catch(() => null);
    if (plain) hashOf.set(virtual.id, await defaultKeyHasher(plain));
  }
  const stored = await deps.channels.apiKeyMetadataByHash([
    ...new Set(hashOf.values()),
  ]);
  const accounts = await deps.channels.connectionAccounts(organizationId, [
    ...origins,
  ]);
  // An account's direct chat is answered only in the org it is mapped to
  // now: one it left (a claim elsewhere, a disconnect) keeps its channel.
  // Not read, the shares still stand (`dmChats` null).
  const mappedTo = await deps.channels
    .channelAccountChats(
      organizationId,
      conversations.filter((c) => origins.has(c.connectionId)),
    )
    .catch((err) => {
      console.error("[channels] direct chats' accounts not read", err);
      return null;
    });

  const shares: EventShare[] = [];
  for (const virtual of virtuals) {
    const hash = hashOf.get(virtual.id);
    const keyLabels = new Set(
      keyScope(hash ? stored.get(hash) : null)?.labelValueIds ?? [],
    );
    const candidates = conversations.filter(
      (c) =>
        c.connectionId === virtual.originId &&
        [...(labels.get(conversationKey(c)) ?? [])].some((l) =>
          keyLabels.has(l),
        ),
    );
    if (candidates.length === 0) continue;
    const origin = (
      await resolveVirtual(
        ctx,
        virtual.organizationId,
        [virtual],
        "CHANNELS_MESSAGE_LIST",
      )
    ).get(virtual.id);
    if (!origin?.events || origin.organizationId !== organizationId) continue;
    const conversationIds = new Set<string>();
    const dmChats = mappedTo && new Map<string, boolean>();
    for (const c of candidates) {
      if (
        await ctx.storage.channels.holdsConversation(
          organizationId,
          { connectionId: virtual.originId, conversationId: c.conversationId },
          origin.scope,
        )
      ) {
        conversationIds.add(c.conversationId);
        if (dmChats && mappedTo?.has(conversationKey(c))) {
          dmChats.set(
            c.conversationId,
            mappedTo?.get(conversationKey(c)) === virtual.organizationId,
          );
        }
      }
    }
    if (conversationIds.size > 0) {
      shares.push({
        organizationId: virtual.organizationId,
        connectionId: virtual.id,
        originId: virtual.originId,
        originAccountId: accounts.get(virtual.originId)?.externalId ?? null,
        conversationIds,
        dmChats,
      });
    }
  }
  return shares;
}

const conversationKey = (c: { connectionId: string; conversationId: string }) =>
  `${c.connectionId}\u0000${c.conversationId}`;

/** A WhatsApp phone number, from an account id (`+5511…`) or a phone JID
 *  (`5511…@s.whatsapp.net`, with or without a device: `5511…:12@…`). */
function whatsappPhone(id: string): string | null {
  const match = /^\+?(\d{8,15})(?::\d+)?(?:@s\.whatsapp\.net)?$/.exec(
    id.trim(),
  );
  return match?.[1] ?? null;
}

/**
 * Whether a message was written by the connection's own account: its id is
 * the account's (or ends with it), or, on WhatsApp, both are the same phone
 * number. A WhatsApp `@lid` id names no phone and can't be mapped to the
 * account here, so the account's messages under one are not recognized.
 */
export function isOwnAuthor(
  source: string,
  accountId: string | null,
  authorId: string | null,
): boolean {
  const account = accountId?.trim();
  if (!account || !authorId) return false;
  if (
    authorId === account ||
    authorId.endsWith(`/${account}`) ||
    authorId.endsWith(`:${account}`)
  ) {
    return true;
  }
  if (source !== "whatsapp") return false;
  const own = whatsappPhone(account);
  return own !== null && own === whatsappPhone(authorId);
}

/**
 * Where `organizationId` reads a conversation's messages for its
 * `channel_message` triggers: its own connection's rows, or, for a virtual
 * connection, the issuing organization's, while the key still opens, grants
 * `events` and reads that conversation. Null when it reads nothing there.
 */
export async function eventReadSource(
  ctx: StudioContext,
  organizationId: string,
  target: { connectionId: string; conversationId: string },
): Promise<{ organizationId: string; connectionId: string } | null> {
  const [virtual] = await ctx.storage.channels.listVirtualConnections(
    organizationId,
    target.connectionId,
  );
  if (!virtual) {
    return (await ctx.storage.channels.holdsConversation(
      organizationId,
      target,
      null,
    ))
      ? { organizationId, connectionId: target.connectionId }
      : null;
  }
  const origin = (
    await resolveVirtual(
      ctx,
      organizationId,
      [virtual],
      "CHANNELS_MESSAGE_LIST",
    )
  ).get(virtual.id);
  if (!origin?.events) return null;
  return (await ctx.storage.channels.holdsConversation(
    origin.organizationId,
    {
      connectionId: origin.connectionId,
      conversationId: target.conversationId,
    },
    origin.scope,
  ))
    ? {
        organizationId: origin.organizationId,
        connectionId: origin.connectionId,
      }
    : null;
}

/**
 * The account id a virtual connection is stored under: the same key added
 * again for the same origin collides with it, and it names neither.
 */
export const virtualExternalId = (keyId: string, originId: string) =>
  `key_${createHash("sha256").update(`${keyId}\u0000${originId}`).digest("hex").slice(0, 24)}`;

/**
 * The account id of a virtual connection Studio adds on its own (a
 * provisioned account's direct chat): one per origin in an organization,
 * whichever key it holds, and it names neither.
 */
export const virtualOriginExternalId = (originId: string) =>
  `origin_${createHash("sha256").update(originId).digest("hex").slice(0, 24)}`;

/**
 * A conversation of a virtual connection as its organization sees it. Labels
 * and visibility are the issuing organization's own sharing rules, so none
 * are shown: here it is a conversation nobody else reads. Nor is its
 * dispatcher, which is the issuing organization's too.
 */
export const virtualConversation = (
  conversation: ChannelConversation,
): ChannelConversation => ({
  ...conversation,
  visibility: "internal",
  labels: [],
  dispatcher_enabled: false,
});

/**
 * An attachment whose `path` is a stored file, apart from the rest of it; a
 * `path` from elsewhere is not one.
 */
export function fileOf(
  attachment: unknown,
): { path: string; rest: Record<string, unknown> } | null {
  if (typeof attachment !== "object" || attachment === null) return null;
  const { path, ...rest }: Record<string, unknown> = { ...attachment };
  return typeof path === "string" && path.startsWith("channels/media/")
    ? { path, rest }
    : null;
}

/**
 * An attachment without the address its source gave it. That address belongs
 * to the organization that issued the key (its files, or a third party's
 * signed link): this organization's browsers and agents are not sent there.
 */
function withoutUrl(attachment: unknown): unknown {
  if (
    typeof attachment !== "object" ||
    attachment === null ||
    Array.isArray(attachment)
  ) {
    return attachment;
  }
  const { url: _url, ...rest }: Record<string, unknown> = { ...attachment };
  return rest;
}

/** Where a file of a virtual connection's message is read from. */
export const virtualFileUrl = (
  organizationSlug: string,
  connectionId: string,
  file: { conversationId: string; messageId: string; path: string },
) =>
  `/api/${encodeURIComponent(organizationSlug)}/channels/connections/${encodeURIComponent(connectionId)}/files?${new URLSearchParams(
    {
      conversation: file.conversationId,
      message: file.messageId,
      path: file.path,
    },
  )}`;

/** The issuing organization's files, read only after a scope check. */
export const originFiles = (ctx: StudioContext, origin: VirtualOrigin) =>
  channelOrgFs(ctx.db, origin.organizationId);

/**
 * Messages read through a virtual connection, as its organization sees them:
 * under the connection's own id, and with each stored file as an address of
 * this organization's (`virtualFileUrl`) instead of a path, since the file
 * isn't in its `home` volume. That address is the only one an attachment
 * keeps (`withoutUrl`). A file that isn't there now gets no address,
 * and neither does any when the organization has no slug to address it by.
 */
export async function virtualMessages<
  T extends {
    connection_id: string;
    conversation_id: string;
    id: string;
    author_avatar_path: string | null;
    attachments: unknown;
  },
>(
  ctx: StudioContext,
  organizationSlug: string | undefined,
  connectionId: string,
  origin: VirtualOrigin,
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
    paths.length > 0 && organizationSlug
      ? await originFiles(ctx, origin).filesExist(MEDIA_VOLUME, paths)
      : new Set<string>();
  return messages.map((m) => {
    const urlOf = (path: string) =>
      virtualFileUrl(organizationSlug ?? "", connectionId, {
        conversationId: m.conversation_id,
        messageId: m.id,
        path,
      });
    return {
      ...m,
      connection_id: connectionId,
      author_avatar_path: null,
      author_avatar_url:
        m.author_avatar_path && live.has(m.author_avatar_path)
          ? urlOf(m.author_avatar_path)
          : null,
      attachments: Array.isArray(m.attachments)
        ? attachmentsOf(m).map((a) => {
            const file = fileOf(a);
            if (!file) return withoutUrl(a);
            const there = live.has(file.path);
            const { url: _url, ...rest } = file.rest;
            const { media } = rest;
            return {
              ...rest,
              ...(there ? { url: urlOf(file.path) } : {}),
              ...(typeof media === "object" && media !== null
                ? { media: { ...media, status: there ? "copied" : "pending" } }
                : {}),
            };
          })
        : m.attachments,
    };
  });
}

/**
 * Lists that are each already in order, as one list in that order, cut at
 * `limit`. A tie between two lists keeps the earlier list first.
 */
function mergeOrdered<T>(
  lists: T[][],
  limit: number,
  before: (a: T, b: T) => boolean,
): T[] {
  const at = lists.map(() => 0);
  const merged: T[] = [];
  while (merged.length < limit) {
    let pick = -1;
    for (let i = 0; i < lists.length; i++) {
      const head = lists[i]?.[at[i] ?? 0];
      if (head === undefined) continue;
      const best = pick === -1 ? undefined : lists[pick]?.[at[pick] ?? 0];
      if (best === undefined || before(head, best)) pick = i;
    }
    const next = pick === -1 ? undefined : lists[pick]?.[at[pick] ?? 0];
    if (next === undefined) break;
    merged.push(next);
    at[pick] = (at[pick] ?? 0) + 1;
  }
  return merged;
}

/**
 * Pages of conversations (the organization's own, then one per virtual
 * connection), newest activity first as `listConversations` orders them:
 * never-active ones last, and the connection id deciding a tie.
 */
export function mergeConversations<
  T extends { connection_id: string; last_message_at: string | null },
>(pages: T[][], limit: number): T[] {
  return mergeOrdered(pages, limit, (a, b) => {
    if (a.last_message_at !== b.last_message_at) {
      if (a.last_message_at === null) return false;
      if (b.last_message_at === null) return true;
      return a.last_message_at > b.last_message_at;
    }
    return a.connection_id > b.connection_id;
  });
}

/** Search results from several places, newest first. */
export function mergeMessages<T extends { ts: string }>(
  lists: T[][],
  limit: number,
): T[] {
  return mergeOrdered(lists, limit, (a, b) => a.ts > b.ts);
}
