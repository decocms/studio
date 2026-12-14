/**
 * The channels tools a run pinned to a conversation may call (`run-pin.ts`).
 * A leaf module: the `channel_message` dispatcher reads it without loading
 * the channel providers.
 */
export const CHANNEL_RUN_TOOLS = [
  "CHANNELS_MESSAGE_LIST",
  "CHANNELS_ACTION_SEND",
] as const;

export type ChannelRunTool = (typeof CHANNEL_RUN_TOOLS)[number];
