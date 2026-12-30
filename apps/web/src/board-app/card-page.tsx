/**
 * The web's card page and its form for a new card.
 *
 * A card opens once its own read is in: the board's list comes without
 * descriptions.
 */
import { type ComponentProps, useState } from "react";
import { useTaskBoardEvents } from "@/hooks/use-task-board-events";
import { PanelLoading } from "@/layouts/main-panel-boundary";
import type { TaskBoardItem } from "@/layouts/task-board/config";
import {
  TaskBoardItemDetail as WebCardPage,
  TaskBoardItemDialog as WebNewCard,
} from "@/layouts/task-board/task-dialog";
import { taskSharePath } from "@/layouts/task-board/task-route";
import { KEYS } from "@/lib/query-keys";
import { useStudioTools } from "@/lib/studio-tools";
import { useProjectContext } from "@/sdk";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { openLink } from "./host";
import { Notice } from "./notice";
import { boardSession, isRecentCard, wholeCard, withBody } from "./studio";
import { dropUnsavedCard, useUnsavedCard } from "./unsaved-cards";

export * from "@/layouts/task-board/task-dialog";

/**
 * At an address of some projects a new card starts in the first of them, and
 * has to stay in one: the board shows no other card. The board closes its form
 * as it asks for the card, so a card that wasn't created opens here again.
 */
export function TaskBoardItemDialog(props: ComponentProps<typeof WebNewCard>) {
  const unsaved = useUnsavedCard();
  // Not over a card the person is writing.
  const draft = props.open ? undefined : unsaved;
  const drop = () => draft && dropUnsavedCard(draft.id);
  const { projects } = boardSession();
  const chosen = draft?.card ?? props.defaultProject;
  const repo = chosen?.repo ?? null;
  const first = repo ? null : (projects?.[0]?.id ?? null);
  const project = { repo, virtualMcpId: chosen?.virtualMcpId ?? first };
  return (
    <WebNewCard
      {...props}
      key={draft?.id}
      open={props.open || draft !== undefined}
      defaultProject={project}
      projectRequired={projects !== null}
      draft={draft && { ...draft.card, ...project }}
      onClose={() => {
        drop();
        props.onClose();
      }}
      onSubmit={(input) => {
        drop();
        // Without a repository of its own, the card takes its project's.
        const card = { ...draft?.card, ...input };
        props.onSubmit({ ...card, repo: card.repo ?? undefined });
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
    // While an open card is read again, the last copy read, saved or pushed.
    placeholderData: (opened) => opened && wholeCard(id),
    // The addresses of a card's images expire while it is open. A card read
    // or saved lately is answered here, without a call.
    refetchInterval: 60_000,
    queryFn: async () => {
      const known = wholeCard(id);
      if (known?.updatedAt === updatedAt) {
        if (isRecentCard(id)) return known;
        // The addresses of the comments' images expire too.
        queryClient.invalidateQueries({
          queryKey: KEYS.taskBoardComments(locator, id),
        });
      }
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
  // with an earlier copy: a text edited there would undo what came after it.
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
