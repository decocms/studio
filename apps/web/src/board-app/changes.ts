/**
 * How the board hears of what other people and agents change. On the web it is
 * Studio's event stream. Here every subscriber reads again once a minute, while
 * the page is visible.
 */
import type { SSESubscription } from "@/hooks/create-sse-subscription";

const REFRESH_MS = 60_000;
const refreshers = new Set<() => void>();

setInterval(() => {
  if (document.visibilityState !== "visible") return;
  for (const refresh of refreshers) refresh();
}, REFRESH_MS);

export function createSSESubscription(): SSESubscription {
  return {
    subscribe: (_key, _handler, onReconnect) => {
      const refresh = () => onReconnect?.();
      refreshers.add(refresh);
      return () => {
        refreshers.delete(refresh);
      };
    },
    dispose: () => {},
  };
}

export const filterEventTypes = (base: SSESubscription) => base;
