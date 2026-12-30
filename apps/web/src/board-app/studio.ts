/**
 * Studio, as the web's code asks for it. This page has no session and is given
 * no token, so `fetch` is answered here: Studio's tools run through the host,
 * and what the web reads about the person comes with the board's session.
 */
import { translate } from "@/i18n/use-t";
import type { TaskBoardItem } from "@/layouts/task-board/config";
import { findTaskByKeyOrId } from "@/layouts/task-board/task-route";
import {
  BOARD_APP_MAX_CALLS,
  BOARD_APP_STUDIO_TOOLS,
  type BoardAppAnswers,
  type BoardAppCalls,
  type BoardAppSession,
} from "@decocms/shared/task-board-app";
import { callBoard, openLink, studioOrigin } from "./host";

type Call = BoardAppCalls["calls"][number];
type Answer = BoardAppAnswers["results"][number];

let session: BoardAppSession;

export const boardSession = () => session;

export async function loadSession(): Promise<void> {
  const answers = await callBoard({ session: true, calls: [] });
  if (!answers.session) throw new Error("No session");
  session = answers.session;
}

/** Calls of the same moment travel together. */
const GATHER_MS = 10;
/**
 * Hosts limit how often a page may call them, some to 30 times a minute.
 * After a burst of 8, one call leaves every 3 seconds, with all that gathered.
 */
const BURST = 8;
const MS_PER_CALL = 3_000;
/** These wait on another service, and the calls beside them would too. */
const SLOW_TOOLS = ["TASK_BOARD_ITEM_PRS_GET", "TASK_BOARD_PREVIEW_PROBE"];

let queue: { call: Call; resolve: (answer: Answer) => void }[] = [];
let timer: ReturnType<typeof setTimeout> | undefined;
let allowance = BURST;
let allowanceAt = Date.now();

function runTool(call: Call): Promise<Answer> {
  const answer = new Promise<Answer>((resolve) => {
    queue.push({ call, resolve });
  });
  scheduleSend();
  return answer;
}

function scheduleSend(): void {
  if (timer || queue.length === 0) return;
  const now = Date.now();
  allowance = Math.min(BURST, allowance + (now - allowanceAt) / MS_PER_CALL);
  allowanceAt = now;
  const wait = Math.max(GATHER_MS, (1 - allowance) * MS_PER_CALL);
  timer = setTimeout(send, wait);
}

async function send(): Promise<void> {
  const isSlow = ({ call }: (typeof queue)[number]) =>
    SLOW_TOOLS.includes(call.tool);
  const slow = queue.every(isSlow);
  const batch = queue
    .filter((queued) => isSlow(queued) === slow)
    .slice(0, BOARD_APP_MAX_CALLS);
  queue = queue.filter((queued) => !batch.includes(queued));
  timer = undefined;
  allowance -= 1;
  scheduleSend();

  let results: Answer[] = [];
  let error = "";
  try {
    const calls = batch.map(({ call }) => call);
    ({ results } = await callBoard({ calls }));
  } catch (cause) {
    error = cause instanceof Error ? cause.message : String(cause);
  }
  batch.forEach(({ resolve }, i) =>
    resolve(results[i] ?? { status: 502, body: { error } }),
  );
}

/** The web asks again every 2 seconds while GitHub hasn't answered. */
const PRS_REUSE_MS = 10_000;
const prsAnswers = new Map<string, { at: number; answer: Promise<Answer> }>();

function readPrs(call: Call): Promise<Answer> {
  const key = JSON.stringify(call.input);
  const last = prsAnswers.get(key);
  if (last && Date.now() - last.at < PRS_REUSE_MS) return last.answer;
  const answer = runTool(call);
  prsAnswers.set(key, { at: Date.now(), answer });
  return answer;
}

/** The board's list comes without what only an open card shows (see
 *  apps/api/src/board-app/calls.ts); a card read or saved here is whole. */
const wholeCards = new Map<string, TaskBoardItem>();
let boardCards: TaskBoardItem[] = [];

export const wholeCard = (id: string) => wholeCards.get(id);

export const isOnBoard = (keyOrId: string) =>
  findTaskByKeyOrId(boardCards, keyOrId) !== undefined;

/** `card` with the body of `whole`, an earlier read of it. */
export function withBody(
  card: TaskBoardItem,
  whole = wholeCards.get(card.id),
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

async function answerTool(call: Call): Promise<Answer> {
  const { tool, input } = call;
  if (tool === "TASK_BOARD_ITEM_PRS_GET") return readPrs(call);
  const answer = await runTool(call);
  if (answer.status !== 200) return answer;
  if (tool === "TASK_BOARD_ITEM_LIST") {
    const items = answer.body.items as TaskBoardItem[];
    if (input.ids) {
      for (const card of items) wholeCards.set(card.id, card);
      return answer;
    }
    boardCards = items.map((card) => withBody(card));
    return { status: 200, body: { ...answer.body, items: boardCards } };
  }
  if (tool === "TASK_BOARD_ITEM_CREATE" || tool === "TASK_BOARD_ITEM_UPDATE") {
    const item = answer.body.item as TaskBoardItem;
    wholeCards.set(item.id, item);
  }
  return answer;
}

/** The server refuses any other, so asking would only spend a call. */
const TOOLS: ReadonlySet<string> = new Set(BOARD_APP_STUDIO_TOOLS);

async function answerRequest(path: string, body: unknown): Promise<Answer> {
  const tool = /^\/api\/[^/]+\/tools\/([^/]+)$/.exec(path)?.[1];
  if (tool && TOOLS.has(tool)) {
    return answerTool({ tool, input: JSON.parse(String(body)) });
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

globalThis.fetch = (async (target: RequestInfo | URL, init?: RequestInit) => {
  const url = target instanceof Request ? target.url : target;
  const { pathname } = new URL(url, studioOrigin);
  const { status, body } = await answerRequest(pathname, init?.body);
  return Response.json(body, { status });
}) as typeof fetch;
