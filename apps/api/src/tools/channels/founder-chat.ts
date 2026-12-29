/**
 * A founder's own chat: the direct chat of someone who wrote to the
 * deployment's WhatsApp number, whose organization Studio keeps
 * (`channel_accounts`, made by `channel-accounts/provision.ts`).
 */

import type { StudioContext } from "@/core/studio-context";
import { dmSourceConnectionId } from "@/tools/channel-accounts/dm-channel";
import { whatsappPhone } from "./whatsapp-phone";

/** A conversation as the connection that holds it names it. */
export interface ConversationRef {
  connectionId: string;
  conversationId: string;
}

/** The phone of whom a direct chat with the deployment's number is with.
 *  Null for a group and for any other number's chat. */
export const founderChatPhone = (to: ConversationRef): string | null =>
  to.connectionId === dmSourceConnectionId()
    ? whatsappPhone(to.conversationId)
    : null;

/**
 * The id of the organization of `ctx`, about to act in a conversation, when
 * that is its own founder's chat. The worker's tools for a founder (the
 * morning message, a preview link, an invite) work in one organization, and
 * the worker can't tell which: Studio makes it and keeps it. Never throws:
 * without it the worker goes by what it has.
 */
export async function founderOrgOf(
  ctx: StudioContext,
  to: ConversationRef,
): Promise<string | undefined> {
  const org = ctx.organization;
  const accountId = founderChatPhone(to);
  if (!org || !accountId) return undefined;
  try {
    const account = await ctx.storage.channelAccounts.get({
      channel: "whatsapp",
      accountId,
    });
    return account?.organizationId === org.id ? org.id : undefined;
  } catch (err) {
    console.error(
      `[channels] the worker isn't told that organization ${org.id} is its founder's`,
      err instanceof Error ? err.message : String(err),
    );
    return undefined;
  }
}
