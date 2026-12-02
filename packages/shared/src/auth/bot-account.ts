/** Email domain of the platform's bot accounts (e.g. `dex@deco.bot`). */
export const BOT_EMAIL_DOMAIN = "deco.bot";

/**
 * True when `email` belongs to a bot account. Only the exact domain counts:
 * a subdomain or a look-alike suffix is a regular account.
 */
export function isBotEmail(email: string | null | undefined): boolean {
  if (!email) return false;
  const parts = email.trim().toLowerCase().split("@");
  return parts.length === 2 && !!parts[0] && parts[1] === BOT_EMAIL_DOMAIN;
}
