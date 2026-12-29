/**
 * What a channel account hears once the org Studio made for it is a
 * person's: a message in its direct chat with the deployment's number
 * (`CHANNELS_PROVISION_DM_CONNECTION_ID`), naming that person's email. The
 * link is the only proof the handover asks for, so whoever holds the account
 * learns who has it now, also when the link was forwarded.
 */
import type { Kysely } from "kysely";
import { DEX_EMAIL } from "@decocms/shared/auth/bot-account";
import type { ChannelAccountRef } from "@/storage/channel-accounts";
import { ChannelsStorage } from "@/storage/channels";
import type { Database } from "@/storage/types";
import { bindAction } from "@/tools/channels/action-binding";
import { callWorkerTool } from "@/tools/channels/worker";
import { dmConversationId, dmSourceConnectionId } from "./dm-channel";

/**
 * Tells the account, as the number, recorded as Dex's. Says nothing where
 * Studio can't write to it (no number configured, or an account with no
 * direct chat there). Never throws: the org is handed over already.
 */
export async function tellTakenOver(
  db: Kysely<Database>,
  account: ChannelAccountRef,
  owner: { email: string; organizationId: string; organizationName: string },
): Promise<void> {
  try {
    const sourceId = dmSourceConnectionId();
    const chat = dmConversationId(account);
    if (!sourceId || !chat) return;
    const channels = new ChannelsStorage(db);
    const source = await channels.connectionById(sourceId);
    const number =
      source && (await channels.actionTarget(source.organizationId, source.id));
    if (!number?.linked || number.source !== account.channel) return;
    const { arguments: args } = bindAction(
      number.source,
      "send_message",
      { group_jid: chat, text: takenOverMessage(owner) },
      number.externalId,
      { kind: number.kind },
    );
    await callWorkerTool(number.source, "send_message", args, {
      viewer: DEX_EMAIL,
    });
  } catch (error) {
    console.warn(
      JSON.stringify({
        event: "channel_takeover_notice_failed",
        channel: account.channel,
        organizationId: owner.organizationId,
        error: (error instanceof Error ? error.message : String(error)).slice(
          0,
          300,
        ),
      }),
    );
  }
}

/** The direct message, in Portuguese and English. */
function takenOverMessage(owner: {
  email: string;
  organizationName: string;
}): string {
  const { email, organizationName: org } = owner;
  return [
    `Este número agora está vinculado a ${email} no deco Studio, e a organização "${org}" passou para essa conta. Se não foi você, avise aqui.`,
    "",
    `This number is now linked to ${email} in deco Studio, and the organization "${org}" now belongs to that account. If this wasn't you, say so here.`,
  ].join("\n");
}
