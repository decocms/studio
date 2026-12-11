import { cn } from "@decocms/ui/lib/utils.ts";
import {
  MessageTextSquare01,
  RefreshCw01,
  Stars01,
  Tool02,
} from "@untitledui/icons";
import type { ToolUIPart } from "ai";
import { type ReactNode, Suspense, useState } from "react";
import { useT } from "@/i18n/use-t.ts";
import { ToolCallShell } from "./parts/tool-call-part/common.tsx";
import type { ChatMessage } from "../types.ts";
import { MessageStatsBar } from "../usage-stats.tsx";
import { MessageTextPart } from "./parts/text-part.tsx";
import { MessageTimestamp } from "./timestamp.tsx";
import { createdTaskOf, TaskCreatedCard } from "./parts/task-created-card.tsx";
import {
  type ReasoningPart,
  GeneratingFooter,
  ThinkingState,
  ThoughtSummary,
} from "./thinking-indicator.tsx";
import {
  GenericToolCallPart,
  GenerateImagePart,
  ImageGrid,
  screenshotImageUrl,
  WebSearchPart,
  ProposePlanPart,
  SubtaskPart,
  SubtaskPartFallback,
  UserAskPart,
  SuggestTaskPart,
  AgentCreatePart,
  AgentListPart,
  ConnectionListPart,
} from "./parts/tool-call-part/index.ts";
import { NextActionChip } from "./next-action-chip.tsx";
import { LiveMessage, LiveMessagePart } from "./live-message.tsx";
import { LIVE_MESSAGE_PART, useLiveMessages } from "../live-messages.ts";
import { ThreadHtmlPreviews } from "./thread-html-previews.tsx";
import { MessageProducedFiles } from "./thread-outputs.tsx";
import {
  type DataParts,
  type RenderItem,
  useFilterParts,
} from "./use-filter-parts.ts";
import { addUsage, emptyUsageStats } from "@/sdk";
import { useOptionalChatStream, useOptionalChatTask } from "../context.tsx";
import { toEpochMs } from "../../../lib/format-time.ts";

type MessagePart = ChatMessage["parts"][number];

/** Minimum number of tool-call items required before collapsing kicks in. */
const COLLAPSE_THRESHOLD = 3;

/**
 * Categorise render items into "collapsible" (tool calls, reasoning) and
 * "tail" (final text parts that stay visible).  The tail is every item
 * from the *last* text part onward.
 */
function splitCollapsible(
  renderOrder: RenderItem[],
  parts: ChatMessage["parts"],
): { collapsed: RenderItem[]; tail: RenderItem[] } {
  // Find the last text-part index in renderOrder
  let lastTextIdx = -1;
  for (let i = renderOrder.length - 1; i >= 0; i--) {
    const item = renderOrder[i]!;
    if (item.kind === "part" && parts[item.index]?.type === "text") {
      lastTextIdx = i;
      break;
    }
  }
  if (lastTextIdx === -1) {
    // No text parts at all – don't collapse
    return { collapsed: [], tail: renderOrder };
  }
  // A message the user sent mid-run stays in view, with what the agent did
  // after reading it.
  const lastLiveIdx = renderOrder.findLastIndex(
    (item) =>
      item.kind === "part" && parts[item.index]?.type === LIVE_MESSAGE_PART,
  );
  const boundary =
    lastLiveIdx !== -1 && lastLiveIdx < lastTextIdx ? lastLiveIdx : lastTextIdx;
  return {
    collapsed: renderOrder.slice(0, boundary),
    tail: renderOrder.slice(boundary),
  };
}

/**
 * Whether a render item is part of the answer itself, as opposed to a live
 * message shown inside it. Only the answer's last part carries the usage stats.
 */
function isVisiblePartItem(
  item: RenderItem,
  parts: ChatMessage["parts"],
): boolean {
  return item.kind === "part" && parts[item.index]?.type !== LIVE_MESSAGE_PART;
}

/** Count tool calls and messages in a set of render items. */
function collapsedCounts(
  items: RenderItem[],
  parts: ChatMessage["parts"],
): { toolCalls: number; messages: number } {
  let toolCalls = 0;
  let messages = 0;
  for (const item of items) {
    if (item.kind === "reasoning-group") {
      messages++;
    } else {
      const type = parts[item.index]?.type;
      if (type === "text") {
        messages++;
      } else if (
        (type === "dynamic-tool" || type?.startsWith("tool-")) &&
        type !== "tool-todo_write" &&
        type !== "tool-update_interests"
      ) {
        toolCalls++;
      }
    }
  }
  return { toolCalls, messages };
}

function CollapsedSectionTitle({
  toolCalls,
  messages,
}: {
  toolCalls: number;
  messages: number;
}) {
  const t = useT();
  return (
    <span className="flex items-center gap-1.5 text-muted-foreground">
      {toolCalls > 0 && (
        <>
          <Tool02 className="size-3.5 shrink-0" />
          <span>
            {t("chat.assistant.toolCallPlural", { count: toolCalls })}
            {messages > 0 ? "," : ""}
          </span>
        </>
      )}
      {messages > 0 && (
        <>
          <MessageTextSquare01 className="size-3.5 shrink-0" />
          <span>{t("chat.assistant.messagePlural", { count: messages })}</span>
        </>
      )}
    </span>
  );
}

function CollapsedSection({
  items,
  message,
  reasoningGroups,
  isReasoningActive,
  totalDuration,
  dataParts,
  isLoading,
  isLast,
}: {
  items: RenderItem[];
  message: ChatMessage;
  reasoningGroups: { parts: ReasoningPart[]; startIndex: number }[];
  isReasoningActive: boolean;
  totalDuration: number | null;
  dataParts: DataParts;
  isLoading: boolean;
  isLast: boolean;
}) {
  const { toolCalls, messages } = collapsedCounts(items, message.parts);

  if (toolCalls === 0 && messages === 0) return null;

  return (
    <ToolCallShell
      icon={null}
      alwaysChevron
      title={
        <CollapsedSectionTitle toolCalls={toolCalls} messages={messages} />
      }
      state="idle"
    >
      <div className="flex flex-col gap-3 sm:gap-2 pt-1">
        {items.map((item, idx) =>
          renderItem({
            item,
            renderIndex: idx,
            message,
            reasoningGroups,
            isReasoningActive,
            totalDuration,
            dataParts,
            isLoading,
            isLast,
            isLastVisiblePart: false,
          }),
        )}
      </div>
    </ToolCallShell>
  );
}

interface MessageAssistantProps {
  message: ChatMessage | null;
  /**
   * Top-level `created_at` of the user message that opened this turn. Used as
   * the anchor for the live elapsed-time chronometer so the value is stable
   * across page reload, thread switch, and SSE resume (the user row is
   * inserted once and never re-stamped). Null when there's no preceding user
   * message in the pair (assistant-initiated welcomes, async-research stubs),
   * in which case the chronometer falls back to `Date.now()` at mount.
   */
  turnStartedAt?: string | Date | null;
  status?: "streaming" | "submitted" | "ready" | "error";
  className?: string;
  isLast: boolean;
}

interface MessagePartProps {
  part: MessagePart;
  id: string;
  usageStats?: ReactNode;
  dataParts: DataParts;
  isLoading?: boolean;
  isLastMessage?: boolean;
}

/** Shared render function for a single RenderItem. */
function renderItem({
  item,
  renderIndex,
  message,
  reasoningGroups,
  isReasoningActive,
  totalDuration,
  dataParts,
  isLoading,
  isLast,
  isLastVisiblePart,
  renderOrder,
}: {
  item: RenderItem;
  renderIndex: number;
  message: ChatMessage;
  reasoningGroups: { parts: ReasoningPart[]; startIndex: number }[];
  isReasoningActive: boolean;
  totalDuration: number | null;
  dataParts: DataParts;
  isLoading: boolean;
  isLast: boolean;
  isLastVisiblePart: boolean;
  renderOrder?: RenderItem[];
}): ReactNode {
  if (item.kind === "reasoning-group") {
    const { group } = item;
    const isLastGroup = group === reasoningGroups[reasoningGroups.length - 1];
    const isGroupStreaming = isReasoningActive && isLastGroup;
    const hasText = group.parts.some((p) => p.text?.trim());
    if (!hasText && !isGroupStreaming) {
      return null;
    }
    const groupDuration = reasoningGroups.length === 1 ? totalDuration : null;
    return (
      <ThoughtSummary
        key={`${message.id}-reasoning-${group.startIndex}`}
        duration={groupDuration}
        parts={group.parts}
        isStreaming={isGroupStreaming}
      />
    );
  }

  const part = message.parts[item.index]!;
  const shouldShowUsage =
    isLastVisiblePart ||
    (renderOrder
      ? renderOrder.findLastIndex((r) =>
          isVisiblePartItem(r, message.parts),
        ) === renderIndex
      : false);
  const usage = shouldShowUsage
    ? addUsage(emptyUsageStats(), message.metadata?.usage)
    : null;

  return (
    <MessagePart
      key={`${message.id}-${item.index}`}
      part={part}
      id={message.id}
      usageStats={
        shouldShowUsage && (
          <MessageStatsBar
            usage={usage}
            duration={totalDuration}
            timestamp={!isLoading && <MessageTimestamp message={message} />}
          />
        )
      }
      dataParts={dataParts}
      isLoading={isLoading}
      isLastMessage={isLast}
    />
  );
}

function MessagePart({
  part,
  id,
  usageStats,
  dataParts,
  isLoading,
  isLastMessage,
}: MessagePartProps) {
  const getMeta = (toolCallId: string) =>
    dataParts.toolMetadata.get(toolCallId);
  const getSubtaskMeta = (toolCallId: string) =>
    dataParts.toolSubtaskMetadata.get(toolCallId);

  switch (part.type) {
    case "dynamic-tool":
      return (
        <GenericToolCallPart
          part={part}
          annotations={getMeta(part.toolCallId)?.annotations}
          latency={getMeta(part.toolCallId)?.latencySeconds}
          outputBytes={getMeta(part.toolCallId)?.outputBytes}
          isLastMessage={isLastMessage}
          toolMeta={getMeta(part.toolCallId)?._meta}
        />
      );
    case "tool-todo_write":
      return null;
    case "tool-update_interests":
      return null;
    case "tool-user_ask":
      return (
        <UserAskPart
          part={part}
          latency={getMeta(part.toolCallId)?.latencySeconds}
        />
      );
    case "tool-suggest_task":
      return <SuggestTaskPart part={part} />;
    case "tool-propose_plan":
      return <ProposePlanPart part={part} />;
    case "tool-generate_image":
      return (
        <GenerateImagePart
          part={part}
          latency={getMeta(part.toolCallId)?.latencySeconds}
        />
      );
    case "tool-web_search":
    case "tool-deep_research":
      return (
        <WebSearchPart
          part={part}
          latency={getMeta(part.toolCallId)?.latencySeconds}
          streamingText={dataParts.webSearchStreaming.get(part.toolCallId)}
        />
      );
    case "tool-subtask": {
      const subtaskProps = {
        part,
        subtaskMeta: getSubtaskMeta(part.toolCallId),
        annotations: getMeta(part.toolCallId)?.annotations,
        latency: getMeta(part.toolCallId)?.latencySeconds,
      };
      return (
        <Suspense fallback={<SubtaskPartFallback {...subtaskProps} />}>
          <SubtaskPart {...subtaskProps} />
        </Suspense>
      );
    }
    case "text":
      return (
        <MessageTextPart
          id={id}
          part={part}
          extraActions={usageStats}
          copyable
          alwaysShowActions={!!usageStats && !isLoading}
          animate={isLoading && isLastMessage}
          permissionRequestCards
        />
      );
    case "reasoning":
      return null;
    case "step-start":
    case "file":
    case "source-url":
    case "source-document":
      return null;
    case "data-tool-metadata":
    case "data-tool-subtask-metadata":
    case "data-generate-image":
    case "data-web-search":
      return null;
    default: {
      const fallback = part as ToolUIPart;
      if (fallback.type === "tool-COLLECTION_VIRTUAL_MCP_CREATE") {
        return (
          <AgentCreatePart
            part={fallback}
            latency={getMeta(fallback.toolCallId)?.latencySeconds}
          />
        );
      }
      if (fallback.type === "tool-TASK_BOARD_ITEM_CREATE") {
        const createdTask = createdTaskOf(fallback);
        if (createdTask) return <TaskCreatedCard task={createdTask} />;
      }
      if (fallback.type === "tool-COLLECTION_VIRTUAL_MCP_LIST") {
        return (
          <AgentListPart
            part={fallback}
            latency={getMeta(fallback.toolCallId)?.latencySeconds}
          />
        );
      }
      if (fallback.type === "tool-COLLECTION_CONNECTIONS_LIST") {
        return (
          <ConnectionListPart
            part={fallback}
            latency={getMeta(fallback.toolCallId)?.latencySeconds}
          />
        );
      }
      if (fallback.type.startsWith("tool-")) {
        const toolPart = fallback as ToolUIPart;
        const meta = dataParts.toolMetadata.get(toolPart.toolCallId);
        const screenshot = fallback.type.endsWith("__get_screenshot")
          ? screenshotImageUrl(toolPart.output)
          : null;
        const card = (
          <GenericToolCallPart
            part={fallback}
            annotations={meta?.annotations}
            latency={meta?.latencySeconds}
            outputBytes={meta?.outputBytes}
            isLastMessage={isLastMessage}
            toolMeta={meta?._meta}
          />
        );
        if (!screenshot) return card;
        return (
          <div className="flex flex-col gap-2">
            {card}
            <ImageGrid srcs={[screenshot]} alt={toolPart.type.slice(5)} />
          </div>
        );
      }
      if ((part as { type: string }).type === LIVE_MESSAGE_PART) {
        return <LiveMessagePart part={part} />;
      }
      if (fallback.type.startsWith("data-")) {
        return null;
      }
      // A server rollout can emit a part type this client build predates — skip it, not crash the panel.
      console.warn(`[chat] unknown message part type: ${fallback.type}`);
      return null;
    }
  }
}

/** A content-less turn's state, with the live messages sent to it below. */
function WithPendingLiveMessages({
  pending,
  children,
}: {
  pending: ReactNode[] | null;
  children: ReactNode;
}) {
  if (!pending || pending.length === 0) return children;
  return (
    <div className="flex flex-col gap-3 sm:gap-2">
      {children}
      {pending}
    </div>
  );
}

function EmptyAssistantState({
  isRunInProgress,
}: {
  isRunInProgress: boolean;
}) {
  const t = useT();
  if (isRunInProgress) {
    return (
      <div className="flex items-center gap-1.5 py-2 opacity-60">
        <span className="flex items-center gap-1.5">
          <Stars01
            className="text-muted-foreground shrink-0 animate-pulse"
            size={14}
          />
          <span className="text-sm text-muted-foreground shimmer">
            {t("chat.assistant.resumingTask")}
          </span>
        </span>
      </div>
    );
  }

  return (
    <div className="text-sm text-muted-foreground/60 py-2">
      {t("chat.assistant.noResponseGenerated")}
    </div>
  );
}

function Container({
  className,
  children,
}: {
  className?: string;
  children: ReactNode;
}) {
  return (
    <div
      className={cn(
        "w-full min-w-0 group relative flex items-start gap-4 px-4 z-20 text-foreground flex-row",
        className,
      )}
    >
      <div className="flex flex-col min-w-0 w-full items-start">
        <div className="w-full min-w-0 not-only:rounded-2xl text-sm wrap-break-word overflow-wrap-anywhere bg-transparent">
          {children}
        </div>
      </div>
    </div>
  );
}

export function MessageAssistant({
  message,
  turnStartedAt,
  status,
  className,
  isLast = false,
}: MessageAssistantProps) {
  const t = useT();
  const { isRunInProgress = false } = useOptionalChatStream() ?? {};
  const taskId = useOptionalChatTask()?.taskId ?? null;
  const isStreaming = status === "streaming";
  const isSubmitted = status === "submitted";
  const isLoading = isStreaming || isSubmitted;

  // Track when this turn started for the live elapsed-time chronometer.
  //
  // Anchor on the user message's top-level `created_at` (passed in via
  // `turnStartedAt` from MessagePair). This timestamp is set once when the
  // user row is inserted on the server and never re-stamped, so it survives
  // page reload, thread switch, and SSE resume cleanly — the chronometer
  // resumes counting from the real turn-start instead of restarting on
  // remount. It's also the most semantically meaningful anchor: the chron
  // shows how long the user has been waiting since *they* submitted.
  //
  // Client fallback (`Date.now()`) covers two cases:
  //   1. The brief optimistic-submit window where the user row exists locally
  //      but the server hasn't yet inserted it (no top-level `created_at`).
  //   2. Assistant-only pairs (welcomes, async-research stubs) where there's
  //      no preceding user message at all.
  const turnEpochMs = toEpochMs(turnStartedAt);
  const [clientFallbackStartedAt, setClientFallbackStartedAt] = useState<
    number | null
  >(() => (isLoading ? Date.now() : null));
  const [prevIsLoading, setPrevIsLoading] = useState(isLoading);
  if (prevIsLoading !== isLoading) {
    setPrevIsLoading(isLoading);
    setClientFallbackStartedAt(() => (isLoading ? Date.now() : null));
  }
  const startedAt = turnEpochMs ?? clientFallbackStartedAt;

  // Use hook to extract reasoning groups, build render order, and data parts
  const { reasoningGroups, renderOrder, dataParts } = useFilterParts(message);
  const hasVisibleContent = message !== null && renderOrder.length > 0;

  // Reasoning is actively streaming only when the last part in the array
  // is a reasoning part (the model is currently inside a thinking block).
  const lastMessagePart =
    message && message.parts.length > 0
      ? message.parts[message.parts.length - 1]
      : null;
  const isReasoningActive =
    isStreaming && lastMessagePart?.type === "reasoning";

  const reasoningStartAt = message?.metadata?.reasoning_start_at
    ? new Date(message.metadata.reasoning_start_at)
    : null;
  const reasoningEndAt = message?.metadata?.reasoning_end_at
    ? new Date(message.metadata.reasoning_end_at)
    : new Date();

  const totalDuration =
    reasoningStartAt !== null
      ? reasoningEndAt.getTime() - reasoningStartAt.getTime()
      : null;

  // Determine whether to collapse intermediate parts.
  // Only collapse when not streaming and there are enough tool calls.
  // For the last message, also require the turn not to be paused on a
  // pending tool call (awaiting approval / user_ask / propose_plan / still
  // executing) — collapsing now would hide work about to grow further.
  // Derived from the message's parts rather than the session-scoped
  // `finishReason`, so server-loaded threads collapse too.
  const isTerminallyDone =
    !isLast ||
    !message ||
    !message.parts.some((part) => {
      const type = part.type;
      if (type !== "dynamic-tool" && !type?.startsWith("tool-")) return false;
      const state = (part as { state?: string }).state;
      return (
        state === "input-streaming" ||
        state === "input-available" ||
        state === "approval-requested"
      );
    });
  const shouldCollapse =
    !isLoading &&
    hasVisibleContent &&
    isTerminallyDone &&
    (() => {
      let toolCallCount = 0;
      for (const item of renderOrder) {
        if (item.kind === "part") {
          const type = message!.parts[item.index]?.type;
          if (type === "dynamic-tool" || type?.startsWith("tool-")) {
            toolCallCount++;
          }
        }
      }
      return toolCallCount >= COLLAPSE_THRESHOLD;
    })();

  const { collapsed, tail } = shouldCollapse
    ? splitCollapsible(renderOrder, message!.parts)
    : { collapsed: [] as RenderItem[], tail: renderOrder };
  const lastVisible = tail.findLast((r) =>
    message ? isVisiblePartItem(r, message.parts) : false,
  );
  const endsInText =
    !!message &&
    lastVisible?.kind === "part" &&
    message.parts[lastVisible.index]?.type === "text";

  // Sent to this run and not read yet: under what it has produced so far.
  const { pending } = useLiveMessages();
  const pendingLiveMessages = isLast
    ? pending.map((live) => (
        <LiveMessage key={live.id} message={live} pending />
      ))
    : null;

  return (
    <Container className={className}>
      {hasVisibleContent ? (
        <div className="flex flex-col gap-3 sm:gap-2">
          {message!.metadata?.resumedFromBackground && (
            <div className="flex items-center gap-1.5 text-xs text-muted-foreground/60 select-none">
              <RefreshCw01 className="size-3 shrink-0" />
              <span>{t("chat.assistant.resumedBackgroundTask")}</span>
            </div>
          )}
          {collapsed.length > 0 && (
            <CollapsedSection
              items={collapsed}
              message={message!}
              reasoningGroups={reasoningGroups}
              isReasoningActive={isReasoningActive}
              totalDuration={totalDuration}
              dataParts={dataParts}
              isLoading={isLoading}
              isLast={isLast}
            />
          )}
          {tail.map((item, idx) => {
            const globalIndex = collapsed.length + idx;
            const isLastPart =
              tail.findLastIndex((r) =>
                isVisiblePartItem(r, message!.parts),
              ) === idx;
            return renderItem({
              item,
              renderIndex: globalIndex,
              message: message!,
              reasoningGroups,
              isReasoningActive,
              totalDuration,
              dataParts,
              isLoading,
              isLast,
              isLastVisiblePart: isLastPart,
              renderOrder,
            });
          })}
          {taskId && (
            <MessageProducedFiles threadId={taskId} message={message!} />
          )}
          {pendingLiveMessages}
          {/* A background run streams to the server, not this connection, so `isLoading` alone misses it. */}
          {isLast && (isLoading || isRunInProgress) && startedAt !== null && (
            <GeneratingFooter startedAt={startedAt} />
          )}
          {isLast && !isLoading && taskId && (
            <>
              <ThreadHtmlPreviews />
              {isTerminallyDone && <NextActionChip />}
            </>
          )}
          {/* A reply ending in text shows its time beside the cost instead. */}
          {!isLoading && !endsInText && <MessageTimestamp message={message!} />}
        </div>
      ) : (
        <WithPendingLiveMessages pending={pendingLiveMessages}>
          {isLoading ? (
            <ThinkingState startedAt={startedAt} />
          ) : (
            <EmptyAssistantState isRunInProgress={isLast && isRunInProgress} />
          )}
        </WithPendingLiveMessages>
      )}
    </Container>
  );
}
