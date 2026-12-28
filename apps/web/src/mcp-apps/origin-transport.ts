import type { AppBridge } from "@modelcontextprotocol/ext-apps/app-bridge";

type Transport = Parameters<AppBridge["connect"]>[0];
type JSONRPCMessage = Parameters<Transport["send"]>[0];

const isJsonRpc = (data: unknown): data is JSONRPCMessage =>
  !!data &&
  typeof data === "object" &&
  (data as { jsonrpc?: unknown }).jsonrpc === "2.0";

/**
 * The ext-apps `PostMessageTransport`, pinned to one origin: used when an MCP
 * App is loaded by URL (iframe `src`, see `@decocms/shared/mcp-apps/app-url`)
 * instead of `srcdoc`. The SDK transport posts with targetOrigin `"*"` and only
 * checks `event.source`, which is right for an opaque-origin srcdoc frame; a
 * frame with a real origin can navigate away, so here every message goes to
 * that exact origin and only messages from it (and from the frame's window)
 * are accepted.
 */
export class OriginPinnedTransport implements Transport {
  onclose?: () => void;
  onerror?: (error: Error) => void;
  onmessage?: (message: JSONRPCMessage) => void;

  constructor(
    private readonly target: Pick<Window, "postMessage">,
    private readonly targetOrigin: string,
    private readonly events: Pick<
      Window,
      "addEventListener" | "removeEventListener"
    > = window,
  ) {}

  private readonly listener = (event: MessageEvent) => {
    if (event.origin !== this.targetOrigin || event.source !== this.target) {
      return;
    }
    if (isJsonRpc(event.data)) this.onmessage?.(event.data);
  };

  async start(): Promise<void> {
    this.events.addEventListener("message", this.listener);
  }

  async send(message: JSONRPCMessage): Promise<void> {
    this.target.postMessage(message, this.targetOrigin);
  }

  async close(): Promise<void> {
    this.events.removeEventListener("message", this.listener);
    this.onclose?.();
  }
}

/** The origin of an iframe loaded by URL (`src`), or null for a srcdoc frame. */
export function frameUrlOrigin(iframe: {
  getAttribute(name: string): string | null;
}): string | null {
  if (iframe.getAttribute("srcdoc") !== null) return null;
  const src = iframe.getAttribute("src");
  if (!src) return null;
  try {
    const url = new URL(src);
    return url.protocol === "https:" || url.protocol === "http:"
      ? url.origin
      : null;
  } catch {
    return null;
  }
}
