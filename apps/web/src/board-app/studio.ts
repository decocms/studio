/**
 * Studio, as the web's code asks for it. This page has no session and is given
 * no token, so `fetch` is answered here: Studio's tools run through the host,
 * and what the web reads about the person comes with the board's session.
 */
import { translate } from "@/i18n/use-t";
import type { TaskBoardItem } from "@/layouts/task-board/config";
import { findTaskByKeyOrId } from "@/layouts/task-board/task-route";
import {
  BOARD_APP_READ_TOOL,
  BOARD_APP_READS,
  BOARD_APP_WRITES,
  type BoardAppAnswers,
  type BoardAppCall,
  type BoardAppSession,
} from "@decocms/shared/task-board-app";
import type { StudioToolInput } from "@decocms/shared/tools/tool-io";
import { createCallQueue } from "./call-queue";
import { callBoard, linkUpload, openLink, studioOrigin } from "./host";
import { withoutSignedImages } from "./image-address";
import { rememberImages } from "./images";
import { keepUnsavedCard } from "./unsaved-cards";

type Answer = BoardAppAnswers["results"][number];

let session: BoardAppSession;

export const boardSession = () => session;

export async function loadSession(): Promise<void> {
  const answers = await callBoard(BOARD_APP_READ_TOOL, {
    session: true,
    calls: [],
  });
  if (!answers.session) throw new Error("No session");
  session = answers.session;
}

/** Everything the page asks of the host waits its turn here. */
export const calls = createCallQueue(callBoard);

/** What the host didn't bring to Studio, or back, is a failed call too. */
async function runTool(call: BoardAppCall): Promise<Answer> {
  try {
    const answer = await calls.run(call);
    rememberImages(answer.images ?? {});
    return answer;
  } catch {
    const error = translate("taskBoard.taskBoard.actionError");
    return { status: 502, body: { error } };
  }
}

/** The web asks again every 2 seconds while GitHub hasn't answered. */
const PRS_REUSE_MS = 10_000;
const prsAnswers = new Map<string, { at: number; answer: Promise<Answer> }>();

function readPrs(call: BoardAppCall): Promise<Answer> {
  const key = JSON.stringify(call.input);
  const last = prsAnswers.get(key);
  if (last && Date.now() - last.at < PRS_REUSE_MS) return last.answer;
  const answer = runTool(call);
  prsAnswers.set(key, { at: Date.now(), answer });
  return answer;
}

/** The board's list comes without what only an open card shows (see
 *  apps/api/src/board-app/calls.ts); a card read, saved or pushed is whole. */
const wholeCards = new Map<string, { card: TaskBoardItem; at: number }>();
/** The addresses of a card's images work for ten minutes at least. */
const CARD_REUSE_MS = 8 * 60_000;
let boardCards: TaskBoardItem[] = [];

export function rememberCard(card: TaskBoardItem): void {
  wholeCards.set(card.id, { card, at: Date.now() });
  if (!isOnBoard(card.id)) boardCards = [card, ...boardCards];
}

export const wholeCard = (id: string) => wholeCards.get(id)?.card;

export const isRecentCard = (id: string) =>
  Date.now() - (wholeCards.get(id)?.at ?? 0) < CARD_REUSE_MS;

/** A change reaches the page a moment later, and the person's own next one may
 *  be ahead of it. */
export function isOutdated(card: TaskBoardItem): boolean {
  const known = wholeCard(card.id) ?? findTaskByKeyOrId(boardCards, card.id);
  return known !== undefined && known.updatedAt > card.updatedAt;
}

export const isOnBoard = (keyOrId: string) =>
  findTaskByKeyOrId(boardCards, keyOrId) !== undefined;

/** `card` with the body of `whole`, an earlier read of it. */
export function withBody(
  card: TaskBoardItem,
  whole = wholeCard(card.id),
): TaskBoardItem {
  if (!whole) return card;
  const messages = new Map(
    whole.threads.map((thread) => [thread.threadId, thread.lastMessage]),
  );
  return {
    ...card,
    description: whole.description,
    threads: card.threads.map((thread) => {
      const message = messages.get(thread.threadId);
      return thread.lastMessage && message?.startsWith(thread.lastMessage)
        ? { ...thread, lastMessage: message }
        : thread;
    }),
  };
}

async function answerTool(call: BoardAppCall): Promise<Answer> {
  const { tool, input } = call;
  if (tool === "TASK_BOARD_ITEM_PRS_GET") return readPrs(call);
  const answer = await runTool(call);
  if (answer.status !== 200) {
    if (tool === "TASK_BOARD_ITEM_CREATE") {
      keepUnsavedCard(input as StudioToolInput<"TASK_BOARD_ITEM_CREATE">);
    }
    return answer;
  }
  if (tool === "TASK_BOARD_ITEM_LIST") {
    const items = answer.body.items as TaskBoardItem[];
    if (input.ids) {
      for (const card of items) rememberCard(card);
      return answer;
    }
    boardCards = items.map((card) => withBody(card));
    return { status: 200, body: { ...answer.body, items: boardCards } };
  }
  if (tool === "TASK_BOARD_ITEM_CREATE" || tool === "TASK_BOARD_ITEM_UPDATE") {
    rememberCard(answer.body.item as TaskBoardItem);
  }
  return answer;
}

/** The server refuses any other, so asking would only spend a call. */
const TOOLS: ReadonlySet<string> = new Set([
  ...BOARD_APP_READS,
  ...BOARD_APP_WRITES,
]);

async function answerRequest(path: string, body: unknown): Promise<Answer> {
  const tool = /^\/api\/[^/]+\/tools\/([^/]+)$/.exec(path)?.[1];
  if (tool && TOOLS.has(tool)) {
    const { slug } = session.organization;
    const text = withoutSignedImages(String(body), studioOrigin, slug);
    return answerTool({ tool, input: JSON.parse(text) });
  }
  if (path === "/api/config") {
    return { status: 200, body: { success: true, config: session.config } };
  }
  if (path.startsWith("/api/auth/custom/my-capabilities/")) {
    const { role, capabilities } = session;
    return { status: 200, body: { role, capabilities } };
  }
  const run = /^\/api\/([^/]+)\/decopilot\/cancel\/([^/]+)$/.exec(path);
  if (run) {
    openLink(`/${run[1]}/${run[2]}`);
    const message = translate("taskBoard.app.stopInStudio");
    return { status: 409, body: { message } };
  }
  return { status: 404, body: { error: `Not in the board app: ${path}` } };
}

const browserFetch = globalThis.fetch;

globalThis.fetch = (async (target: RequestInfo | URL, init?: RequestInit) => {
  const url = target instanceof Request ? target.url : target;
  const { pathname } = new URL(url, studioOrigin);
  const { status, body } = await answerRequest(pathname, init?.body);
  return Response.json(body, { status });
}) as typeof fetch;

/** The one request that leaves this page: a tool call can't carry a file. */
export async function storeFile(file: File): Promise<string> {
  await calls.takeTurn();
  const { uploadUrl, path, images } = await linkUpload(file);
  const stored = await browserFetch(uploadUrl, {
    method: "PUT",
    body: file,
    credentials: "omit",
  });
  if (!stored.ok) throw new Error(`Upload refused: ${stored.status}`);
  rememberImages(images);
  return path;
}
