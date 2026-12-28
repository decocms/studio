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
