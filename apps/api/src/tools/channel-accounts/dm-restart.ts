/**
 * Starts a simulated founder's conversation with Dex over, so a test meets
 * Dex as a new founder does. Studio's own action on the number's connection
 * (`restart_chat` in `worker-actions.ts`, with CHANNELS_ACTION_CALL), for
 * whoever manages that connection.
 *
 * Two things keep it away from people: the phone is one nobody can have
 * (`SIMULATED_CHAT`), and its organization is still the one Studio made for
 * it, which nobody took over.
 */
import { conversationTriggerConfig } from "@decocms/shared/automations/channel-trigger";
import { HOME_MOUNT_PATH } from "@decocms/shared/organization/home-mount";
import type { Kysely } from "kysely";
import { dexUserId } from "@/auth/bot-role";
import { OrgFsNotFoundError } from "@/file-storage/org-fs";
import { notifyOrgFsChangeFromServer } from "@/file-storage/org-fs-notify";
import { agentSandboxEnabled } from "@/settings";
import { createAutomationsStorage } from "@/storage/automations";
import { ChannelSegmentsStorage } from "@/storage/channel-segments";
import { SqlThreadStorage } from "@/storage/threads";
import type { Database } from "@/storage/types";
import { channelOrgFs } from "@/tools/channels/channel-org-fs";
import type { ProviderCall } from "@/tools/channels/provider";
import { CONVERSATIONAL_EVENT_TYPES } from "@/tools/channels/trigger-events";
import { SIMULATED_CHAT } from "@/tools/channels/whatsapp-phone";
import type { WorkerTool } from "@/tools/channels/worker";
import { isDexDmTrigger } from "./dm-channel";

/** What Dex notes about a founder's company, as its instructions name it. */
const NOTES = "dex/ficha.md";

export const RESTART_CHAT: WorkerTool = {
  name: "restart_chat",
  description:
    "Start a simulated founder's conversation with Dex over, to test Dex as a new founder meets it: their next message opens a new chat, and Dex's notes about them move from dex/ficha.md to the file in `notes` (null: there were none). The old chat stays. Only the chat of a simulated phone, 5500 and 8 or 9 digits. Refused while Dex is still working in the old chat: try again when it ends.",
  inputSchema: {
    type: "object",
    properties: {
      chat: {
        type: "string",
        description: "The founder's chat, `<digits>@s.whatsapp.net`.",
      },
    },
    required: ["chat"],
  },
};

export async function restartChat({
  ctx: { db, storage },
  target,
  args,
  signal,
}: ProviderCall): Promise<{ notes: string | null }> {
  const chat = String(args.chat);
  const phone = SIMULATED_CHAT.exec(chat)?.[1];
  const account = phone
    ? await storage.channelAccounts.get({
        channel: "whatsapp",
        accountId: phone,
      })
    : null;
  if (!account || !(await storage.channelAccounts.provisionalHolder(account))) {
    throw new Error(
      "Only a simulated founder's conversation starts over, while its organization is still the one Studio made for the phone.",
    );
  }
  const { organizationId } = account;

  const channel = (
    await storage.channels.listVirtualConnections(organizationId)
  ).find((c) => c.originId === target.connectionId);
  const dexId = await dexUserId(db);
  const trigger = (
    await storage.automations.findActiveChannelTriggers(
      organizationId,
      CONVERSATIONAL_EVENT_TYPES,
    )
  ).find((t) => {
    const config = conversationTriggerConfig(t, CONVERSATIONAL_EVENT_TYPES);
    return (
      t.connection_id === channel?.id &&
      isDexDmTrigger(t.automation.created_by, config, dexId) &&
      config?.conversation_ids?.[0] === chat
    );
  });
  if (!channel || !trigger) {
    throw new Error("Dex doesn't answer that conversation in Studio.");
  }

  return await db.transaction().execute(async (trx) => {
    const automations = createAutomationsStorage(trx);
    const at = new Date().toISOString();
    // The new chat is made now: opened by the next message, it would be the
    // one the trigger names (`thread_id`) again.
    const threadId = await automations.createAutomationRunThread(
      trigger.automation,
      trigger.id,
      agentSandboxEnabled() ? "claude-code" : "decopilot",
      {
        channelOrigin: { connection: channel.id, conversation: chat },
        title: `${trigger.automation.name}: restarted ${at}`,
      },
    );
    await automations.markRunCompleted(threadId);
    const left = await new ChannelSegmentsStorage(trx).restart({
      organizationId,
      automationId: trigger.automation.id,
      triggerId: trigger.id,
      connectionId: channel.id,
      conversationId: chat,
      threadId,
    });
    // A run still going there would answer, and write its notes, after this.
    const threads = new SqlThreadStorage(trx);
    for (const id of left) {
      if (await threads.hasActiveRun(id, organizationId)) {
        throw new Error(
          "Dex is still working in that conversation: try again when it ends.",
        );
      }
    }
    // A call cut off by now was answered with a failure: nothing changes.
    signal.throwIfAborted();
    // Last, so notes that can't be moved leave the conversation as it was.
    return {
      notes: await setNotesAside(db, {
        organizationId,
        at,
        actor: trigger.automation.created_by,
      }),
    };
  });
}

/** Moves Dex's notes to a file of their own; null when there are none. */
async function setNotesAside(
  db: Kysely<Database>,
  of: { organizationId: string; at: string; actor: string },
): Promise<string | null> {
  const aside = `dex/ficha-arquivo-${of.at.replace(/[:.]/g, "-")}.md`;
  try {
    await channelOrgFs(db, of.organizationId).move(
      HOME_MOUNT_PATH,
      NOTES,
      aside,
      { actor: of.actor },
    );
  } catch (error) {
    if (error instanceof OrgFsNotFoundError) return null;
    throw error;
  }
  await notifyOrgFsChangeFromServer(of.organizationId, HOME_MOUNT_PATH);
  return aside;
}
