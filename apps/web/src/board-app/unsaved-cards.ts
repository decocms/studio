/** New cards that Studio didn't create, for the form to open again with what
 *  the person wrote (card-page.tsx). */
import { useSyncExternalStore } from "react";
import type { StudioToolInput } from "@decocms/shared/tools/tool-io";

type NewCard = StudioToolInput<"TASK_BOARD_ITEM_CREATE">;

interface UnsavedCard {
  id: number;
  card: NewCard;
}

let lastId = 0;
let unsaved: UnsavedCard[] = [];
const listeners = new Set<() => void>();

function change(next: UnsavedCard[]): void {
  unsaved = next;
  for (const listener of listeners) listener();
}

export function keepUnsavedCard(card: NewCard): void {
  // A new epic is made in one click, with nothing written yet.
  if (!card.isEpic) change([...unsaved, { id: ++lastId, card }]);
}

export const dropUnsavedCard = (id: number): void =>
  change(unsaved.filter((one) => one.id !== id));

function subscribe(listener: () => void): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

export const useUnsavedCard = (): UnsavedCard | undefined =>
  useSyncExternalStore(subscribe, () => unsaved[0]);
