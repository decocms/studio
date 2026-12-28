/**
 * The phone a WhatsApp id names: an account id (`+5511…`), or a user's jid
 * (`5511…@s.whatsapp.net`, `@c.us` or `@hosted`, with or without a device:
 * `5511…:12@…`). Null for any other id: a `@lid` one names no phone.
 */
export function whatsappPhone(id: string | null): string | null {
  const match =
    /^(?:\+?(\d{8,15})|(\d{8,15})(?:[:_]\d+)?@(?:s\.whatsapp\.net|c\.us|hosted))$/.exec(
      id?.trim() ?? "",
    );
  return match?.[1] ?? match?.[2] ?? null;
}
