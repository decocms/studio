/**
 * The form of an open card. Other people and agents change a card while it is
 * open, so the form is the card as it is now with the person's own changes over
 * it, and a save sends only those.
 */
import { useRef, useState } from "react";
import type { StudioToolInput } from "@decocms/shared/tools/tool-io";
import type {
  TaskBoardItem,
  TaskBoardItemPriority,
  TaskBoardItemStatus,
  TaskBoardItemType,
} from "./config";

/** Every editable field of a task, as the dialog holds it. */
export type TaskForm = {
  title: string;
  description: string;
  status: TaskBoardItemStatus;
  priority: TaskBoardItemPriority;
  /** What kind of work this is. Always set — defaults to `chore`. */
  type: TaskBoardItemType;
  assigneeId: string | null;
  repo: string | null;
  /** The project picked, written beside `repo`; see `stampFor`. */
  virtualMcpId: string | null;
  dueDate: string | null;
  tagIds: string[];
  sprintId: string | null;
};

type TextField = "title" | "description";

/** What the person changed on the card. */
type TaskEdits = {
  [Field in keyof TaskForm]?: {
    value: TaskForm[Field];
    /** A save carries it. */
    isSent: boolean;
    /** The `updatedAt` that the card got with it. */
    savedAt?: string | null;
  };
};

/** Writes changes to the card. Answers with its new `updatedAt`, or null if
 *  they were refused. */
export type SaveCard = (
  changes: Omit<StudioToolInput<"TASK_BOARD_ITEM_UPDATE">, "id">,
) => Promise<string | null>;

/** How long typing stays quiet before it autosaves. Long enough that a
 *  sentence is one write, short enough that a distracted tab keeps the text. */
const AUTOSAVE_DELAY_MS = 2000;

const editsOf = (fields: Partial<TaskForm>, isSent: boolean): TaskEdits =>
  Object.fromEntries(
    Object.entries(fields).map(([field, value]) => [field, { value, isSent }]),
  );

/** The changes to show over `card`: those it doesn't have yet, and the text of
 *  the field that the person is in. */
const pendingEdits = (
  edits: TaskEdits,
  card: TaskBoardItem,
  typing: TextField | null,
): TaskEdits =>
  Object.fromEntries(
    Object.entries(edits).filter(
      ([field, { savedAt }]) =>
        field === typing || !savedAt || savedAt > card.updatedAt,
    ),
  );

/** The card, with `edits` over it. */
const formOf = (card: TaskBoardItem, edits: TaskEdits): TaskForm => ({
  title: card.title,
  description: card.description ?? "",
  status: card.status,
  priority: card.priority,
  type: card.type,
  assigneeId: card.assigneeId,
  repo: card.repo,
  virtualMcpId: card.virtualMcpId,
  dueDate: card.dueDate,
  tagIds: card.tags.map((tag) => tag.id),
  sprintId: card.sprintId,
  ...Object.fromEntries(
    Object.entries(edits).map(([field, { value }]) => [field, value]),
  ),
});

/** Text that no save carries yet. Not a blank title: the server requires one. */
const unsentText = ({ title, description }: TaskEdits): Partial<TaskForm> => ({
  ...(title && !title.isSent && title.value.trim() && { title: title.value }),
  ...(description && !description.isSent && { description: description.value }),
});

/** The fields as the server takes them. */
const saveInput = ({ title, description, ...picks }: Partial<TaskForm>) => ({
  ...picks,
  ...(title !== undefined && { title: title.trim() }),
  ...(description !== undefined && {
    description: description.trim() || null,
  }),
});

/** `edits` once the save of `sent` is answered. A refused pick goes back to what
 *  the card has. Refused text stays, and goes with the next save. */
const afterSave = (
  edits: TaskEdits,
  sent: Partial<TaskForm>,
  savedAt: string | null,
): TaskEdits =>
  Object.fromEntries(
    Object.entries(edits).flatMap(([field, edit]) => {
      // Not in this save, or changed again since.
      if (edit.value !== sent[field as keyof TaskForm]) return [[field, edit]];
      const isText = field === "title" || field === "description";
      if (savedAt === null && !isText) return [];
      return [[field, { ...edit, isSent: savedAt !== null, savedAt }]];
    }),
  );

export function useCardForm(
  card: TaskBoardItem | undefined,
  onSave: SaveCard | undefined,
) {
  const [edits, setEdits] = useState<TaskEdits>({});
  /** The text field the person is in. It keeps their text until they leave. */
  const [typing, setTyping] = useState<TextField | null>(null);
  const form = card && formOf(card, pendingEdits(edits, card, typing));

  /** `edits` for what runs outside a render. */
  const latest = useRef(edits);
  const saveTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  /** Kept in step with the prop by `patch`, so a flush on unmount writes
   *  through the current handler rather than the one captured at mount. */
  const saveRef = useRef(onSave);

  const change = (next: TaskEdits) => {
    latest.current = next;
    setEdits(next);
  };

  const save = async (fields: Partial<TaskForm>) => {
    change({ ...latest.current, ...editsOf(fields, true) });
    const savedAt = (await saveRef.current?.(saveInput(fields))) ?? null;
    change(afterSave(latest.current, fields, savedAt));
  };

  /** Write typed text now instead of waiting out the debounce. */
  const flush = () => {
    if (saveTimer.current) clearTimeout(saveTimer.current);
    const text = unsentText(latest.current);
    if (Object.keys(text).length > 0) void save(text);
  };

  /** Drop typed text unwritten — for actions that destroy the row it would be
   *  written to. */
  const cancelPending = () => {
    if (saveTimer.current) clearTimeout(saveTimer.current);
    change({});
  };

  /**
   * Apply a field change and persist it (there is no Save button: the card
   * autosaves).
   *
   * `typed` is for keystroke-driven fields (title, description) so we don't
   * write per character; discrete picks save at once.
   */
  const patch = (next: Partial<TaskForm>, typed: boolean) => {
    saveRef.current = onSave;
    if (!typed) {
      void save(next);
      return;
    }
    change({ ...latest.current, ...editsOf(next, false) });
    if (saveTimer.current) clearTimeout(saveTimer.current);
    saveTimer.current = setTimeout(flush, AUTOSAVE_DELAY_MS);
  };

  const enterField = (field: TextField) => {
    // Text that the card already got doesn't come back: it may have changed.
    if (card) change(pendingEdits(latest.current, card, null));
    setTyping(field);
  };

  const leaveField = () => {
    setTyping(null);
    flush();
  };

  return { form, patch, enterField, leaveField, flush, cancelPending };
}
