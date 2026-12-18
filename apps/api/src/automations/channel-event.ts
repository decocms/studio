/**
 * `channel_event` starters: a trigger on one channel connection's event
 * (`connection_id`, `event_type`, `params`), which its provider declares
 * (`tools/channels/events.ts`).
 *
 * A `message` is offered by `dispatchChannelMessages`, beside the
 * `channel_message` triggers, through segments and debounce
 * (`messageStarterConfig`). `matchChannelEvent` picks the triggers any other
 * event starts.
 */
import {
  CHANNEL_MESSAGE_EVENT,
  eventParamsMatch,
  paramsSet,
  pickMostSpecific,
} from "@decocms/shared/automations/channel-event";
import type { AutomationTrigger } from "@/storage/types";
import type { ChannelEventSpec } from "@/tools/channels/events";

/** One event of a channel connection, as its provider emits it. */
export interface ChannelEventOccurrence {
  connectionId: string;
  type: string;
  /** What a trigger's params are matched against, by key. */
  data: Record<string, unknown>;
}

/** A trigger's params under the event's schema, or null when they don't
 *  parse. */
function paramsOf(
  spec: Pick<ChannelEventSpec, "paramsSchema">,
  params: string | null,
): Record<string, unknown> | null {
  let raw: unknown = {};
  if (params) {
    try {
      raw = JSON.parse(params);
    } catch {
      return null;
    }
  }
  const parsed = spec.paramsSchema.safeParse(raw);
  return parsed.success ? parsed.data : null;
}

/**
 * The triggers an event starts: `channel_event` triggers on its connection
 * and type whose params match its data. For an exclusive event, only the
 * most specific of them (the most params set), ties to the oldest.
 */
export function matchChannelEvent<
  T extends Pick<
    AutomationTrigger,
    "id" | "type" | "connection_id" | "event_type" | "params" | "created_at"
  >,
>(
  triggers: readonly T[],
  event: ChannelEventOccurrence,
  spec: Pick<ChannelEventSpec, "type" | "paramsSchema" | "exclusive">,
): T[] {
  if (event.type === CHANNEL_MESSAGE_EVENT) {
    throw new Error("A message is offered by dispatchChannelMessages");
  }
  if (spec.type !== event.type) return [];
  const matched: { trigger: T; params: Record<string, unknown> }[] = [];
  for (const trigger of triggers) {
    if (
      trigger.type !== "channel_event" ||
      trigger.connection_id !== event.connectionId ||
      trigger.event_type !== event.type
    ) {
      continue;
    }
    const params = paramsOf(spec, trigger.params);
    if (!params) {
      console.warn(
        `[automations] channel_event trigger ${trigger.id} has params that don't parse; skipped`,
      );
      continue;
    }
    if (eventParamsMatch(params, event.data)) matched.push({ trigger, params });
  }
  if (!spec.exclusive) return matched.map((m) => m.trigger);
  const oldestFirst = [...matched].sort(
    (a, b) =>
      a.trigger.created_at.localeCompare(b.trigger.created_at) ||
      a.trigger.id.localeCompare(b.trigger.id),
  );
  const one = pickMostSpecific(oldestFirst, (m) => -paramsSet(m.params));
  return one ? [one.trigger] : [];
}
