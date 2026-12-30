/**
 * How the board hears of what other people and agents change. On the web it is
 * Studio's event stream. Here a call to Studio waits for the next changes, and
 * another one follows it for as long as the page is visible.
 */
import type { SSESubscription } from "@/hooks/create-sse-subscription";
import type { TaskBoardItem } from "@/layouts/task-board/config";
import { exponentialBackoffWithJitter, sleep } from "@decocms/shared/std";
import { TASK_BOARD_ITEM_UPDATED_EVENT } from "@decocms/shared/task-board";
import type { BoardAppChanges } from "@decocms/shared/task-board-app";
import { waitForChanges } from "./host";
import { rememberImages } from "./images";
import { boardSession, calls, isOutdated, rememberCard } from "./studio";

export { filterEventTypes } from "@/hooks/create-sse-subscription";

/** Calls that a wait leaves to the person. */
const SPARE_CALLS = 4;
const MIN_RETRY_MS = 5_000;
const MAX_RETRY_MS = 60_000;

const subscribers = new Set<{
  onEvent: (event: MessageEvent) => void;
  onReconnect?: () => void;
}>();
let isListening = false;

export function createSSESubscription(): SSESubscription {
  return {
    subscribe: (_key, onEvent, onReconnect) => {
      const subscriber = { onEvent, onReconnect };
      subscribers.add(subscriber);
      if (!isListening) void listen();
      return () => {
        subscribers.delete(subscriber);
      };
    },
    dispose: () => {},
  };
}

async function listen(): Promise<void> {
  isListening = true;
  let cursor = boardSession().changes;
  let failures = 0;
  for (;;) {
    await calls.takeTurn(SPARE_CALLS);
    await untilVisible();
    try {
      const changes = await waitForChanges(cursor);
      await untilVisible();
      cursor = changes.cursor;
      failures = 0;
      rememberImages(changes.images);
      if (changes.missed) readAgain();
      for (const event of changes.events) deliver(event);
    } catch {
      await sleep(
        exponentialBackoffWithJitter(
          MAX_RETRY_MS,
          MIN_RETRY_MS,
          failures++,
          2,
          0.5,
        ),
      );
      // Until a wait works again, this is how the board keeps up.
      await untilVisible();
      readAgain();
    }
  }
}

function untilVisible(): Promise<void> {
  return new Promise((resolve) => {
    const check = () => {
      if (document.visibilityState !== "visible") return;
      document.removeEventListener("visibilitychange", check);
      resolve();
    };
    document.addEventListener("visibilitychange", check);
    check();
  });
}

function readAgain(): void {
  for (const { onReconnect } of subscribers) onReconnect?.();
}

function deliver(event: BoardAppChanges["events"][number]): void {
  if (event.type === TASK_BOARD_ITEM_UPDATED_EVENT) {
    const card = event.data as TaskBoardItem;
    if (isOutdated(card)) return;
    rememberCard(card);
  }
  const message = new MessageEvent(event.type, { data: JSON.stringify(event) });
  for (const { onEvent } of subscribers) onEvent(message);
}
