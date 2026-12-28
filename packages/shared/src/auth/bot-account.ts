/** Email domain of the platform's bot accounts (e.g. `dex@deco.bot`). */
export const BOT_EMAIL_DOMAIN = "deco.bot";

/** Dex, deco's bot: the user its runs act as in the orgs it is a member of. */
export const DEX_EMAIL = `dex@${BOT_EMAIL_DOMAIN}`;

/**
 * Email domain of provisional users: an identity Studio made for a channel
 * account (a WhatsApp number) that has no Studio login. A subdomain, so these
 * are not bot accounts for `isBotEmail`.
 */
const CHANNEL_ACCOUNT_EMAIL_DOMAIN = `channels.${BOT_EMAIL_DOMAIN}`;

/** The provisional user's email for one channel account. */
export function channelAccountEmail(channel: string, accountId: string) {
  return `${channel}.${accountId}@${CHANNEL_ACCOUNT_EMAIL_DOMAIN}`;
}

/**
 * True when `email` belongs to a bot account. Only the exact domain counts:
 * a subdomain or a look-alike suffix is a regular account.
 */
export function isBotEmail(email: string | null | undefined): boolean {
  if (!email) return false;
  const parts = email.trim().toLowerCase().split("@");
  return parts.length === 2 && !!parts[0] && parts[1] === BOT_EMAIL_DOMAIN;
}

/**
 * True for an address under a subdomain of the bot domain, such as a
 * provisional user's (`channels.deco.bot`). Studio writes those users
 * itself; nobody signs up or signs in as one. Dex's own address is not one.
 */
export function isReservedBotEmail(email: string | null | undefined): boolean {
  if (!email) return false;
  const parts = email.trim().toLowerCase().split("@");
  return (
    parts.length === 2 &&
    !!parts[0] &&
    !!parts[1]?.endsWith(`.${BOT_EMAIL_DOMAIN}`)
  );
}
