/** How a channel (`slack`, `discord`…) is named on screen. Product names stay as they are. */
const CHANNEL_NAMES: Record<string, string> = {
  slack: "Slack",
  discord: "Discord",
  teams: "Microsoft Teams",
  gchat: "Google Chat",
  whatsapp: "WhatsApp",
  grain: "Grain",
};

export function channelName(channel: string): string {
  return (
    CHANNEL_NAMES[channel] ?? channel.charAt(0).toUpperCase() + channel.slice(1)
  );
}

/** Channels with a logo tile of their own (public/channels/<channel>.svg). */
const CHANNEL_LOGOS = new Set([
  "whatsapp",
  "slack",
  "discord",
  "gchat",
  "teams",
]);

/** A channel's logo tile, or null for one without a mark yet. */
export function channelLogo(channel: string): string | null {
  return CHANNEL_LOGOS.has(channel) ? `/channels/${channel}.svg` : null;
}
