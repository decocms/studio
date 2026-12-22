/**
 * What the deployment's number sends reaches Studio with the hub's copy, a
 * minute or more later. A founder can tap a permission request's button
 * before that, and the tap decides only when Studio holds the message it
 * quotes (`permission-requests/grant-tap.ts`). So a message with a request's
 * link, sent through Studio into a direct chat of that number, is stored as
 * soon as the worker sent it.
 *
 * What is stored comes from the worker's own record of the send (its
 * outbox): WhatsApp's id, which a tap quotes, and the text as it went, with
 * the choices as numbered lines. The hub's later copy has the same id and
 * updates the same row. It has no author, as the hub's has none, is not
 * marked addressed, and is marked offered, so it starts no automation.
 */

import { z } from "zod";
import type { ChannelsStorage } from "@/storage/channels";
import { dmSourceConnectionId } from "@/tools/channel-accounts/dm-channel";

const REQUEST_PATH = "/permission-request/";

const SentSchema = z.object({ id: z.number().int().positive() });

const OutboxSchema = z.object({
  items: z.array(
    z.object({
      id: z.number(),
      bot: z.string(),
      group_jid: z.string(),
      text: z.string(),
      status: z.string(),
      wa_id: z.string().nullable(),
      sent_at: z.string().nullable(),
    }),
  ),
});

/** Never throws: the message went, so a failure here is only logged. */
export async function keepSentGrantMessage(
  channels: Pick<ChannelsStorage, "ingest" | "markOffered">,
  /** The worker's `list_outbox`, with these arguments. */
  listOutbox: (args: Record<string, unknown>) => Promise<unknown>,
  sent: {
    organizationId: string;
    connectionId: string;
    /** The connection's account at the worker. */
    account: string;
    conversationId: string;
    tool: string;
    text: unknown;
    /** What the worker answered the send with. */
    result: unknown;
  },
): Promise<void> {
  if (
    sent.connectionId !== dmSourceConnectionId() ||
    sent.tool !== "send_message" ||
    !sent.conversationId.endsWith("@s.whatsapp.net") ||
    typeof sent.text !== "string" ||
    !sent.text.includes(REQUEST_PATH)
  ) {
    return;
  }
  try {
    const { id } = SentSchema.parse(sent.result);
    // The newest: a long text goes as several messages, `id` the first.
    const { items } = OutboxSchema.parse(
      await listOutbox({ account: sent.account, limit: 25 }),
    );
    const messages = items.flatMap((m) =>
      m.id >= id &&
      m.bot === sent.account &&
      m.group_jid === sent.conversationId &&
      m.status === "sent" &&
      m.wa_id &&
      m.sent_at &&
      m.text.includes(REQUEST_PATH)
        ? [
            {
              type: "message.upsert" as const,
              message: {
                id: m.wa_id,
                conversation_id: sent.conversationId,
                ts: new Date(m.sent_at),
                text: m.text,
              },
            },
          ]
        : [],
    );
    if (messages.length === 0) throw new Error("not in the worker's outbox");
    const { inserted } = await channels.ingest(
      sent.organizationId,
      sent.connectionId,
      messages,
    );
    await channels.markOffered(inserted);
  } catch (err) {
    console.error(
      "[permission-requests] a sent request was not stored; a tap on it decides only after the hub's copy",
      err instanceof Error ? err.message : String(err),
    );
  }
}
