/**
 * A channel's own refusal of an action: a worker's `isError` or JSON-RPC
 * error, a native source's 4xx. Its words can name other accounts (another
 * bot's id, a number's owner email, conversation ids), so `message` is
 * redacted and `detail` keeps the original for the server log only.
 * `mayHaveRun`: the worker broke (a 5xx) rather than said no, maybe after it
 * did what was asked.
 */
export class ChannelRefusal extends Error {
  constructor(
    readonly detail: string,
    readonly mayHaveRun = false,
  ) {
    super(redacted(detail));
    this.name = "ChannelRefusal";
  }
}

/** What another organization's key holder reads of a refusal: the channel
 *  said no, so the message wasn't sent. */
export const CHANNEL_REFUSED = "The channel didn't take this message.";

/** The same, when the message may have been sent (`mayHaveRun`). */
export const CHANNEL_BROKE =
  "The channel failed on this message: it may have been sent.";

const MAX_REFUSAL = 200;

/** A channel's words with emails, ids and phone numbers taken out. */
export function redacted(text: string): string {
  const out = text
    .replace(/\b[\w.-]+@(g\.us|s\.whatsapp\.net|lid)\b/g, "[chat]")
    .replace(/[^\s@<>"'(),;:]+@[^\s@<>"'(),;:]+\.[^\s@<>"'(),;:]+/g, "[email]")
    .replace(/\+?\d[\d\s-]{6,}\d/g, "[id]")
    .replace(/\b(?=[A-Za-z0-9_-]*\d)[A-Za-z0-9_-]{8,}\b/g, "[id]")
    .replace(/\s+/g, " ")
    .trim();
  return out.length > MAX_REFUSAL ? `${out.slice(0, MAX_REFUSAL)}…` : out;
}
