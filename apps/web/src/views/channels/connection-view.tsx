/**
 * One connection, laid out as the channels hub lays out its Inbox (skill
 * `channels-design` §3): its conversations in a list beside the one that is
 * open, drawn in the channel's own skin (§6). With nothing open, the reading
 * pane is the connection itself: whether it is receiving, how much it brought
 * in, where its worker posts.
 *
 * Narrow first: the panes answer to their own width (container queries),
 * since the Context menu and the chat change it. Narrow, an open conversation
 * takes the list's place with a back; with nothing open, the connection's
 * summary sits above the list.
 */
import { useInfiniteQuery, useQuery } from "@tanstack/react-query";
import {
  AlertCircle,
  AlertTriangle,
  CheckSquare,
  ChevronLeft,
  MessageChatSquare,
  MessageTextSquare01,
  Users01,
} from "@untitledui/icons";
import { useState } from "react";
import {
  Alert,
  AlertDescription,
  AlertTitle,
} from "@decocms/ui/components/alert.tsx";
import { Avatar } from "@decocms/ui/components/avatar.tsx";
import { Button } from "@decocms/ui/components/button.tsx";
import { Checkbox } from "@decocms/ui/components/checkbox.tsx";
import { MetricCard } from "@decocms/ui/components/metric-card.tsx";
import { SearchInput } from "@decocms/ui/components/search-input.tsx";
import { Skeleton } from "@decocms/ui/components/skeleton.tsx";
import { cn } from "@decocms/ui/lib/utils.ts";
import { ChatView, skinOf } from "@/components/channel-skins/index.tsx";
import { ChatText } from "@/components/channel-skins/text.tsx";
import { CopySnippet } from "@/components/connect/copy-snippet.tsx";
import { Page } from "@/components/page";
import { useDebouncedValue } from "@/hooks/use-debounced-value.ts";
import { useCapability } from "@/hooks/use-capability.ts";
import { usePreferences } from "@/hooks/use-preferences.ts";
import { useT } from "@/i18n/use-t.ts";
import { channelConnectionLabel, channelName } from "@/lib/channel-accounts";
import { formatRelativeTime } from "@/lib/format-time";
import { KEYS } from "@/lib/query-keys";
import { useStudioTools } from "@/lib/studio-tools";
import { useProjectContext } from "@/sdk";
import { ChannelMark } from "./channel-mark.tsx";
import { ChatPanel } from "./chat-panel.tsx";
import { type Connection, studioAddress } from "./connection-dialogs.tsx";
import {
  ActiveFilters,
  BulkBar,
  type ConversationFilter,
  ConversationFilterButton,
  filterCount,
  NO_FILTER,
} from "./conversation-list-tools.tsx";
import { conversationPhoto, conversationTitle } from "./conversation-face.ts";
import {
  ConversationSharing,
  SharingSummary,
  useConversation,
} from "./conversation-sharing.tsx";
import {
  type Conversation,
  ExternalMark,
  LabelChip,
  useSharingAccess,
} from "./sharing.tsx";
import { IngestPanel } from "./ingest-panel.tsx";
import { PICKER_SOURCES } from "./ingest-picker.ts";
import { JiraPanel } from "./jira-panel.tsx";
import { LabelRulesPanel } from "./label-rules-panel.tsx";
import { ThreadPanel } from "./thread-panel.tsx";
import { threadedChat } from "./threads.ts";
import { homeFileUrl, toChat } from "./to-chat.ts";

/** How many labels a list row names before it counts the rest. */
const ROW_LABELS = 2;

/** Servers, workspaces and spaces are square at their source; people and groups round. */
const squareFaces = (source: string) =>
  source === "discord" || source === "slack";

const LOADING_ROWS = ["a", "b", "c", "d", "e", "f"];

export function ConnectionView({
  connection,
  conversationId,
  onOpen,
  onManageLabels,
}: {
  connection: Connection;
  conversationId: string | undefined;
  onOpen: (conversation: Conversation | null) => void;
  /** To the org's labels and share keys. */
  onManageLabels: () => void;
}) {
  const t = useT();
  const { org } = useProjectContext();
  const studio = useStudioTools();
  const [{ language }] = usePreferences();
  // A connection added with a key has nothing to share on: its conversations
  // take no labels or visibility, so none of those controls are offered.
  const canShare = useSharingAccess().canShare && !connection.virtual;
  const [search, setSearch] = useState("");
  const query = useDebouncedValue(search.trim(), 300);
  const [filter, setFilter] = useState<ConversationFilter>(NO_FILTER);
  // Selecting is a mode: while it is on, a row's click picks it. The picked
  // rows are kept whole, so they stay picked when a search hides them.
  const [selecting, setSelecting] = useState(false);
  const [picked, setPicked] = useState<Record<string, Conversation>>({});
  const filtered = filterCount(filter) > 0;

  const conversations = useInfiniteQuery({
    queryKey: KEYS.channelsConversations(
      org.id,
      connection.id,
      query,
      JSON.stringify(filter),
    ),
    queryFn: ({ pageParam }) =>
      studio.call("CHANNELS_CONVERSATION_LIST", {
        connection_id: connection.id,
        query: query || undefined,
        visibility: filter.visibility ?? undefined,
        label_value_ids: filter.labelValueIds.length
          ? filter.labelValueIds
          : undefined,
        cursor: pageParam,
        limit: 50,
      }),
    initialPageParam: undefined as string | undefined,
    getNextPageParam: (last) => last.next_cursor ?? undefined,
  });
  const rows = conversations.data?.pages.flatMap((p) => p.conversations) ?? [];
  const current = rows.find((c) => c.id === conversationId);
  const open = !!conversationId;
  // What is picked, as the list has it now where it does.
  const selected = Object.values(picked).map(
    (c) => rows.find((r) => r.id === c.id) ?? c,
  );
  const pick = (c: Conversation) => {
    const { [c.id]: was, ...rest } = picked;
    setPicked(was ? rest : { ...rest, [c.id]: c });
  };
  const allPicked = rows.length > 0 && rows.every((c) => picked[c.id]);
  const stopSelecting = () => {
    setSelecting(false);
    setPicked({});
  };

  return (
    // The panes' container is around them: an element can't query its own width.
    <div className="@container flex min-h-0 flex-1 flex-col">
      {/* The open conversation's crumb, named once the list has its row. */}
      <Page.Breadcrumbs
        after="channels-connection"
        items={
          conversationId
            ? [
                {
                  key: "channels-conversation",
                  label: conversationTitle(current, conversationId),
                },
              ]
            : []
        }
      />
      <div
        className={cn(
          "flex min-h-0 flex-1 flex-col border-t @2xl:flex-row @2xl:overflow-hidden",
          !open && "@max-2xl:overflow-y-auto",
        )}
      >
        {/* The list: beside what is open; narrow, gone while something is. */}
        <section
          aria-label={t("channels.conversations")}
          className={cn(
            "min-h-0 flex-col @2xl:flex @2xl:w-80 @2xl:shrink-0 @2xl:border-r",
            // Narrow, the summary and the list stack and the section scrolls.
            open ? "hidden" : "flex shrink-0",
          )}
        >
          {selecting ? (
            <div className="flex h-[3.25rem] shrink-0 items-center gap-2.5 px-4 pt-1">
              <Checkbox
                checked={
                  allPicked
                    ? true
                    : selected.length > 0
                      ? "indeterminate"
                      : false
                }
                aria-label={t("channelsSharing.selectAll")}
                onCheckedChange={(checked) =>
                  setPicked(
                    checked === true
                      ? {
                          ...picked,
                          ...Object.fromEntries(rows.map((c) => [c.id, c])),
                        }
                      : {},
                  )
                }
              />
              <span className="min-w-0 flex-1 truncate text-sm font-medium text-foreground">
                {selected.length === 1
                  ? t("channelsSharing.selectedOne")
                  : t("channelsSharing.selected", { count: selected.length })}
              </span>
              <Button variant="ghost" size="sm" onClick={stopSelecting}>
                {t("channelsSharing.cancelSelection")}
              </Button>
            </div>
          ) : (
            <div className="flex shrink-0 items-center gap-1.5 p-2.5 pb-1.5">
              <SearchInput
                value={search}
                onChange={setSearch}
                placeholder={t("channels.searchConversations")}
                isSearching={
                  conversations.isFetching && !conversations.isPending
                }
                className="min-w-0 flex-1"
              />
              {!connection.virtual && (
                <ConversationFilterButton
                  filter={filter}
                  onChange={setFilter}
                />
              )}
              {canShare && (
                <Button
                  variant="outline"
                  size="icon-sm"
                  aria-label={t("channelsSharing.select")}
                  title={t("channelsSharing.select")}
                  className="shrink-0"
                  onClick={() => setSelecting(true)}
                >
                  <CheckSquare size={14} />
                </Button>
              )}
            </div>
          )}
          <ActiveFilters filter={filter} onChange={setFilter} />
          <div className="min-h-0 flex-1 px-1.5 pb-2 @2xl:overflow-y-auto">
            {conversations.isPending ? (
              LOADING_ROWS.map((k, i) => (
                <div key={k} className="flex items-center gap-3 px-2 py-2.5">
                  <Skeleton className="size-9 shrink-0 rounded-full" />
                  <div className="flex-1 space-y-1.5">
                    <Skeleton
                      className="h-3.5"
                      style={{ width: `${[55, 40, 70, 48][i % 4]}%` }}
                    />
                    <Skeleton className="h-3 w-1/3" />
                  </div>
                </div>
              ))
            ) : conversations.isError ? (
              <p className="p-3 text-sm text-destructive">
                {conversations.error.message}
              </p>
            ) : rows.length === 0 ? (
              <p className="px-3 py-8 text-center text-sm text-muted-foreground">
                {query
                  ? t("channels.noConversationsMatch", { query })
                  : filtered
                    ? t("channelsSharing.noConversationsFiltered")
                    : t("channels.noConversations")}
              </p>
            ) : (
              rows.map((c) => (
                <div
                  key={c.id}
                  className={cn(
                    "flex w-full min-w-0 items-center gap-3 rounded-lg px-2.5 transition-colors",
                    (selecting ? picked[c.id] : c.id === conversationId)
                      ? "bg-accent"
                      : "hover:bg-accent/50",
                  )}
                >
                  {selecting && (
                    <Checkbox
                      checked={!!picked[c.id]}
                      aria-label={t("channelsSharing.selectRow", {
                        name: conversationTitle(c, c.id),
                      })}
                      onCheckedChange={() => pick(c)}
                    />
                  )}
                  <button
                    type="button"
                    aria-current={
                      !selecting && c.id === conversationId ? "true" : undefined
                    }
                    // While selecting, the row picks too; the checkbox names it.
                    tabIndex={selecting ? -1 : undefined}
                    onClick={() => (selecting ? pick(c) : onOpen(c))}
                    className="focus-ring flex min-w-0 flex-1 items-center gap-3 rounded-lg py-2 text-left"
                  >
                    <Avatar
                      url={conversationPhoto(c, org.slug)}
                      fallback={conversationTitle(c, c.id)}
                      shape={
                        squareFaces(connection.source) ? "square" : "circle"
                      }
                      size="md"
                    />
                    <span className="min-w-0 flex-1">
                      <span className="flex items-baseline gap-2">
                        <span className="min-w-0 flex-1 truncate text-sm font-medium text-foreground">
                          {conversationTitle(c, c.id)}
                        </span>
                        {c.not_receiving_since && (
                          <span
                            role="img"
                            aria-label={t("channels.notReceiving")}
                            title={t("channels.notReceiving")}
                            className="shrink-0 self-center text-warning"
                          >
                            <AlertTriangle size={14} />
                          </span>
                        )}
                        {c.last_message_at && (
                          <span className="text-meta shrink-0">
                            {formatRelativeTime(
                              new Date(c.last_message_at),
                              language,
                            )}
                          </span>
                        )}
                      </span>
                      <span className="mt-0.5 flex min-w-0 items-center gap-1.5">
                        <span className="shrink-0 text-xs text-muted-foreground">
                          {c.kind !== "unknown"
                            ? c.kind
                            : channelName(connection.source)}
                        </span>
                        {c.visibility === "external" && <ExternalMark />}
                        {c.labels.slice(0, ROW_LABELS).map((l) => (
                          <span key={l.value_id} className="flex min-w-0">
                            <LabelChip label={l} compact />
                          </span>
                        ))}
                        {c.labels.length > ROW_LABELS && (
                          <span className="shrink-0 text-xs text-muted-foreground">
                            {t("channelsSharing.moreLabels", {
                              count: c.labels.length - ROW_LABELS,
                            })}
                          </span>
                        )}
                      </span>
                    </span>
                  </button>
                </div>
              ))
            )}
            {conversations.hasNextPage && (
              <div className="flex justify-center py-2">
                <Button
                  variant="ghost"
                  size="sm"
                  disabled={conversations.isFetchingNextPage}
                  onClick={() => void conversations.fetchNextPage()}
                >
                  {t("channels.loadMore")}
                </Button>
              </div>
            )}
          </div>
          {selecting && (
            <BulkBar
              connectionId={connection.id}
              selected={selected}
              onDone={stopSelecting}
            />
          )}
        </section>

        {/* What is open; with nothing open, the connection itself. */}
        <section
          className={cn(
            "min-h-0 min-w-0 flex-col @2xl:flex @2xl:flex-1",
            open
              ? "flex flex-1"
              : "order-first flex shrink-0 @2xl:order-none @2xl:shrink",
          )}
        >
          {conversationId ? (
            <Reader
              key={conversationId}
              connection={connection}
              conversationId={conversationId}
              conversation={current}
              onBack={() => onOpen(null)}
              onManageLabels={onManageLabels}
            />
          ) : (
            <Overview connection={connection} onManageLabels={onManageLabels} />
          )}
        </section>
      </div>
    </div>
  );
}

function Overview({
  connection,
  onManageLabels,
}: {
  connection: Connection;
  onManageLabels: () => void;
}) {
  const t = useT();
  const { org } = useProjectContext();
  const studio = useStudioTools();
  const [{ language }] = usePreferences();
  const canManage = useCapability("channels:manage").granted;
  const { canShare } = useSharingAccess();
  const detail = useQuery({
    queryKey: KEYS.channelsConnection(org.id, connection.id),
    queryFn: () =>
      studio.call("CHANNELS_CONNECTION_GET", { id: connection.id }),
  });
  const data = detail.data;
  const lastEvent = data?.last_event_at ?? connection.last_event_at;
  const error = data?.sync.last_error ?? null;
  const ago = (iso: string) => formatRelativeTime(new Date(iso), language);
  const count = (n: number | undefined) =>
    n === undefined
      ? detail.isPending
        ? "…"
        : "—"
      : n.toLocaleString(language);

  const noBoard =
    connection.source === "jira" &&
    !!data?.connection.webhook_verified_at &&
    data.counts.conversations === 0;
  const status = error
    ? { tone: "bg-destructive", label: t("channels.status.failing") }
    : lastEvent
      ? {
          tone: "bg-success",
          label: t("channels.status.receiving", { time: ago(lastEvent) }),
        }
      : {
          tone: "bg-muted-foreground/40",
          label: t(
            noBoard ? "channels.status.noBoard" : "channels.status.waiting",
          ),
        };

  return (
    <div className="mx-auto flex w-full max-w-3xl flex-col gap-6 p-4 @2xl:overflow-y-auto @2xl:p-8">
      <header className="flex items-center gap-4">
        <ChannelMark source={connection.source} className="size-12" />
        <div className="min-w-0 flex-1">
          <h2 className="truncate text-lg font-semibold text-foreground">
            {channelConnectionLabel(connection)}
          </h2>
          <p className="truncate text-sm text-muted-foreground">
            {connection.virtual
              ? channelName(connection.source)
              : `${channelName(connection.source)} · ${connection.external_id}`}
          </p>
        </div>
      </header>

      <div className="flex items-center gap-2 text-sm">
        <span aria-hidden className={cn("size-2 rounded-full", status.tone)} />
        <span className="text-foreground">{status.label}</span>
      </div>

      {error && (
        <Alert variant="destructive">
          <AlertCircle />
          <AlertTitle>{t("channels.sync.errorTitle")}</AlertTitle>
          <AlertDescription className="break-words">{error}</AlertDescription>
        </Alert>
      )}

      <div className="grid grid-cols-3 gap-3">
        <MetricCard
          className="p-4"
          icon={<MessageChatSquare />}
          label={t("channels.count.conversations")}
          value={count(data?.counts.conversations)}
        />
        <MetricCard
          className="p-4"
          icon={<MessageTextSquare01 />}
          label={t("channels.count.messages")}
          value={count(data?.counts.messages)}
        />
        <MetricCard
          className="p-4"
          icon={<Users01 />}
          label={t("channels.count.people")}
          value={count(data?.counts.people)}
        />
      </div>
      {detail.isError && (
        <p className="text-xs text-destructive">
          {detail.error.message}{" "}
          <button
            type="button"
            className="underline underline-offset-2"
            onClick={() => void detail.refetch()}
          >
            {t("channels.retry")}
          </button>
        </p>
      )}

      <dl className="divide-y rounded-xl border text-sm">
        <Fact label={t("channels.fact.lastEvent")}>
          {lastEvent ? (
            <time
              dateTime={lastEvent}
              title={new Date(lastEvent).toLocaleString(language)}
            >
              {ago(lastEvent)}
            </time>
          ) : (
            t("channels.neverEvent")
          )}
        </Fact>
        {!connection.virtual && connection.source !== "jira" && (
          <Fact label={t("channels.fact.sync")}>
            {data?.sync.source_cursor_at
              ? t("channels.sync.upTo", {
                  time: ago(data.sync.source_cursor_at),
                })
              : t("channels.sync.none")}
          </Fact>
        )}
        <Fact label={t("channels.fact.created")}>
          {new Date(connection.created_at).toLocaleDateString(language, {
            dateStyle: "medium",
          })}
        </Fact>
        {connection.kind && (
          <Fact label={t("channels.fact.kind")}>{connection.kind}</Fact>
        )}
      </dl>

      {/* Only a connection linked to the hub runs actions on its account. */}
      {!connection.virtual &&
        canManage &&
        !!data?.sync.linked_at &&
        // Jira's boards come after its webhook (`JiraPanel`).
        (connection.source !== "jira" ||
          !!data.connection.webhook_verified_at) &&
        PICKER_SOURCES.has(connection.source) && (
          <IngestPanel connection={connection} />
        )}

      {connection.source === "jira" && !connection.virtual && canManage && (
        <JiraPanel connection={connection} />
      )}

      {connection.source === "chat" && !connection.virtual && canManage && (
        <ChatPanel connection={connection} />
      )}

      {!connection.virtual && canShare && (
        <LabelRulesPanel
          connectionId={connection.id}
          onManageLabels={onManageLabels}
        />
      )}

      {/* Where a worker posts with the connection's token; a source read
          with the organization's own integration has none. */}
      {!connection.virtual && connection.credential === "connection-token" && (
        <section className="flex flex-col gap-2">
          <h3 className="text-sm font-medium text-foreground">
            {t("channels.ingest.title")}
          </h3>
          <p className="text-sm text-muted-foreground">
            {t("channels.ingest.description")}
          </p>
          <div className="rounded-lg border">
            <CopySnippet
              label={t("channels.token.studioAddress")}
              code={studioAddress()}
            />
          </div>
        </section>
      )}
    </div>
  );
}

function Fact({
  label,
  children,
}: {
  label: string;
  children: React.ReactNode;
}) {
  return (
    <div className="flex items-center justify-between gap-4 px-4 py-2.5">
      <dt className="text-muted-foreground">{label}</dt>
      <dd className="min-w-0 truncate text-right text-foreground">
        {children}
      </dd>
    </div>
  );
}

function Notice({ children }: { children: React.ReactNode }) {
  return (
    <Alert variant="warning" className="m-3 w-auto shrink-0">
      <AlertTriangle />
      <AlertDescription className="break-words">{children}</AlertDescription>
    </Alert>
  );
}

/** The skins that draw threads: a thread's replies fold under its first message. */
const THREADED = new Set(["gchat", "slack", "discord", "jira", "chat"]);

/**
 * The open conversation in its channel's skin, newest at the bottom. The
 * scroller runs bottom-up (`flex-col-reverse`), so it opens on the newest
 * message and loading older ones above keeps what was on screen in place.
 * Where the channel has threads, their replies open in a panel beside it.
 */
function Reader({
  connection,
  conversationId,
  conversation: fromList,
  onBack,
  onManageLabels,
}: {
  connection: Connection;
  conversationId: string;
  /** Its row in the list, when the list has it. */
  conversation: Conversation | undefined;
  onBack: () => void;
  onManageLabels: () => void;
}) {
  const t = useT();
  const { org } = useProjectContext();
  const studio = useStudioTools();
  const [{ language }] = usePreferences();
  const conversation =
    useConversation(connection.id, conversationId, fromList).data ?? fromList;
  const notReceivingSince = conversation?.not_receiving_since;
  // Until asked for, the panel shows where there is room beside the messages.
  const [panel, setPanel] = useState<boolean | null>(null);
  // The thread open beside the messages, by its id; it takes the panel's place.
  const [openThread, setOpenThread] = useState<string | null>(null);

  const messages = useInfiniteQuery({
    queryKey: KEYS.channelsMessages(org.id, connection.id, conversationId),
    queryFn: ({ pageParam }) =>
      studio.call("CHANNELS_MESSAGE_LIST", {
        connection_id: connection.id,
        conversation_id: conversationId,
        before: pageParam,
        limit: 100,
      }),
    initialPageParam: undefined as string | undefined,
    getNextPageParam: (last) => last.next_before ?? undefined,
  });
  const rows = messages.data?.pages.flatMap((p) => p.messages) ?? [];
  // Why the source couldn't be read live (a deco.chat room its reader isn't
  // in): what is shown is only what Studio stored.
  const notice = messages.data?.pages[0]?.notice;
  const skin = skinOf(connection.source);
  const title = conversationTitle(conversation, conversationId);
  const openLink = (url: string) => window.open(url, "_blank", "noopener");
  const fileUrl = (path: string) => homeFileUrl(org.slug, path);
  const chat = THREADED.has(skin)
    ? threadedChat(rows, t, fileUrl)
    : { messages: toChat(rows, t, fileUrl), threads: null };
  const thread = openThread ? chat.threads?.get(openThread) : undefined;

  return (
    <>
      <header className="flex h-14 shrink-0 items-center gap-3 border-b px-3">
        <Button
          variant="ghost"
          size="icon-sm"
          aria-label={t("channels.back")}
          className="text-muted-foreground @2xl:hidden"
          onClick={onBack}
        >
          <ChevronLeft size={16} />
        </Button>
        <Avatar
          url={conversationPhoto(conversation, org.slug)}
          fallback={title}
          shape={squareFaces(connection.source) ? "square" : "circle"}
          size="md"
        />
        <div className="min-w-0 flex-1">
          <div className="truncate text-sm font-semibold text-foreground">
            {title}
          </div>
          <div className="text-meta truncate">
            {[
              channelName(connection.source),
              conversation?.kind !== "unknown" ? conversation?.kind : null,
            ]
              .filter(Boolean)
              .join(" · ")}
          </div>
        </div>
        {conversation && !connection.virtual && (
          <SharingSummary
            conversation={conversation}
            onOpen={() => setPanel(panel === null ? true : !panel)}
          />
        )}
      </header>
      {notReceivingSince && (
        <Notice>
          {t("channels.notReceivingSince", {
            time: formatRelativeTime(new Date(notReceivingSince), language),
          })}
        </Notice>
      )}
      {notice && <Notice>{notice}</Notice>}
      <div className="relative flex min-h-0 flex-1">
        <div className="flex min-h-0 min-w-0 flex-1 flex-col-reverse overflow-y-auto">
          <div className="flex flex-1 flex-col *:flex-1">
            {messages.isPending ? (
              <div className="space-y-3 p-4">
                {["a", "b", "c", "d", "e"].map((k, i) => (
                  <Skeleton
                    key={k}
                    className="h-10"
                    style={{ width: `${[45, 60, 35, 55, 40][i]}%` }}
                  />
                ))}
              </div>
            ) : messages.isError ? (
              <div className="flex flex-col items-center justify-center gap-3 p-8 text-center">
                <p className="text-sm text-destructive">
                  {messages.error.message}
                </p>
                <Button
                  size="sm"
                  variant="outline"
                  onClick={() => void messages.refetch()}
                >
                  {t("channels.retry")}
                </Button>
              </div>
            ) : rows.length === 0 ? (
              <p className="flex items-center justify-center p-8 text-sm text-muted-foreground">
                {t("channels.noMessages")}
              </p>
            ) : (
              <ChatView
                skin={skin}
                messages={chat.messages}
                onThread={
                  chat.threads
                    ? (m) => setOpenThread(m.thread?.id ?? null)
                    : undefined
                }
                onOpen={openLink}
                renderText={
                  skin === "transcript"
                    ? undefined
                    : (m) => (
                        <ChatText
                          text={m.text ?? ""}
                          open={openLink}
                          markdown={
                            skin === "jira" || skin === "chat" || undefined
                          }
                          handles={skin === "chat" || undefined}
                        />
                      )
                }
                header={
                  messages.hasNextPage ? (
                    <div className="py-2 text-center">
                      <Button
                        size="sm"
                        variant="secondary"
                        disabled={messages.isFetchingNextPage}
                        onClick={() => void messages.fetchNextPage()}
                      >
                        {t("channels.loadOlder")}
                      </Button>
                    </div>
                  ) : null
                }
              />
            )}
          </div>
        </div>
        {openThread ? (
          <ThreadPanel
            key={openThread}
            connectionId={connection.id}
            conversationId={conversationId}
            threadId={openThread}
            skin={skin}
            loaded={
              thread
                ? [...(thread.root ? [thread.root] : []), ...thread.replies]
                : []
            }
            onClose={() => setOpenThread(null)}
            onOpenLink={openLink}
            className={
              // Narrow, it lies over the messages; wide, beside them.
              "absolute inset-y-0 right-0 z-10 w-full max-w-md @4xl:static @4xl:w-96 @4xl:shrink-0"
            }
          />
        ) : (
          conversation &&
          !connection.virtual &&
          panel !== false && (
            <ConversationSharing
              connectionId={connection.id}
              conversation={conversation}
              onClose={() => setPanel(false)}
              onManageLabels={onManageLabels}
              className={cn(
                // Narrow, it lies over the messages; wide, beside them.
                "absolute inset-y-0 right-0 z-10 w-full max-w-xs @5xl:static @5xl:w-72 @5xl:shrink-0",
                panel === null && "hidden @5xl:flex",
              )}
            />
          )
        )}
      </div>
    </>
  );
}
