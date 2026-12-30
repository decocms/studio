/**
 * The web's card page, opened once the card's own read is in: the board's list
 * comes without descriptions, and the page saves the form it was opened with.
 */
import type { ComponentProps } from "react";
import { useTaskBoardEvents } from "@/hooks/use-task-board-events";
import { PanelLoading } from "@/layouts/main-panel-boundary";
import type { TaskBoardItem } from "@/layouts/task-board/config";
import { TaskBoardItemDetail as WebCardPage } from "@/layouts/task-board/task-dialog";
import { taskSharePath } from "@/layouts/task-board/task-route";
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
import { wholeCard, withBody } from "./studio";

export * from "@/layouts/task-board/task-dialog";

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
      const read = await studio
        .call("TASK_BOARD_ITEM_LIST", { ids: [id] })
        .then(({ items }) => items[0])
        // An open card outlives a failed read.
        .catch((error: unknown) => {
          if (known) return known;
          throw error;
        });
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

  if (!whole.data) {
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
      item={withBody(props.item, whole.data)}
      onNewChat={() => openLink(taskSharePath(org.slug, props.item))}
    />
  );
}
