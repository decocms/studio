import { createHash } from "node:crypto";
import { type Kysely, sql } from "kysely";
import { orgFlagEnabled } from "@decocms/shared/organization/schema";
import { getDecopilotId } from "@decocms/shared/sdk";
import { createAutomationsStorage } from "@/storage/automations";
import type { ChannelAccountRef } from "@/storage/channel-accounts";
import { ChannelsStorage } from "@/storage/channels";
import { OrganizationSettingsStorage } from "@/storage/organization-settings";
import type { Database } from "@/storage/types";
import {
  SHARE_KEY_FEED_TOOL,
  SHARE_KEY_SEND_TOOL,
  SHARE_KEY_TOOLS,
  shareKeyMetadata,
  virtualOriginExternalId,
} from "@/tools/channels/virtual";

/**
 * The Studio channel connection whose direct chats a provisioned account's
 * organization gets as a channel. Deployment configuration only: whoever
 * calls provision can't name a connection to share.
 */
export const DM_SOURCE_CONNECTION_ENV = "CHANNELS_PROVISION_DM_CONNECTION_ID";

/** The label key, in the source connection's organization, of these chats. */
const DM_LABEL_KEY = "channel-account";

/** Mints a share key server-side, as Better Auth's `createApiKey` does. */
export interface ShareKeyIssuer {
  createApiKey(input: {
    body: {
      name: string;
      userId: string;
      permissions: Record<string, string[]>;
      metadata: Record<string, unknown>;
    };
  }): Promise<{ id: string; key: string }>;
}

export interface DmChannelDeps {
  db: Kysely<Database>;
  vault: { encrypt(plain: string): Promise<string> };
  issuer: ShareKeyIssuer;
}

type DmChannelResult =
  | { status: "off" }
  | { status: "present"; connectionId?: string }
  | { status: "added"; connectionId: string }
  | { status: "skipped"; reason: string };

/**
 * The conversation id the source gives an account's direct chat with the
 * connection's number. Only WhatsApp: a phone's chat is `<digits>@s.whatsapp.net`.
 */
export function dmConversationId(account: ChannelAccountRef): string | null {
  if (account.channel !== "whatsapp") return null;
  return /^\d+$/.test(account.accountId)
    ? `${account.accountId}@s.whatsapp.net`
    : null;
}

/**
 * Gives an account's organization its direct chat with the deployment's
 * number as a channel, the way a group is shared with a customer's org: in
 * the organization that holds the number's connection
 * (`CHANNELS_PROVISION_DM_CONNECTION_ID`), the chat gets a label value of
 * its own and external visibility; a share key that reads and sends there,
 * and starts the org's `channel_message` automations on its messages, is
 * minted; and the account's org stores it as a virtual connection. The
 * chat is stored empty first when the source hasn't sent it yet, so the
 * channel works before the hub forwarder copies the first message.
 *
 * The key is issued by `issuerUserId` (Dex): a send through the channel goes
 * out as the number, recorded under that user's name.
 *
 * A virtual connection to the source already in the org means done: nothing
 * is labeled, minted or changed again, so a person's later choice (a key
 * revoked, the chat made internal) stands. The caller serializes calls for
 * one account. Unset, or a source that can't be shared (missing, another
 * channel, not linked, channels off there, the issuer not a member there),
 * skips with a reason instead of failing: the account still gets its org.
 */
export async function shareDmChannel(
  deps: DmChannelDeps,
  input: {
    account: ChannelAccountRef;
    organizationId: string;
    issuerUserId: string;
  },
): Promise<DmChannelResult> {
  const sourceId = process.env[DM_SOURCE_CONNECTION_ENV]?.trim();
  if (!sourceId) return { status: "off" };
  const { db } = deps;
  const channels = new ChannelsStorage(db);
  const settings = new OrganizationSettingsStorage(db);

  const conversationId = dmConversationId(input.account);
  if (!conversationId) {
    return { status: "skipped", reason: "no_direct_chat_id" };
  }
  const source = await channels.connectionById(sourceId);
  if (!source) return { status: "skipped", reason: "source_missing" };
  if (source.virtual || !source.linked) {
    return { status: "skipped", reason: "source_not_linked" };
  }
  if (source.source !== input.account.channel) {
    return { status: "skipped", reason: "source_other_channel" };
  }
  if (source.organizationId === input.organizationId) {
    return { status: "skipped", reason: "source_same_org" };
  }

  const present = (
    await channels.listVirtualConnections(input.organizationId)
  ).find((c) => c.originId === source.id);
  if (present) return { status: "present", connectionId: present.id };

  const sourceOrg = await db
    .selectFrom("organization")
    .select(["id", "slug", "name"])
    .where("id", "=", source.organizationId)
    .executeTakeFirst();
  if (!sourceOrg) return { status: "skipped", reason: "source_missing" };
  if (
    !orgFlagEnabled(
      (await settings.get(source.organizationId))?.flags,
      "channels_enabled",
    )
  ) {
    return { status: "skipped", reason: "source_channels_off" };
  }
  const issuerIsMember = await db
    .selectFrom("member")
    .select("id")
    .where("organizationId", "=", source.organizationId)
    .where("userId", "=", input.issuerUserId)
    .executeTakeFirst();
  if (!issuerIsMember) {
    return { status: "skipped", reason: "issuer_not_member" };
  }

  const account = `${input.account.channel}:${input.account.accountId}`;
  const label = await channels.createLabel(source.organizationId, {
    key: DM_LABEL_KEY,
    value: account,
  });
  if (!label.value) throw new Error("The label value was not created.");
  const labelValueId = label.value.id;
  await channels.ensureConversation(source.organizationId, source.id, {
    id: conversationId,
    kind: "direct",
  });
  const labeled = await channels.labelConversation(source.organizationId, {
    connectionId: source.id,
    conversationId,
    add: [labelValueId],
    remove: [],
    visibility: "external",
  });
  // Moved to another connection of that org between the two calls.
  if (!labeled) return { status: "skipped", reason: "conversation_moved" };

  const key = await deps.issuer.createApiKey({
    body: {
      name: `DM ${account}`.slice(0, 64),
      userId: input.issuerUserId,
      permissions: {
        self: [...SHARE_KEY_TOOLS, SHARE_KEY_SEND_TOOL, SHARE_KEY_FEED_TOOL],
      },
      metadata: shareKeyMetadata(sourceOrg, [labelValueId], {
        canSend: true,
        events: true,
      }),
    },
  });
  const revoke = () => sql`DELETE FROM apikey WHERE id = ${key.id}`.execute(db);
  try {
    const created = await channels.createVirtualConnection({
      organizationId: input.organizationId,
      source: source.source,
      // One per origin, whatever key it holds: a second can't be stored.
      externalId: virtualOriginExternalId(source.id),
      createdBy: input.issuerUserId,
      encryptedKey: await deps.vault.encrypt(key.key),
      originId: source.id,
    });
    if (!created) {
      await revoke();
      return { status: "present" };
    }
    // Channels are off by default; one turned off on purpose stays off.
    const flags = (await settings.get(input.organizationId))?.flags;
    if (flags?.channels_enabled === undefined) {
      await settings.upsert(input.organizationId, {
        flags: { channels_enabled: true },
      });
    }
    return { status: "added", connectionId: created.id };
  } catch (err) {
    // Nothing holds the key: it must not stay valid.
    await revoke();
    throw err;
  }
}

/**
 * The Studio thread the channels worker opens for an account's direct chat
 * with the number, in the account's org: its `messageUuid` of
 * `<number's account>/<phone>|<chat>/<org>/wa:<phone>` (apps/whatsapp ask.ts
 * in the channels repo), a UUID cut from the seed's SHA-256. The number's
 * account is the source connection's external id.
 */
export function dmThreadId(input: {
  bot: string;
  phone: string;
  chat: string;
  organizationId: string;
}): string {
  const { bot, phone, chat, organizationId } = input;
  const h = createHash("sha256")
    .update(`${bot}/${phone}|${chat}/${organizationId}/wa:${phone}`)
    .digest();
  h[6] = ((h[6] ?? 0) & 0x0f) | 0x50;
  h[8] = ((h[8] ?? 0) & 0x3f) | 0x80;
  const x = h.subarray(0, 16).toString("hex");
  return `${x.slice(0, 8)}-${x.slice(8, 12)}-${x.slice(12, 16)}-${x.slice(16, 20)}-${x.slice(20)}`;
}

/**
 * The automation that answers the direct chat in the account's org: the
 * org's Decopilot on the `channel_message` trigger of the chat's virtual
 * connection, acting as the account's user, whose turns continue the thread
 * the worker already keeps for the chat (`thread_id`, `dmThreadId`) and
 * never split it (`idle_gap_s: null`).
 *
 * Created inactive: while the worker still posts the chat to that thread
 * itself, an active one would answer every message a second time.
 *
 * Done when any `channel_message` trigger of the org already names the
 * connection, so a repeat call adds nothing.
 */
export async function ensureDmAutomation(
  db: Kysely<Database>,
  input: {
    organizationId: string;
    userId: string;
    connectionId: string;
    account: ChannelAccountRef;
  },
): Promise<"added" | "present" | "skipped"> {
  const chat = dmConversationId(input.account);
  if (!chat) return "skipped";
  const origin = await db
    .selectFrom("channels.connections as v")
    .innerJoin("channels.connections as o", "o.id", "v.virtual_origin_id")
    .select("o.external_id")
    .where("v.id", "=", input.connectionId)
    .where("v.organization_id", "=", input.organizationId)
    .executeTakeFirst();
  if (!origin) return "skipped";
  const present = await db
    .selectFrom("automation_triggers as t")
    .innerJoin("automations as a", "a.id", "t.automation_id")
    .select("t.id")
    .where("a.organization_id", "=", input.organizationId)
    .where("t.type", "=", "channel_message")
    .where(
      sql<boolean>`t.params::jsonb @> ${JSON.stringify({ connection_ids: [input.connectionId] })}::jsonb`,
    )
    .executeTakeFirst();
  if (present) return "present";

  await db.transaction().execute(async (trx) => {
    const automations = createAutomationsStorage(trx);
    const automation = await automations.create({
      organization_id: input.organizationId,
      name: "Dex on WhatsApp",
      active: false,
      created_by: input.userId,
      messages: "[]",
      models: JSON.stringify({ tier: "smart" }),
      virtual_mcp_id: getDecopilotId(input.organizationId),
    });
    await automations.addTrigger({
      automation_id: automation.id,
      type: "channel_message",
      params: JSON.stringify({
        connection_ids: [input.connectionId],
        thread_id: dmThreadId({
          bot: origin.external_id,
          phone: input.account.accountId,
          chat,
          organizationId: input.organizationId,
        }),
        segmentation: { idle_gap_s: null },
      }),
    });
  });
  return "added";
}
