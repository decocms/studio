/**
 * A `channel_trigger`'s params, from the starter dialog's fields, and the
 * card's reading of them. Only what the person set is written: a setting
 * left empty keeps the server's default, so a later default change reaches
 * it (AUTOMATION_TRIGGER_ADD stores params as written).
 */

export type Addressed = "addressed" | "mention_or_reply";

/** The message settings of a conversational event, as typed. */
export interface ChannelTriggerSettings {
  addressed: Addressed;
  conversationIds: string[];
  /** Seconds to wait after a conversation's last message; "" = default. */
  quietSeconds: string;
  /** Messages one conversation may start per minute; "" = default. */
  perMinute: string;
  /** Minutes after which a message starts nothing; "" = default. */
  maxAgeMinutes: string;
}

export const DEFAULT_CHANNEL_TRIGGER_SETTINGS: ChannelTriggerSettings = {
  addressed: "addressed",
  conversationIds: [],
  quietSeconds: "",
  perMinute: "",
  maxAgeMinutes: "",
};

/** The server's defaults, shown as placeholders. */
export const CHANNEL_TRIGGER_DEFAULTS = {
  quietSeconds: 2.5,
  perMinute: 6,
  maxAgeMinutes: 5,
} as const;

/** The server's own debounce cap (`debounce.max_wait_ms` default). */
const DEFAULT_MAX_WAIT_MS = 10_000;

type Field = "quietSeconds" | "perMinute" | "maxAgeMinutes";

/** The bounds of each number, as `ChannelMessageEventParamsSchema` has them. */
const BOUNDS: Record<Field, { min: number; max: number; integer: boolean }> = {
  quietSeconds: { min: 0, max: 60, integer: false },
  perMinute: { min: 1, max: 600, integer: true },
  // 0 would ignore every message: each one arrives some time after it was
  // sent.
  maxAgeMinutes: { min: 1, max: 7 * 24 * 60, integer: true },
};

/** A typed number: undefined when empty, null when out of bounds. */
export function parseSetting(
  field: Field,
  raw: string,
): number | undefined | null {
  // A decimal comma, as pt-BR writes it, reads as a point.
  const text = raw.trim().replace(",", ".");
  if (text === "") return undefined;
  const value = Number(text);
  const { min, max, integer } = BOUNDS[field];
  if (!Number.isFinite(value) || value < min || value > max) return null;
  if (integer && !Number.isInteger(value)) return null;
  return value;
}

type ParamsResult =
  | { ok: true; params: Record<string, unknown> }
  | { ok: false; invalid: Field[] };

/**
 * The params of a trigger on a conversational event: the conversation on
 * (off has no run path yet) and the settings that differ from the default.
 */
export function conversationParams(s: ChannelTriggerSettings): ParamsResult {
  const quiet = parseSetting("quietSeconds", s.quietSeconds);
  const perMinute = parseSetting("perMinute", s.perMinute);
  const maxAge = parseSetting("maxAgeMinutes", s.maxAgeMinutes);
  const invalid = (
    [
      ["quietSeconds", quiet],
      ["perMinute", perMinute],
      ["maxAgeMinutes", maxAge],
    ] as const
  )
    .filter(([, v]) => v === null)
    .map(([f]) => f);
  if (invalid.length > 0) return { ok: false, invalid };

  const params: Record<string, unknown> = { conversation: true };
  if (s.addressed !== "addressed") params.addressed = s.addressed;
  if (s.conversationIds.length > 0) {
    params.conversation_ids = [...new Set(s.conversationIds)];
  }
  if (typeof quiet === "number") {
    const quietMs = Math.round(quiet * 1000);
    // A wait longer than the cap would be cut at the cap: raise it with it.
    params.debounce =
      quietMs > DEFAULT_MAX_WAIT_MS
        ? { quiet_ms: quietMs, max_wait_ms: quietMs }
        : { quiet_ms: quietMs };
  }
  if (typeof perMinute === "number") {
    params.per_conversation_per_minute = perMinute;
  }
  if (typeof maxAge === "number") params.max_age_s = maxAge * 60;
  return { ok: true, params };
}

/** What the card says about a stored trigger's params. */
interface ChannelTriggerSummary {
  conversation: boolean;
  mentionsOnly: boolean;
  conversationCount: number;
}

export function summarizeChannelParams(
  params: Record<string, unknown> | null,
): ChannelTriggerSummary {
  const ids = params?.conversation_ids;
  return {
    conversation: params?.conversation === true,
    mentionsOnly: params?.addressed === "mention_or_reply",
    conversationCount: Array.isArray(ids) ? ids.length : 0,
  };
}
