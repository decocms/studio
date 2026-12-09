/**
 * An organization's agent also sends WhatsApp through the channels hub: its
 * HTTP Channels connection's `org_channel_tool`, the way it answers a DM that
 * has no channel connection here for CHANNELS_ACTION_SEND. The hub can't read
 * the organization's files, so when that call names an `image_path`, Studio
 * reads it on the way out exactly as CHANNELS_ACTION_SEND does
 * (`withSentFile`): from the calling organization's home folder, as the
 * caller. The hub gets `image` and `mimetype`, never the path.
 */

import type { CallToolRequest } from "@modelcontextprotocol/sdk/types.js";
import type { StudioContext } from "@/core/studio-context";
import { actionOf, isRecord } from "./action-binding";
import { withSentFile } from "./send-file";

/** `params` with the WhatsApp image it names by path read in; any other call as it was. */
export async function withHubSentFile(
  params: CallToolRequest["params"],
  ctx: StudioContext,
): Promise<CallToolRequest["params"]> {
  const outer = params.arguments;
  if (
    params.name !== "org_channel_tool" ||
    outer?.source !== "whatsapp" ||
    outer.tool !== "send_message" ||
    !isRecord(outer.arguments) ||
    outer.arguments.image_path === undefined
  ) {
    return params;
  }
  const spec = actionOf("whatsapp", "send_message");
  const { image_path, ...rest } = outer.arguments;
  if (rest.image !== undefined || rest.mimetype !== undefined) {
    throw new Error(
      "Send 'image' (with 'mimetype') or 'image_path', not both.",
    );
  }
  if (typeof image_path !== "string" || image_path.length === 0) {
    throw new Error("'image_path' must be a file's path.");
  }
  const sent = await withSentFile(
    {
      spec,
      arguments: rest,
      filePath: image_path,
      conversationId: null,
      messageId: null,
      outboxId: null,
      picks: null,
    },
    ctx,
  );
  return { ...params, arguments: { ...outer, arguments: sent.arguments } };
}
