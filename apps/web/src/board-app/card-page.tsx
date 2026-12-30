/**
 * The web's card page and its form for a new card.
 *
 * A card opens once its own read is in: the board's list comes without
 * descriptions, and the page saves the form it was opened with.
 */
import { type ComponentProps, useState } from "react";
import { NO_TASKS, useProjectIndex } from "@/hooks/use-project-index";
import { useTaskBoardEvents } from "@/hooks/use-task-board-events";
import { PanelLoading } from "@/layouts/main-panel-boundary";
import type { TaskBoardItem } from "@/layouts/task-board/config";
import {
  TaskBoardItemDetail as WebCardPage,
  TaskBoardItemDialog as WebNewCard,
} from "@/layouts/task-board/task-dialog";
import { taskSharePath } from "@/layouts/task-board/task-route";
import { entryForFilter, stampFor } from "@/lib/project-index";
import { KEYS } from "@/lib/query-keys";
import { useStudioTools } from "@/lib/studio-tools";
import { useProjectContext } from "@/sdk";
import {
  keepPreviousData,
  useQuery,
  useQueryClient,
} from "@tanstack/react-query";
import { openLink } from "./host";
import { Notice } from "./notice";
import { boardSession, wholeCard, withBody } from "./studio";
import { dropUnsavedCard, useUnsavedCard } from "./unsaved-cards";

export * from "@/layouts/task-board/task-dialog";

/**
 * At an address of some projects a new card starts in the first of them, and
 * has to stay in one: the board shows no other card. The board closes its form
 * as it asks for the card, so a card that wasn't created opens here again.
 */
export function TaskBoardItemDialog(props: ComponentProps<typeof WebNewCard>) {
  const index = useProjectIndex(NO_TASKS);
  const unsaved = useUnsavedCard();
  // Not over a card the person is writing.
  const draft = props.open ? undefined : unsaved;
  const drop = () => draft && dropUnsavedCard(draft.id);
  const { projects } = boardSession();
  const chosen = draft?.card ?? props.defaultProject;
  const { repo, virtualMcpId } =
    projects?.[0] && !chosen?.virtualMcpId && !chosen?.repo
      ? stampFor(entryForFilter(projects[0].id, index) ?? null)
      : { repo: null, virtualMcpId: null, ...chosen };
  return (
    <WebNewCard
      {...props}
      key={draft?.id}
      open={props.open || draft !== undefined}
      defaultProject={{ repo, virtualMcpId }}
      projectRequired={projects !== null}
      draft={draft && { ...draft.card, repo, virtualMcpId }}
      onClose={() => {
        drop();
        props.onClose();
      }}
      onSubmit={(input) => {
        drop();
        props.onSubmit({ ...draft?.card, ...input });
      }}
    />
  );
}

export function TaskBoardItemDetail(props: ComponentProps<typeof WebCardPage>) {
  const { org, locator } = useProjectContext();
  const studio = useStudioTools();
  const queryClient = useQueryClient();
  const { id, updatedAt } = props.item;

  const whole = useQuery({
    queryKey: KEYS.taskBoardItem(locator, id, updatedAt),
    placeholderData: keepPreviousData,
    queryFn: async () => {
      const known = wholeCard(id);
      if (known?.updatedAt === updatedAt) return known;
      const { items } = await studio.call("TASK_BOARD_ITEM_LIST", {
        ids: [id],
      });
      const [read] = items;
      if (!read) throw new Error("Card not found");
      // The board copies a card from its list.
      queryClient.setQueryData<{ items: TaskBoardItem[] }>(
        KEYS.taskBoardItems(locator),
        (list) =>
          list && { ...list, items: list.items.map((card) => withBody(card)) },
      );
      return read;
    },
  });
  // An open card outlives a failed read. One that isn't open yet doesn't open
  // with an earlier copy, which its next change would save.
  const [shown, setShown] = useState(whole.data);
  if (whole.data && whole.data !== shown) setShown(whole.data);
  const card = whole.data ?? shown;

  useTaskBoardEvents({
    orgSlug: org.slug,
    onUpdate: () => {},
    onResync: () => {
      for (const queryKey of [
        KEYS.taskBoardActivity(locator, id),
        KEYS.taskBoardComments(locator, id),
      ]) {
        queryClient.invalidateQueries({ queryKey });
      }
    },
  });

  if (!card) {
    return whole.error ? (
      <Notice
        text="taskBoard.app.unavailable"
        onRetry={() => void whole.refetch()}
      />
    ) : (
      <PanelLoading />
    );
  }
  return (
    <WebCardPage
      {...props}
      item={withBody(props.item, card)}
      projectRequired={boardSession().projects !== null}
      onNewChat={() => openLink(taskSharePath(org.slug, props.item))}
    />
  );
}
