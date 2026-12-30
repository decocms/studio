/**
 * The product this page is open in. It makes the page's tool calls for the
 * person and opens its links.
 */
import type {
  BOARD_APP_READ_TOOL,
  BOARD_APP_WRITE_TOOL,
  BoardAppAnswers,
  BoardAppCalls,
} from "@decocms/shared/task-board-app";
import { App } from "@modelcontextprotocol/ext-apps";

export const pageRoot = document.getElementById("root") as HTMLElement;

/** The page itself is on the host's origin. */
export const studioOrigin = pageRoot.dataset.studio ?? "";

export const host = new App(
  { name: "studio-task-board", version: __STUDIO_VERSION__ },
  {},
  { autoResize: false },
);

/** For a host that sizes the frame by its page: the board scrolls inside its
 *  frame, so it has no height of its own. */
const FRAME_HEIGHT = 800;

export async function connectHost(): Promise<void> {
  await host.connect();
  const frame = host.getHostContext()?.containerDimensions;
  if (!frame || !("height" in frame)) {
    await host.sendSizeChanged({ height: FRAME_HEIGHT });
  }
}

export async function callBoard(
  tool: typeof BOARD_APP_READ_TOOL | typeof BOARD_APP_WRITE_TOOL,
  calls: BoardAppCalls,
): Promise<BoardAppAnswers> {
  const answer = await host.callServerTool({
    name: tool,
    arguments: { ...calls },
  });
  if (answer.isError) throw new Error("Studio refused the call");
  const { gzip } = answer.structuredContent as { gzip: string };
  const packed = Uint8Array.from(atob(gzip), (char) => char.charCodeAt(0));
  const json = new Blob([packed])
    .stream()
    .pipeThrough(new DecompressionStream("gzip"));
  return new Response(json).json() as Promise<BoardAppAnswers>;
}

/** Opens a page of Studio, or a link of a card, outside this page. */
export function openLink(href: string): void {
  if (!URL.canParse(href, studioOrigin)) return;
  const url = new URL(href, studioOrigin);
  if (!["https:", "http:", "mailto:"].includes(url.protocol)) return;
  host.openLink({ url: url.href }).catch(() => {});
}
