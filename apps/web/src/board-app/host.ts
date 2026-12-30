/**
 * The product this page is open in. It makes the page's tool calls for the
 * person and opens its links.
 */
import {
  BOARD_APP_CHANGES_TOOL,
  type BOARD_APP_READ_TOOL,
  BOARD_APP_UPLOAD_TOOL,
  type BOARD_APP_WRITE_TOOL,
  type BoardAppAnswers,
  type BoardAppCalls,
  type BoardAppChanges,
  type BoardAppCursor,
  type BoardAppUpload,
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

async function callTool(name: string, input: object): Promise<unknown> {
  const answer = await host.callServerTool({ name, arguments: { ...input } });
  if (answer.isError) throw new Error("Studio refused the call");
  return answer.structuredContent;
}

/** What `pack` in apps/api/src/board-app/tools.ts wrote. */
async function unpack<T>(answer: unknown): Promise<T> {
  const { gzip } = answer as { gzip: string };
  const packed = Uint8Array.from(atob(gzip), (char) => char.charCodeAt(0));
  const json = new Blob([packed])
    .stream()
    .pipeThrough(new DecompressionStream("gzip"));
  return new Response(json).json() as Promise<T>;
}

export const callBoard = async (
  tool: typeof BOARD_APP_READ_TOOL | typeof BOARD_APP_WRITE_TOOL,
  calls: BoardAppCalls,
) => unpack<BoardAppAnswers>(await callTool(tool, calls));

export const waitForChanges = async (cursor: BoardAppCursor) =>
  unpack<BoardAppChanges>(await callTool(BOARD_APP_CHANGES_TOOL, { cursor }));

export const linkUpload = async ({ name, type }: File) =>
  (await callTool(BOARD_APP_UPLOAD_TOOL, { name, type })) as BoardAppUpload;

/** Opens a page of Studio, or a link of a card, outside this page. */
export function openLink(href: string): void {
  if (!URL.canParse(href, studioOrigin)) return;
  const url = new URL(href, studioOrigin);
  if (!["https:", "http:", "mailto:"].includes(url.protocol)) return;
  host.openLink({ url: url.href }).catch(() => {});
}
