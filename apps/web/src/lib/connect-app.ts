/**
 * The pure side of a connect-app link's page: which screen a link's state
 * shows, where "back to WhatsApp" goes, and how `/oauth/callback` hands a
 * link's OAuth result to the server.
 */

export type ConnectAppStatus = "ready" | "used" | "expired";
export type ConnectAppResult = "connected" | "declined" | "failed";
export type ConnectAppScreen =
  | "ready"
  | "declined"
  | "failed"
  | "connected"
  | "used"
  | "expired";

/**
 * The server's state decides; `result` (from the callback's redirect) only
 * says how a ready or used link got there.
 */
export function connectAppScreen(
  status: ConnectAppStatus,
  result: ConnectAppResult | undefined,
): ConnectAppScreen {
  switch (status) {
    case "used":
      return result === "connected" ? "connected" : "used";
    case "expired":
      return "expired";
    case "ready":
      return result === "declined" || result === "failed" ? result : "ready";
    default: {
      const unknown: never = status;
      throw new Error(`Unknown status: ${String(unknown)}`);
    }
  }
}

/** The bot's chat, when the link named its number. */
export function whatsAppLink(phone: string | null | undefined): string | null {
  return phone && /^\d{8,15}$/.test(phone) ? `https://wa.me/${phone}` : null;
}

/**
 * A provider sends every Studio OAuth back to `/oauth/callback`. A
 * connect-app link's attempt (state `cac.…`) has no opener to post to: the
 * server finishes it. Returns where to go, or null for any other OAuth.
 */
export function connectAppCallbackPath(search: string): string | null {
  const state = new URLSearchParams(search).get("state");
  if (!state?.startsWith("cac.")) return null;
  return `/api/_connect-app/callback${search.startsWith("?") ? search : `?${search}`}`;
}
