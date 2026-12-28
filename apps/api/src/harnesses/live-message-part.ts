/**
 * The part of a run's answer where its model read a live message
 * (`liveMessageChunk`, packages/harness-runner/live-messages.ts).
 */
export const LIVE_MESSAGE_PART = "data-live-message";

/** The ids of the live messages `parts` show the model read. */
export function readLiveMessageIds(parts: readonly unknown[]): string[] {
  return parts.flatMap((part) => {
    const { type, data } = (part ?? {}) as {
      type?: unknown;
      data?: { messageId?: unknown } | null;
    };
    return type === LIVE_MESSAGE_PART && typeof data?.messageId === "string"
      ? [data.messageId]
      : [];
  });
}
