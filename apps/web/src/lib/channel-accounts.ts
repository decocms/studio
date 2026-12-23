/** How a channel (`slack`, `discord`…) is named on screen. Product names stay as they are. */
const CHANNEL_NAMES: Record<string, string> = {
  slack: "Slack",
  discord: "Discord",
  teams: "Microsoft Teams",
  gchat: "Google Chat",
  whatsapp: "WhatsApp",
  grain: "Grain",
  jira: "Jira",
  chat: "deco.chat",
};

export function channelName(channel: string): string {
  return (
    CHANNEL_NAMES[channel] ?? channel.charAt(0).toUpperCase() + channel.slice(1)
  );
}

/** How a channel connection is named on screen. One added with a key has no
 *  account id of its own to show. */
export function channelConnectionLabel(c: {
  source: string;
  external_id: string;
  name: string | null;
  virtual: boolean;
}): string {
  return c.name ?? (c.virtual ? channelName(c.source) : c.external_id);
}
