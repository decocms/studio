import type { ComponentProps } from "react";

/** An image that may live in the organization's files. The board's MCP app
 *  shows its own version: its page has no session to read those files with. */
export function StoredImage(props: ComponentProps<"img">) {
  return <img {...props} />;
}
