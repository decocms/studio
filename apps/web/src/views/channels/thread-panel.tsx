/**
 * One thread of the open conversation, beside it (Google Chat and Slack open
 * a thread in a side panel): its first message, then the replies in the
 * order they were sent, in the conversation's skin. It shows what the
 * conversation already loaded at once and reads the whole thread, so a
 * first message older than the loaded messages comes in here.
 */
import { useInfiniteQuery } from "@tanstack/react-query";
import { XClose } from "@untitledui/icons";
import { threadRootId } from "@decocms/shared/channels/threads";
import { Button } from "@decocms/ui/components/button.tsx";
import { cn } from "@decocms/ui/lib/utils.ts";
import { ChatView, type Skin } from "@/components/channel-skins/index.tsx";
import { ChatText } from "@/components/channel-skins/text.tsx";
import { useT } from "@/i18n/use-t.ts";
import { KEYS } from "@/lib/query-keys";
import { useStudioTools } from "@/lib/studio-tools";
import { useProjectContext } from "@/sdk";
import { mergeThreadRows } from "./threads.ts";
import { homeFileUrl, type MessageRow, toChat } from "./to-chat.ts";

export function ThreadPanel({
  connectionId,
  conversationId,
  threadId,
  skin,
  loaded,
  onClose,
  onOpenLink,
  className,
}: {
  connectionId: string;
  conversationId: string;
  threadId: string;
  skin: Skin;
  /** The thread's messages the conversation already has, in any order. */
  loaded: MessageRow[];
  onClose: () => void;
  onOpenLink: (url: string) => void;
  className?: string;
}) {
  const t = useT();
  const { org } = useProjectContext();
  const studio = useStudioTools();
  const thread = useInfiniteQuery({
    queryKey: KEYS.channelsThread(
      org.id,
      connectionId,
      conversationId,
      threadId,
    ),
    queryFn: ({ pageParam }) =>
      studio.call("CHANNELS_MESSAGE_LIST", {
        connection_id: connectionId,
        conversation_id: conversationId,
        thread_id: threadId,
        before: pageParam,
        limit: 100,
      }),
    initialPageParam: undefined as string | undefined,
    getNextPageParam: (last) => last.next_before ?? undefined,
  });
  const rows = mergeThreadRows(
    loaded,
    thread.data?.pages.flatMap((p) => p.messages) ?? [],
  );
  const rootId = threadRootId(threadId);
  // Read to the end and still without it: Studio never got it.
  const rootMissing =
    thread.isSuccess &&
    !thread.hasNextPage &&
    !rows.some((m) => m.id === rootId);

  return (
    <aside
      aria-label={t("channels.thread.title")}
      className={cn("flex min-h-0 flex-col border-l bg-background", className)}
    >
      <header className="flex h-12 shrink-0 items-center justify-between gap-2 border-b px-4">
        <h3 className="text-sm font-semibold text-foreground">
          {t("channels.thread.title")}
        </h3>
        <Button
          variant="ghost"
          size="icon-xs"
          aria-label={t("channels.thread.close")}
          className="text-muted-foreground"
          onClick={onClose}
        >
          <XClose size={14} />
        </Button>
      </header>
      <div className="flex min-h-0 flex-1 flex-col overflow-y-auto *:flex-1">
        <ChatView
          skin={skin}
          messages={toChat(rows, t, (path) => homeFileUrl(org.slug, path))}
          onOpen={onOpenLink}
          renderText={(m) => (
            <ChatText
              text={m.text ?? ""}
              open={onOpenLink}
              // Jira's text is markdown already (`**x**`), never mrkdwn.
              markdown={skin === "jira" || skin === "chat" || undefined}
              handles={skin === "chat" || undefined}
            />
          )}
          header={
            <>
              {thread.hasNextPage ? (
                <div className="py-2 text-center">
                  <Button
                    size="sm"
                    variant="secondary"
                    disabled={thread.isFetchingNextPage}
                    onClick={() => void thread.fetchNextPage()}
                  >
                    {t("channels.loadOlder")}
                  </Button>
                </div>
              ) : null}
              {rootMissing ? (
                <p className="sk-muted py-2 text-center text-xs italic">
                  {t("channels.thread.rootMissing")}
                </p>
              ) : null}
              {thread.isError ? (
                <p className="py-2 text-center text-xs text-destructive">
                  {thread.error.message}
                </p>
              ) : null}
            </>
          }
        />
      </div>
    </aside>
  );
}
