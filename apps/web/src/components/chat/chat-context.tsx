/**
 * Chat Provider — split architecture with Suspense boundary support.
 *
 * TaskProvider (outer)
 *   Contexts: ChatTaskContext, ChatPrefsContext
 *   Owns: task list, navigation, preferences, transport, pending messages
 *
 * ChatStreamHost (inner)
 *   Context: ChatStreamContext
 *   Renders a keyed stream source (ActiveTaskStreamSource or
 *   ThreadlessStreamSource) that owns the per-task streaming state and
 *   publishes it to the host.
 *
 * The source is a sibling of the host's children rather than their parent, so
 * switching threads replaces the source without remounting the panels below.
 */

import {
  createContext,
  useContext,
  useEffect,
  useRef,
  useState,
  useSyncExternalStore,
  type PropsWithChildren,
} from "react";
import { createKeyedContext } from "@/lib/keyed-context";
import { useNavigate, useSearch } from "@tanstack/react-router";
import { usePanelNavigate } from "@/layouts/main-panel-tabs/use-panel-navigate";
import { useQueryClient } from "@tanstack/react-query";
import type { ThreadRuntime } from "@decocms/shared/thread/session-runtime";
import type { VoiceTranscript } from "@decocms/shared/voice";
import {
  AUTOSEND_QUERY_VALUE,
  claimStoredAutosend,
  clearStoredAutosend,
  writeStoredAutosend,
} from "@/lib/autosend";
import { clearThreadIntent, writeThreadIntent } from "@/lib/thread-intent";
import {
  branchUserLabel,
  isBlogDraftBranch,
} from "@decocms/shared/branch-name";
import { blogThreadDefaults } from "@/lib/draft-kind";
import { useViewDraftKind } from "@/hooks/use-view-draft-kind";
import {
  getOrOpenStream,
  type ConnStatus,
  type RequestOptions,
  type Store,
  type SubmitAction,
  type ThreadObserver,
} from "./store/thread-connection";
import { deriveTerminalThreadStatus } from "./store/thread-status";
import { resolveSubmitSettings } from "./resolve-submit-settings";
import { shouldBlockHostedRuntime } from "./hosted-runtime-guard";
import {
  getCostFromUsage,
  isDeepResearchModel,
  isQuickSearchModel,
  SELF_MCP_ALIAS_ID,
  useMCPClient,
  useProjectContext,
  useVirtualMCPNonBlocking,
  useVirtualMCPsNonBlocking,
} from "@/sdk";
import {
  bumpUsageOptimistically,
  useFeature,
  useFeaturesSettled,
} from "@/hooks/use-entitlements";
import { toast } from "sonner";
import { useT } from "@/i18n/use-t";

import {
  useHostedAiProviderKeys,
  useAiProviderModels,
  type AiProviderModel,
} from "../../hooks/collections/use-ai-providers";
import { useContext as useContextHook } from "../../hooks/use-context";
import { savedStoreGoal } from "@/components/plan/saved-store-goal";
import {
  usePreferences,
  readToolApprovalLevel,
} from "../../hooks/use-preferences";
import { useInvalidateCollectionsOnToolCall } from "../../hooks/use-invalidate-collections-on-tool-call";
import { useDecopilotEvents } from "../../hooks/use-decopilot-events";
import { useTaskReadState } from "../../hooks/use-task-read-state";
import { authClient } from "../../lib/auth-client";
import { track } from "../../lib/posthog-client";
import { lastPreviewPageKey } from "../sandbox/preview/last-preview-page";
import {
  PreviewNavigateInputSchema,
  requestPreviewNavigate,
} from "../sandbox/preview/preview-navigate-request";

// Module-level set so a given chat fires `chat_opened` at most once per page
// session per thread_id. Prevents duplicates from re-renders while still
// re-firing when the user switches tasks.
const openedChats = new Set<string>();

/** Cap on distinct threads tracked for the chat_opened dedup, so a long-lived
 *  tab that visits many threads over a session doesn't grow this set without
 *  bound. Evicting the oldest-tracked thread risks one duplicate analytics
 *  event for it much later — an acceptable trade-off for bounded memory. */
const MAX_OPENED_CHATS = 500;

/** Returns true the first time a given taskId is seen (or re-seen after
 *  eviction) in this page session — the caller should fire `chat_opened`. */
export function markChatOpened(taskId: string): boolean {
  if (openedChats.has(taskId)) return false;
  if (openedChats.size >= MAX_OPENED_CHATS) {
    const oldest = openedChats.values().next().value;
    if (oldest !== undefined) openedChats.delete(oldest);
  }
  openedChats.add(taskId);
  return true;
}

/** Threads with a sendMessage currently in flight — a synchronous latch so a
 * rapid double-Enter can't double-submit/double-queue the same draft (the
 * composer intentionally never disables; state-based guards re-render too
 * late to stop the second keypress). */
const sendInFlight = new Set<string>();

/** Subscribe a React component to a connection Store via useSyncExternalStore. */
function useStore<T>(store: Store<T>): T {
  return useSyncExternalStore(store.subscribe, store.get, store.get);
}

/** Map the conn's discriminated `ConnStatus` onto the public string status.
 *  "loading" is collapsed to "ready" — bootstrap is short and the UI treats
 *  pre-snapshot the same as ready-but-empty. */
function statusToString(s: ConnStatus): ChatStreamContextValue["status"] {
  if (s.kind === "loading") return "ready";
  return s.kind;
}

import {
  useChatNavigation,
  type NavigateToTaskOptions,
} from "./hooks/use-chat-navigation";
import {
  useOrgFlag,
  useSandboxOnlyChats,
} from "@/hooks/use-organization-settings";
import { useThreadActions, useThreadManager } from "./store/hooks";
import { useNewChatHarness } from "./use-new-chat-harness";
import { derivePartsFromTiptapDoc } from "./derive-parts";
import { isPayloadTooLargeError } from "./chat-post-error";
import {
  exceedsMessageBodyLimit,
  MAX_ATTACHMENTS_MB,
  stripFileDataFromTiptapDoc,
} from "./message-size";
import type { VirtualMCPInfo } from "./select-virtual-mcp";
import type { ChatMessage, ChatMode, Metadata } from "./types";
import type { Task } from "./task/types";
import type { SendMessageParams, SetAppContextParams } from "./store/types";
import type { RunStatusStage } from "./run-status";
import { useLocalStorage } from "../../hooks/use-local-storage";
import { LOCALSTORAGE_KEYS } from "../../lib/localstorage-keys";
import { KEYS } from "../../lib/query-keys";
import {
  clearQueueDirty,
  dropPendingBody,
  enqueueMessage,
  isQueueDirty,
  markQueueDirty,
  messageQueueStore,
  refreshMessageQueue,
  removeMessage,
  stashPendingBody,
  takePendingBody,
} from "./message-queue-store";
import { textFromParts } from "./queue-items";
import { withLiveRunId } from "./live-messages";
import { useMessageQueueActions } from "./use-message-queue";
import {
  formatCaseTabId,
  formatDeckTabId,
} from "@/layouts/main-panel-tabs/tab-id";
import { businessCaseQueryKey } from "@/components/plan/business-case/use-business-case";
import { useEffectiveSimpleMode } from "../../hooks/use-user-model-preferences";
import {
  chosenChatTier,
  findModel,
  pickFallbackChatModel,
  resolveActiveTier,
  type ModelRef,
  type SimpleTier,
} from "./resolve-chat-model";

// ============================================================================
// Context Types
// ============================================================================

export interface ChatStreamContextValue {
  sendVoiceMessage?: (
    messageId: string,
    text: string,
    transcript?: VoiceTranscript,
  ) => Promise<boolean>;
  voiceContext?: string;
  /** Settles once the thread's first page of messages has loaded or failed.
   *  Whatever renders the conversation suspends on it with `use()`; the
   *  provider does not, because it wraps the whole chat layout and its
   *  suspension would blank both panels on every thread switch. */
  ready: Promise<void>;
  messages: ChatMessage[];
  status: "ready" | "submitted" | "streaming" | "error";
  sendMessage: (
    params: SendMessageParams | Metadata["tiptapDoc"],
  ) => Promise<void>;
  /** Edit a QUEUED (not-yet-running) message: cancel its gate workflow and
   *  re-POST the edited text as a fresh message (re-enqueues at the queue
   *  tail — see the implementation). Resolves true when the edited message
   *  was dispatched OK; false on ANY failure (latch drop, cancel failure,
   *  failed re-POST) — callers must keep the user's draft alive on false.
   *  Every failure path surfaces its own toast. */
  editQueuedMessage: (messageId: string, text: string) => Promise<boolean>;
  stop: () => void;
  /** Single mutator entry point — new user message, tool output, or approval
   *  response. Patches local messages, clears finishReason, POSTs to /messages.
   *  Throws if a toolOutput / approval target isn't found in current messages. */
  submit: (action: SubmitAction, opts: RequestOptions) => Promise<void>;
  /** Drop a message from the local body store. Used after a CONFIRMED cancel
   *  of a queued turn: a reload/refetch can preload the queued message's
   *  persisted row into the local store (render-hidden only while it stays
   *  queued) — cancelling would otherwise unhide it as a stale, forever-
   *  unanswered bubble. Removing an absent id is a no-op, so callers invoke
   *  it unconditionally after the server confirms the cancel. */
  removeLocalMessage: (messageId: string) => void;
  /** Synchronous probe for the module-level `sendInFlight` latch (same key
   *  `sendMessageInternal` latches on: this task's id). Lets callers that
   *  clear UI state right after firing `sendMessage` (e.g. the composer's
   *  draft) check FIRST whether that send will actually be accepted or
   *  silently dropped by the latch, so they don't destroy state for a send
   *  that never happened. */
  isSendInFlight: () => boolean;
  error: Error | null;
  clearError: () => void;
  finishReason: string | null;
  runStatusStage: RunStatusStage | null;
  clearFinishReason: () => void;
  isStreaming: boolean;
  isChatEmpty: boolean;
  isWaitingForApprovals: boolean;
  isRunInProgress: boolean;
  hasMoreOlder: boolean;
  isFetchingOlder: boolean;
  fetchOlderMessages: () => Promise<void>;
}

export interface ChatTaskContextValue {
  virtualMcpId: string;
  /** The thread the route names, or `null` on a route that names none. */
  taskId: string | null;
  /** `tabId` opens that view beside the thread. */
  openTask: (taskId: string, opts?: { tabId?: string }) => void;
  /** Creates a thread and navigates to it. `runtime: "sandbox"` starts a
   *  coding session; `branch` overrides the carried-over current branch. */
  createTask: (opts?: { runtime?: ThreadRuntime; branch?: string }) => string;
  /** `id` names the new thread when the message must mention it; `tabId`
   *  opens that view beside it instead of carrying the current one. */
  createTaskWithMessage: (params: {
    message: SendMessageParams;
    virtualMcpId?: string;
    id?: string;
    tabId?: string;
  }) => Promise<boolean>;
  activeTask: Task | null;
  /** True iff the thread row has captured a `harness_id` — i.e. the first
   *  message has been processed and the runtime is pinned for life. */
  isThreadLocked: boolean;
  /** Locked harness for the active thread (null when unlocked / no thread). */
  lockedHarness: string | null;
  /** Locked branch (null when unlocked or thread has no branch). */
  lockedBranch: string | null;
  /** thread.branch — alias of `lockedBranch`. Kept for call-site compatibility
   *  (e.g. `createTask` carry-over). Null until the user picks one or the
   *  server generates one on first send. */
  currentBranch: string | null;
  /** Persist pinned branch onto the thread (cache + server). */
  setCurrentTaskBranch: (branch: string | null) => void;
}

export interface ChatPrefsContextValue {
  selectedModel: AiProviderModel | null;
  setModel: (model: AiProviderModel) => void;
  credentialId: string | null;
  setCredentialId: (id: string | null) => void;
  allModelsConnections: ReturnType<typeof useHostedAiProviderKeys>;
  isModelsLoading: boolean;
  selectedVirtualMcp: VirtualMCPInfo | null;
  /** Selected image generation model (null = no image models available) */
  imageModel: AiProviderModel | null;
  setImageModel: (model: AiProviderModel | null) => void;
  /** Selected quick web search model (null = no web search models available) */
  webSearchModel: AiProviderModel | null;
  setWebSearchModel: (model: AiProviderModel | null) => void;
  /** Selected deep research model (null = no deep research models available) */
  deepResearchModel: AiProviderModel | null;
  setDeepResearchModel: (model: AiProviderModel | null) => void;
  /** Chat mode for the next send — plan, web-search, gen-image, or default */
  chatMode: ChatMode;
  setChatMode: (mode: ChatMode) => void;
  appContexts: Record<string, string>;
  setAppContext: (sourceId: string, params: SetAppContextParams) => void;
  clearAppContext: (sourceId: string) => void;
  tiptapDoc: Metadata["tiptapDoc"];
  setTiptapDoc: (doc: Metadata["tiptapDoc"]) => void;
  /** @deprecated Use tiptapDoc directly */
  tiptapDocRef: { current: Metadata["tiptapDoc"] };
  /** @deprecated No-op */
  resetInteraction: () => void;
  /** The currently selected tier in Simple Model Mode */
  simpleModeTier: SimpleTier;
  /** The tier a chat request carries: unset when the person picked none. */
  requestTier: SimpleTier | undefined;
  setSimpleModeTier: (tier: SimpleTier) => void;
}

/** `sendMessage` takes either shape; both providers normalize it through here. */
function toSendMessageParams(
  params: SendMessageParams | Metadata["tiptapDoc"],
): SendMessageParams {
  if (params && typeof params === "object" && "type" in params) {
    return { tiptapDoc: params as Metadata["tiptapDoc"] };
  }
  return params as SendMessageParams;
}

// ============================================================================
// Constants
// ============================================================================

const MAX_APP_CONTEXT_LENGTH = 10_000;
const MAX_APP_CONTEXT_SOURCES = 10;

/** Internal-only type for cross-provider communication */
interface TaskProviderInternals {
  user: { image?: string | null; name?: string } | null;
  contextPrompt: string;
  preferences: {
    toolApprovalLevel?: import("../../hooks/use-preferences").ToolApprovalLevel;
  };
  rawNavigateToTask: (taskId: string) => void;
}

// ============================================================================
// Contexts
// ============================================================================

const ChatStreamCtx = createContext<ChatStreamContextValue | null>(null);
const ChatTaskCtx = createContext<ChatTaskContextValue | null>(null);
const ChatPrefsCtx = createContext<ChatPrefsContextValue | null>(null);

/** Internal context for passing TaskProvider internals to ActiveTaskStreamSource */
const TaskInternalsCtx = createContext<TaskProviderInternals | null>(null);

/**
 * Installs a task value without a thread store. The account-less
 * `/site-editor` uses it: the editor surfaces read their project and branch
 * from here, and there is no chat to open threads in.
 */
export function ChatTaskValueProvider({
  value,
  children,
}: PropsWithChildren<{ value: ChatTaskContextValue }>) {
  return <ChatTaskCtx.Provider value={value}>{children}</ChatTaskCtx.Provider>;
}

/**
 * Blanks the stream and task contexts for a subtree.
 *
 * For rendering one thread's messages while a *different* thread is the live
 * one on screen — a task's linked run in a sheet over the board, say. The
 * message renderers reach for the ambient thread to decorate a message (its
 * produced files, its HTML previews, its next-action button); left alone they
 * would decorate the transcript with the wrong thread's, and the next-action
 * button would post into it. Reading them optionally is already the norm, so
 * `null` is a shape they all handle.
 *
 * Prefs are deliberately left alone: nothing on the read path routes on them,
 * and blanking them would break `useChatPrefs`'s throwing consumers.
 */
export function DetachedChatContext({ children }: PropsWithChildren) {
  return (
    <ChatStreamCtx.Provider value={null}>
      <ChatTaskCtx.Provider value={null}>{children}</ChatTaskCtx.Provider>
    </ChatStreamCtx.Provider>
  );
}

// ============================================================================
// ChatPrefsProvider — standalone-mountable prefs context
// ============================================================================

/**
 * Mounts the prefs context (model/agent/mode selection) without the rest
 * of the chat infrastructure. Use on routes that have a chat composer but
 * no active stream — currently `/$org/`. Localstorage-backed selections
 * (chat model, image model, deep research model, simple-mode tier) sync
 * automatically with any other mount of this provider via storage events.
 *
 * `virtualMcpId` is derived from the URL search param (`virtualmcpid`) with
 * a decopilot fallback, matching `useChatNavigation` — so the same
 * provider works on `/$org/` and `/$org/$taskId`.
 *
 * `ChatContextProvider` composes this provider, so routes that mount the
 * full chat context get the prefs context via the same code path. If a
 * parent layout has already mounted `ChatPrefsProvider`, the inner mount
 * shadows it — persistent state still syncs via localStorage; transient
 * state (chatMode, tiptapDoc, appContexts) is scoped to whichever mount
 * the consumer reads from.
 */
export function ChatPrefsProvider({ children }: PropsWithChildren) {
  const { locator } = useProjectContext();
  const { virtualMcpId: urlVirtualMcpId } = useChatNavigation();

  // Model selection (localStorage-backed) — image and deep research only;
  // chat model is always tier-driven.
  const [storedImageRef, setStoredImageRef] = useLocalStorage<ModelRef | null>(
    LOCALSTORAGE_KEYS.chatSelectedImageModel(locator),
    null,
  );
  const [storedWebSearchRef, setStoredWebSearchRef] =
    useLocalStorage<ModelRef | null>(
      LOCALSTORAGE_KEYS.chatSelectedWebSearchModel(locator),
      null,
    );
  const [storedDeepResearchRef, setStoredDeepResearchRef] =
    useLocalStorage<ModelRef | null>(
      LOCALSTORAGE_KEYS.chatSelectedDeepResearchModel(locator),
      null,
    );

  const [sessionCredentialId, setSessionCredentialId] = useState<string | null>(
    null,
  );

  const [chatMode, setChatMode] = useState<ChatMode>("default");

  // Simple Model Mode (org config with this user's chat-tier overrides layered on)
  const simpleMode = useEffectiveSimpleMode();
  const [storedTier, setStoredTier] = useLocalStorage<SimpleTier | null>(
    LOCALSTORAGE_KEYS.chatSimpleModeTier(locator),
    null,
  );
  // Same condition as `TierTrigger`: the picker renders only then.
  const modelChoice = useFeature("model_choice");
  const featuresSettled = useFeaturesSettled();
  const chosenTier = chosenChatTier(storedTier, modelChoice && featuresSettled);
  const activeTier = resolveActiveTier(chosenTier);

  // AI provider keys + models
  const keys = useHostedAiProviderKeys();
  const activeChatSlot = simpleMode.tiers[activeTier];
  const activeChatKeyId = keys.some((key) => key.id === activeChatSlot?.keyId)
    ? activeChatSlot?.keyId
    : undefined;
  const effectiveKeyId =
    sessionCredentialId && keys.some((k) => k.id === sessionCredentialId)
      ? sessionCredentialId
      : (activeChatKeyId ?? keys[0]?.id ?? null);
  const { models: allKeyModels, isLoading: isModelsQueryLoading } =
    useAiProviderModels(effectiveKeyId ?? undefined);

  const { models: simpleChatModels } = useAiProviderModels(activeChatKeyId);
  // Mirrors the server's `resolveDefaultChatTier`: Smart backs an unpicked default.
  const defaultFallbackSlot = chosenTier ? null : simpleMode.tiers.smart;
  const defaultFallbackKeyId = keys.some(
    (key) => key.id === defaultFallbackSlot?.keyId,
  )
    ? defaultFallbackSlot?.keyId
    : undefined;
  const { models: defaultFallbackModels } =
    useAiProviderModels(defaultFallbackKeyId);
  const imageKeyId = keys.some(
    (key) => key.id === simpleMode.tiers.image?.keyId,
  )
    ? simpleMode.tiers.image?.keyId
    : undefined;
  const { models: simpleImageModels } = useAiProviderModels(imageKeyId);
  const webSearchKeyId = keys.some(
    (key) => key.id === simpleMode.tiers.web_search?.keyId,
  )
    ? simpleMode.tiers.web_search?.keyId
    : undefined;
  const { models: simpleWebSearchModels } = useAiProviderModels(webSearchKeyId);
  const deepResearchKeyId = keys.some(
    (key) => key.id === simpleMode.tiers.deep_research?.keyId,
  )
    ? simpleMode.tiers.deep_research?.keyId
    : undefined;
  const { models: simpleDeepResearchModels } =
    useAiProviderModels(deepResearchKeyId);

  const selectedModel: AiProviderModel | null =
    findModel(activeChatSlot, keys, simpleChatModels, activeChatSlot?.title) ??
    pickFallbackChatModel(activeTier, keys, effectiveKeyId, allKeyModels) ??
    findModel(
      defaultFallbackSlot,
      keys,
      defaultFallbackModels,
      defaultFallbackSlot?.title,
    ) ??
    (chosenTier
      ? null
      : pickFallbackChatModel("smart", keys, effectiveKeyId, allKeyModels));
  const isModelsLoading = isModelsQueryLoading;

  const imageModels = allKeyModels.filter((m) =>
    m.capabilities?.includes("image"),
  );
  const validatedStoredImage = findModel(storedImageRef, keys, imageModels);
  const resolvedImageModel: AiProviderModel | null =
    findModel(
      simpleMode.tiers.image,
      keys,
      simpleImageModels,
      simpleMode.tiers.image?.title,
    ) ??
    validatedStoredImage ??
    imageModels[0] ??
    null;

  // Quick web search models (Sonar / search-preview / online, streaming) —
  // excludes async-only deep models. Shared classifier with settings + the
  // SDK default-picker so the three never drift.
  const webSearchModels = allKeyModels.filter(isQuickSearchModel);
  const validatedStoredWebSearch = findModel(
    storedWebSearchRef,
    keys,
    webSearchModels,
  );
  const defaultWebSearchModel =
    webSearchModels.find((m) => m.modelId === "perplexity/sonar") ??
    webSearchModels[0] ??
    null;
  const resolvedWebSearchModel: AiProviderModel | null =
    findModel(
      simpleMode.tiers.web_search,
      keys,
      simpleWebSearchModels,
      simpleMode.tiers.web_search?.title,
    ) ??
    validatedStoredWebSearch ??
    defaultWebSearchModel;

  // Deep research models (async / deep-research, sonar-pro fallback).
  const deepResearchModels = allKeyModels.filter(isDeepResearchModel);
  const validatedStoredDeepResearch = findModel(
    storedDeepResearchRef,
    keys,
    deepResearchModels,
  );
  const defaultDeepResearchModel =
    deepResearchModels.find((m) => m.modelId === "perplexity/deep-research") ??
    deepResearchModels.find((m) => m.asyncResearch === true) ??
    deepResearchModels[0] ??
    null;
  const resolvedDeepResearchModel: AiProviderModel | null =
    findModel(
      simpleMode.tiers.deep_research,
      keys,
      simpleDeepResearchModels,
      simpleMode.tiers.deep_research?.title,
    ) ??
    validatedStoredDeepResearch ??
    defaultDeepResearchModel;

  /** URL-derived, and read NON-BLOCKING on purpose. This provider sits above
   *  the sidebar and outside every Suspense boundary in the shell, so a
   *  suspending read here blanks the whole app back to the splash screen. The
   *  id flips (Super Agent → project) on any home → /projects navigation,
   *  because only the projects route resolves `?virtualmcpid=`, so the key
   *  changes on a navigation whose URL param did not. */
  const selectedVirtualMcpData = useVirtualMCPNonBlocking(urlVirtualMcpId);
  /** The org's list is already warm — the sidebar holds it — so the title and
   *  icon are right on the first frame; the GET only adds the fields the list
   *  omits, and lands without a visible change. */
  const listedVirtualMcp = useVirtualMCPsNonBlocking().find(
    (candidate) => candidate.id === urlVirtualMcpId,
  );
  const selectedVirtualMcp: VirtualMCPInfo = selectedVirtualMcpData ??
    listedVirtualMcp ?? {
      id: urlVirtualMcpId,
      title: "",
      description: null,
      icon: null,
    };

  // App contexts
  const [appContexts, setAppContextsState] = useState<Record<string, string>>(
    {},
  );
  const setAppContext = (sourceId: string, params: SetAppContextParams) => {
    const textParts: string[] = [];
    for (const block of params.content ?? []) {
      if (block.type === "text" && block.text?.trim()) {
        textParts.push(block.text.trim());
      }
    }
    const text = textParts.join("\n");
    if (!text) {
      clearAppContext(sourceId);
      return;
    }
    if (new TextEncoder().encode(text).length > MAX_APP_CONTEXT_LENGTH) return;
    setAppContextsState((prev) => {
      if (
        Object.keys(prev).length >= MAX_APP_CONTEXT_SOURCES &&
        !(sourceId in prev)
      )
        return prev;
      return { ...prev, [sourceId]: text };
    });
  };
  const clearAppContext = (sourceId: string) => {
    setAppContextsState((prev) => {
      const { [sourceId]: _, ...rest } = prev;
      return rest;
    });
  };

  // Tiptap doc (transient UI state)
  const [tiptapDoc, setTiptapDoc] = useState<Metadata["tiptapDoc"]>(undefined);
  const tiptapDocRef = useRef<Metadata["tiptapDoc"]>(tiptapDoc);
  // oxlint-disable-next-line ban-ref-current-assignment/ban-ref-current-assignment -- TODO: refactor render-time .current access
  tiptapDocRef.current = tiptapDoc;

  const value: ChatPrefsContextValue = {
    selectedModel,
    setModel: () => {},
    credentialId: effectiveKeyId,
    setCredentialId: setSessionCredentialId,
    allModelsConnections: keys,
    isModelsLoading,
    selectedVirtualMcp,
    imageModel: resolvedImageModel,
    setImageModel: (model: AiProviderModel | null) => {
      setStoredImageRef(
        model?.keyId ? { keyId: model.keyId, modelId: model.modelId } : null,
      );
    },
    webSearchModel: resolvedWebSearchModel,
    setWebSearchModel: (model: AiProviderModel | null) => {
      setStoredWebSearchRef(
        model?.keyId ? { keyId: model.keyId, modelId: model.modelId } : null,
      );
    },
    deepResearchModel: resolvedDeepResearchModel,
    setDeepResearchModel: (model: AiProviderModel | null) => {
      setStoredDeepResearchRef(
        model?.keyId ? { keyId: model.keyId, modelId: model.modelId } : null,
      );
    },
    chatMode,
    setChatMode,
    appContexts,
    setAppContext,
    clearAppContext,
    tiptapDoc,
    setTiptapDoc,
    tiptapDocRef,
    resetInteraction: () => {},
    simpleModeTier: activeTier,
    requestTier: chosenTier ?? undefined,
    setSimpleModeTier: (tier: SimpleTier) => setStoredTier(tier),
  };

  return (
    <ChatPrefsCtx.Provider value={value}>{children}</ChatPrefsCtx.Provider>
  );
}

// ============================================================================
// TaskProvider (outer)
// ============================================================================

export function ChatContextProvider({
  virtualMcpId,
  task,
  children,
}: PropsWithChildren<{ virtualMcpId: string; task: Task | null }>) {
  const { locator } = useProjectContext();
  const { data: session } = authClient.useSession();
  const user = session?.user ?? null;

  // URL state
  const {
    taskId: urlTaskId,
    virtualMcpId: urlVirtualMcpId,
    navigateToTask: rawNavigateToTask,
  } = useChatNavigation();

  // Preferences
  const [preferences] = usePreferences();
  const { markTaskRead } = useTaskReadState();

  const threadActions = useThreadActions();

  // taskId always comes from the URL (seeded by router's validateSearch)
  const effectiveTaskId = urlTaskId;

  // Effective agent: URL param ?? prop (thread owner)
  const effectiveVirtualMcpId = urlVirtualMcpId;

  // Context prompt (uses effective agent)
  const contextPrompt = useContextHook();

  const navigateToTask = (taskId: string, opts?: NavigateToTaskOptions) => {
    markTaskRead(taskId);
    rawNavigateToTask(taskId, {
      virtualMcpId: opts?.virtualMcpId,
      autosend: opts?.autosend,
      keepView: opts?.keepView,
      tabId: opts?.tabId,
    });
  };

  // The active task row is resolved by the route layout via `useEnsureTask`
  // and threaded in as a prop, so this provider doesn't need to read the
  // panel-visible threads slot. Guard against transient prop/URL skew during
  // navigation by only honoring the prop when ids match.
  const activeTask =
    effectiveTaskId !== null && task?.id === effectiveTaskId ? task : null;
  const lockedHarness = activeTask?.harness_id ?? null;
  const lockedBranch = activeTask?.branch ?? null;
  const isThreadLocked = lockedHarness != null;

  // Existing call sites still read `currentBranch` for create-task carry-over;
  // it stays a separate alias so we don't have to touch every reference.
  const currentBranch = lockedBranch;
  // Sandbox-only chats get one sandbox each, so a new chat never inherits one.
  const sandboxOnlyChats = useSandboxOnlyChats();
  const carryOverBranch = sandboxOnlyChats ? null : currentBranch;
  /** A chat opened from Blog is a Blog draft (`blogThreadDefaults`). */
  const draftKind = useViewDraftKind();

  // Create task — calls COLLECTION_THREADS_CREATE up-front with the active
  // task's branch so the new thread lands on the same warm sandbox. The
  // route loader's useEnsureTask will see the row already exists on its
  // GET and skip the create-on-404 fallback.
  const createTask = (opts?: {
    runtime?: ThreadRuntime;
    branch?: string;
  }): string => {
    const newId = crypto.randomUUID();
    // A caller-supplied branch wins over the active task's branch carry-over.
    const requested = opts?.branch ?? carryOverBranch;
    const blog =
      draftKind === "blog"
        ? blogThreadDefaults(requested, branchUserLabel(session?.user))
        : null;
    const branch = blog?.branch ?? requested;
    const runtime = opts?.runtime ?? blog?.runtime;
    // Parked for the route loader's create-on-404 fallback — see thread-intent.
    writeThreadIntent(sessionStorage, locator, newId, {
      ...(runtime ? { runtime } : {}),
      ...(branch ? { branch } : {}),
    });
    void threadActions
      .create({
        id: newId,
        virtual_mcp_id: virtualMcpId,
        ...(branch ? { branch } : {}),
        ...(runtime ? { runtime } : {}),
      })
      .then(() => {
        // The create landed, so the parked intent has no claimant.
        clearThreadIntent(sessionStorage, locator, newId);
        navigateToTask(newId);
      })
      .catch(() => {
        // Error toast surfaced by ThreadManagerStore.create; navigate anyway
        // so the user's not stranded — the route loader's ensure fallback
        // will retry.
        navigateToTask(newId);
      });
    return newId;
  };

  // Create task + hand off the message via URL ?autosend= so the new
  // task's ActiveTaskStreamSource fires it on mount. Propagates currentBranch
  // only when the new task is on the same vMCP (different vMCPs have their
  // own sandboxMap, so carrying a branch across them would land on a cold
  // sandbox).
  const createTaskWithMessage = (params: {
    message: SendMessageParams;
    virtualMcpId?: string;
    id?: string;
    tabId?: string;
  }) => {
    const newId = params.id ?? crypto.randomUUID();
    const targetVmcp = params.virtualMcpId ?? virtualMcpId;
    const sameAgent = targetVmcp === virtualMcpId;
    const carryBranch = sameAgent ? carryOverBranch : null;
    const blog =
      sameAgent && draftKind === "blog"
        ? blogThreadDefaults(carryBranch, branchUserLabel(session?.user))
        : null;
    const branch = blog?.branch ?? carryBranch;
    writeStoredAutosend(sessionStorage, locator, newId, params.message);
    writeThreadIntent(sessionStorage, locator, newId, {
      ...(blog?.runtime ? { runtime: blog.runtime } : {}),
      ...(branch ? { branch } : {}),
    });
    const open = () =>
      navigateToTask(newId, {
        virtualMcpId: params.virtualMcpId,
        autosend: true,
        keepView: targetVmcp === virtualMcpId,
        tabId: params.tabId,
      });
    return threadActions
      .create({
        id: newId,
        virtual_mcp_id: targetVmcp,
        ...(branch ? { branch } : {}),
        ...(blog?.runtime ? { runtime: blog.runtime } : {}),
      })
      .then(
        () => {
          clearThreadIntent(sessionStorage, locator, newId);
          open();
          return true;
        },
        () => {
          open();
          return false;
        },
      );
  };

  // ---- Build context values ----

  const taskValue: ChatTaskContextValue = {
    virtualMcpId: effectiveVirtualMcpId,
    taskId: effectiveTaskId,
    openTask: navigateToTask,
    createTask,
    createTaskWithMessage,
    activeTask,
    isThreadLocked,
    lockedHarness,
    lockedBranch,
    currentBranch,
    setCurrentTaskBranch: (branch: string | null) => {
      if (effectiveTaskId) {
        threadActions.setBranch(effectiveTaskId, branch);
      }
    },
  };

  const internals: TaskProviderInternals = {
    user,
    contextPrompt,
    preferences,
    rawNavigateToTask,
  };

  return (
    <ChatTaskCtx.Provider value={taskValue}>
      <ChatPrefsProvider>
        <TaskInternalsCtx.Provider value={internals}>
          {children}
        </TaskInternalsCtx.Provider>
      </ChatPrefsProvider>
    </ChatTaskCtx.Provider>
  );
}

/** Frozen identity so a threadless render never hands consumers a new array. */
const NO_MESSAGES: ChatMessage[] = [];

/** `ready` for a stream with nothing to load. */
const STREAM_READY: Promise<void> = Promise.resolve();

/**
 * Chat context for a route with no thread — every destination (`/$org/home`,
 * `/$org/tasks`, …) until one is opened.
 *
 * It installs the same stream shape the panel consumes, but owns no thread: no
 * SSE subscription, no thread-scoped fetch, no `chat_opened`. The composer it
 * renders is the empty one, and its first send mints the thread through the
 * same create-and-hand-off path every other "new chat" affordance uses; the
 * real {@link ActiveTaskStreamSource} then mounts on the thread that now exists.
 */
export function ThreadlessStreamSource() {
  usePublishChatStream(useThreadlessStream());
  return null;
}

function useThreadlessStream(): ChatStreamContextValue {
  const { createTaskWithMessage } = useChatTask();

  const value: ChatStreamContextValue = {
    ready: STREAM_READY,
    messages: NO_MESSAGES,
    status: "ready",
    sendMessage: async (params) => {
      void createTaskWithMessage({ message: toSendMessageParams(params) });
    },
    editQueuedMessage: async () => false,
    stop: () => {},
    // Tool output and approval responses answer a message, and there are none.
    submit: async () => {},
    removeLocalMessage: () => {},
    isSendInFlight: () => false,
    error: null,
    clearError: () => {},
    finishReason: null,
    runStatusStage: null,
    clearFinishReason: () => {},
    isStreaming: false,
    isChatEmpty: true,
    isWaitingForApprovals: false,
    isRunInProgress: false,
    hasMoreOlder: false,
    isFetchingOlder: false,
    fetchOlderMessages: async () => {},
  };

  return value;
}

// ============================================================================
// ChatStreamHost + stream sources
// ============================================================================

const KeyedChatStream = createKeyedContext(ChatStreamCtx);
const usePublishChatStream = KeyedChatStream.usePublish;

/**
 * Provides `useChatStream()` to `children` from whichever `source` is mounted.
 * Key the source by thread: a switch resets the stream while `children` (the
 * open app, the main panel) stay mounted.
 */
export const ChatStreamHost = KeyedChatStream.Host;

export function ActiveTaskStreamSource({ taskId }: { taskId: string }) {
  usePublishChatStream(useActiveTaskStream(taskId));
  return null;
}

function useActiveTaskStream(taskId: string): ChatStreamContextValue {
  const t = useT();
  const voiceEnabled = useOrgFlag("voice_mode");
  const newChatHarness = useNewChatHarness();
  const { virtualMcpId, activeTask, currentBranch } = useChatTask();
  const hostedRuntimeBlocked = shouldBlockHostedRuntime(activeTask?.harness_id);
  const hostedRuntimeBlockedMessage = t("chat.input.codingAgentUnavailable");

  /**
   * Fire chat_opened once per (page session × taskId). Runs during render, but
   * the Set gate keeps it idempotent. Fires for every thread a user views —
   * new or existing — giving us a "chat session view" signal distinct from
   * chat_started (thread creation). A route that names no thread never reaches
   * this provider, so the id here is always one a person actually opened.
   */
  if (markChatOpened(taskId)) {
    track("chat_opened", { thread_id: taskId });
  }
  const {
    imageModel,
    webSearchModel,
    deepResearchModel,
    chatMode,
    setChatMode,
    appContexts,
    setTiptapDoc,
    requestTier,
  } = useChatPrefs();
  const internals = useContext(TaskInternalsCtx);
  if (!internals) {
    throw new Error(t("chat.chatContext.activeTaskProviderMissingContext"));
  }

  const { user, contextPrompt, preferences, rawNavigateToTask } = internals;

  const { org, locator } = useProjectContext();
  const queueActions = useMessageQueueActions();

  const [chatError, setChatError] = useState<Error | null>(null);

  const reportHostedLegacyDispatchBlocked = () => {
    setChatError(new Error(hostedRuntimeBlockedMessage));
  };

  const onToolCall = useInvalidateCollectionsOnToolCall();
  const queryClient = useQueryClient();
  const manager = useThreadManager();
  const navigate = useNavigate();
  const { openPanel } = usePanelNavigate();

  // The connection owns SSE subscription, POSTs, and message state. The
  // provider is keyed by taskId at the layout level, so this resolves to a
  // fresh conn per thread mount.
  const client = useMCPClient({
    connectionId: SELF_MCP_ALIAS_ID,
    orgId: org.id,
    orgSlug: org.slug,
  });
  const conn = getOrOpenStream(org.slug, taskId, { client });
  const messages = useStore(conn.messages) as ChatMessage[];
  const connStatus = useStore(conn.status);
  const finishReason = useStore(conn.finishReason);
  const runStatusStage = useStore(conn.runStatusStage);
  const hasMoreOlder = useStore(conn.hasMoreOlder);
  const isFetchingOlder = useStore(conn.isFetchingOlder);

  // Stable callback ref so the observer wrapper sees the latest consumer
  // callbacks without re-running the effect on every render.
  const cbRef = useRef({
    onToolCall,
    queryClient,
    rawNavigateToTask,
    taskId,
    manager,
    navigate,
    openPanel,
    orgId: org.id,
    orgSlug: org.slug,
    virtualMcpId,
    currentBranch,
  });
  // oxlint-disable-next-line ban-ref-current-assignment/ban-ref-current-assignment -- TODO: refactor render-time .current access
  cbRef.current = {
    onToolCall,
    queryClient,
    rawNavigateToTask,
    taskId,
    manager,
    navigate,
    openPanel,
    orgId: org.id,
    orgSlug: org.slug,
    virtualMcpId,
    currentBranch,
  };

  // Race-free body reconcile for queued turns. When a message is sent behind a
  // running turn it's queued on the thread gate; the dequeued run's reply is
  // NOT streamed to this thread's open /stream (the queued hosted run starts
  // only after the gate slot frees, and its content lands in the DB via the
  // projector). The projector/run-reactor emit `decopilot.thread.status` on the
  // shared /api/:org/watch pool STRICTLY AFTER that turn's thread_message_parts
  // are durably committed (projector path: enforced by DBOS step journaling —
  // the parts step is recorded before the terminal-status step runs). So one
  // refetch on this event always sees the reply: no sleep, no retry, no timer.
  // The event carries only `subject = threadId` (no per-run id), so we resync
  // the whole list via `reconcileFromServer` (idempotent, DB-authoritative).
  // Delivery is at-most-once (NATS Core, no replay): a dropped event self-heals
  // because any LATER same-thread status event re-reconciles. Scoped to threads
  // that actually queued work (`isQueueDirty`) so normal threads are untouched.
  // Shared by onTaskStatus and onReconnect: a dropped `/watch` connection can lose a status event, so a reconnect also re-checks the dirty queue.
  const resyncDirtyQueue = () => {
    const cb = cbRef.current;
    if (!isQueueDirty(cb.taskId)) return;
    void (async () => {
      await refreshMessageQueue(cb.orgSlug, cb.taskId);
      const applied = await conn.reconcileFromServer();
      // The gate queue has drained — the last queued turn finished and its
      // parts are committed (guaranteed by the ordering above), so the body
      // is whole. Stop reconciling until the next time work is queued.
      // Gate on `applied`: `reconcileFromServer` skips its apply while the
      // next queued turn is already mid-stream (racing dequeue) — and by
      // then the gate queue can look drained. The flag must survive the
      // skip so that turn's own terminal event retries the reconcile.
      if (applied && messageQueueStore(cb.taskId).get().length === 0) {
        clearQueueDirty(cb.taskId);
      }
    })();
  };

  useDecopilotEvents({
    orgSlug: org.slug,
    taskId,
    onTaskStatus: (event) => {
      const cb = cbRef.current;
      const messageId = event.data.message_id;
      if (event.data.status === "in_progress" && messageId) {
        // The gate started executing this queued message — flip tray → body.
        removeMessage(cb.taskId, messageId);
        const stashed = takePendingBody(cb.taskId, messageId);
        if (stashed) conn.applyLocalMessage(stashed);
        void refreshMessageQueue(cb.orgSlug, cb.taskId); // authoritative re-sync
      }
      void conn.applyThreadStatus(event.data.status);
      resyncDirtyQueue();
    },
    onReconnect: resyncDirtyQueue,
  });

  // oxlint-disable-next-line ban-use-effect/ban-use-effect -- observer slot is per-mount; useEffect is the natural fit
  useEffect(() => {
    // Open each case once; later writes only refresh it.
    const openedCases = new Set<string>();
    const observer: ThreadObserver = {
      // Auto-titler emits `data-thread-title` chunks as the turn streams. Mirror
      // the new title into the manager's thread row so the tasks panel updates
      // — no `/events` thread.title event exists; this is the only path.
      onData: (chunk) => {
        if (chunk.type === "data-thread-title") {
          const data = (chunk as unknown as { data: { title?: string } }).data;
          if (!data?.title) return;
          const cb = cbRef.current;
          if (!cb.taskId) return;
          cb.manager.patchThread({
            id: cb.taskId,
            title: data.title,
            updated_at: new Date().toISOString(),
          });
          return;
        }
        // Deck preview (slides skill): the harness emits `data-deck-updated`
        // when `decks/<name>.html` changes in the org home volume. Refresh
        // the stat (rolls the deck tab's cache-busted iframe src) and
        // auto-open the tab — latest deck wins, like html pages above.
        if (chunk.type === "data-deck-updated") {
          const data = (chunk as unknown as { data: { path?: string } }).data;
          if (!data?.path) return;
          const path = data.path;
          const cb = cbRef.current;
          cb.queryClient.invalidateQueries({
            queryKey: KEYS.orgFsStat(cb.orgId, "home", path),
          });
          cb.queryClient.invalidateQueries({
            queryKey: KEYS.orgFsRecent(cb.orgId),
          });
          cb.openPanel(formatDeckTabId(path));
          return;
        }
        // Plan's business case: the canvas refetches on every write.
        if (chunk.type === "data-business-case-updated") {
          const data = (chunk as unknown as { data: { path?: string } }).data;
          if (!data?.path) return;
          const cb = cbRef.current;
          cb.queryClient.invalidateQueries({
            queryKey: businessCaseQueryKey(cb.orgId, data.path),
          });
          if (!openedCases.has(data.path)) {
            openedCases.add(data.path);
            cb.openPanel(formatCaseTabId(data.path));
          }
          return;
        }
        // `load_repo` finished cloning a repo into the thread's sandbox. Patch
        // the local thread row (branch + repo + sandbox record) so the preview
        // resolves without a refetch, then open the site-editor main-panel tab.
        if (chunk.type === "data-open-preview") {
          const data = (
            chunk as unknown as {
              data: {
                branch?: string | null;
                repository?: unknown;
                sandboxMap?: unknown;
              };
            }
          ).data;
          const cb = cbRef.current;
          const id = cb.taskId;
          if (id) {
            const current = cb.manager.threads.get().find((t) => t.id === id);
            cb.manager.patchThread({
              id,
              ...(data?.branch ? { branch: data.branch } : {}),
              metadata: {
                ...(current?.metadata ?? {}),
                ...(data?.repository ? { repository: data.repository } : {}),
                ...(data?.sandboxMap ? { sandboxMap: data.sandboxMap } : {}),
              } as Task["metadata"],
            });
          }
          // A Blog draft's chat keeps the writer on Blog.
          if (!isBlogDraftBranch(data?.branch ?? cb.currentBranch)) {
            cb.openPanel("site-editor");
          }
          return;
        }
      },
      onFinish: (message, _messages, finishReason) => {
        const cb = cbRef.current;
        // The turn just spent AI budget, and the usage bar is the one surface
        // that shows it. Move it by this turn's own cost, then mark the query
        // stale WITHOUT refetching: the bar's numerator is the provider's
        // per-key counter, which settles asynchronously, so an immediate
        // refetch here returns the pre-turn number and overwrites the estimate
        // with the very staleness it was meant to hide. `refetchType: "none"`
        // leaves the reconcile to the next natural read — a focus, a remount,
        // or the 60s staleTime — by which point the provider has caught up.
        // `onFinish` hands back a bare `UIMessage`, whose `metadata` is
        // untyped — same reason `message.parts` is cast a few lines below.
        bumpUsageOptimistically(
          cb.queryClient,
          cb.orgId,
          getCostFromUsage((message.metadata as Metadata | undefined)?.usage),
        );
        void cb.queryClient.invalidateQueries({
          queryKey: KEYS.aiPlanEntitlements(cb.orgId),
          refetchType: "none",
        });
        // Terminal event: the gate advanced — re-sync the queue so the
        // dequeued message drops and the next one surfaces.
        if (cb.taskId) void refreshMessageQueue(cb.orgSlug, cb.taskId);
        if (cb.taskId) {
          cb.manager.patchThread({
            id: cb.taskId,
            status: deriveTerminalThreadStatus(
              finishReason,
              message.parts as {
                type?: string;
                text?: string;
                state?: string;
              }[],
            ),
            updated_at: new Date().toISOString(),
          });
        }
        // Refresh download chips only when sandbox file work could have written
        // into `/app/org/output/`. AI SDK v5 surfaces tool invocations as
        // `tool-<name>` parts; `output-available` skips denied/cancelled calls.
        const fileWork = message.parts?.some((p) => {
          const part = p as { type: string; state?: string };
          return (
            (part.type === "tool-bash" || part.type === "tool-write") &&
            part.state === "output-available"
          );
        });
        if (cb.taskId && fileWork) {
          const key = KEYS.threadOutputs(cb.taskId);
          // /app/org/output files reach the manifest ~5s after the sandbox closes
          // them (rclone write-back), so a file written in the turn's last
          // seconds misses an immediate refresh. Sweep a few times across a
          // generous flush window; each sweep is one indexed query.
          for (const delayMs of [0, 1_500, 3_000, 6_000, 12_000, 25_000]) {
            setTimeout(() => {
              cb.queryClient.invalidateQueries({ queryKey: key });
            }, delayMs);
          }
        }

        // The "what's next for this agent" hint is derived server-side from
        // org state (brand exists? has pages? connections healthy?). Any turn
        // can flip that state, so re-fetch on every finish — covers both
        // `mine=true` and `mine=false` variants via partial-key match.
        cb.queryClient.invalidateQueries({
          queryKey: KEYS.homeNextActions(cb.orgSlug),
        });
        if (savedStoreGoal(message.parts ?? [])) {
          void cb.queryClient.invalidateQueries({
            queryKey: KEYS.organizationSettings(cb.orgId),
          });
        }

        const serverThreadId = (message.metadata as Metadata | undefined)
          ?.thread_id;
        if (serverThreadId && serverThreadId !== cb.taskId) {
          cb.rawNavigateToTask(serverThreadId);
        }
      },
      onError: (error) => {
        setChatError(error);
        console.error("[chat] Error", error);
      },
      onToolCall: (event) => {
        const cb = cbRef.current;
        const navigate =
          event.toolCall.toolName === "preview_navigate" &&
          PreviewNavigateInputSchema.safeParse(event.toolCall.input);
        if (navigate && navigate.success && cb.currentBranch) {
          requestPreviewNavigate(
            lastPreviewPageKey(cb.orgSlug, cb.virtualMcpId, cb.currentBranch),
            navigate.data.path,
          );
          // A Blog draft's chat keeps the writer on Blog.
          if (!isBlogDraftBranch(cb.currentBranch)) cb.openPanel("site-editor");
        }
        cb.onToolCall(event as never);
      },
    };
    conn.observer = observer;

    // Seed the frontend message queue from the gate on (re)mount so a reload
    // or thread switch still shows what's queued.
    void refreshMessageQueue(cbRef.current.orgSlug, cbRef.current.taskId);

    // Keep the queue PANEL in sync on every local run start/end edge (the live
    // stream's own status). This is panel-only; the body reconcile for queued
    // turns is driven separately off `decopilot.thread.status` (see
    // `useDecopilotEvents` above), which — unlike this live-stream edge — is
    // guaranteed to fire only AFTER the run's parts are durably committed.
    const isActiveStatus = (k: ConnStatus["kind"]) =>
      k === "submitted" || k === "streaming";
    let prevActive = isActiveStatus(conn.status.get().kind);
    const unsubStatus = conn.status.subscribe(() => {
      const active = isActiveStatus(conn.status.get().kind);
      if (active === prevActive) return;
      prevActive = active;
      const cb = cbRef.current;
      void refreshMessageQueue(cb.orgSlug, cb.taskId);
    });

    return () => {
      if (conn.observer === observer) conn.observer = null;
      unsubStatus();
    };
  }, [conn]);

  // Derived state.
  const isStreaming =
    connStatus.kind === "submitted" || connStatus.kind === "streaming";
  const isChatEmpty = messages.length === 0;
  const lastMessage = messages.at(-1);
  const isWaitingForApprovals =
    !isStreaming &&
    lastMessage?.role === "assistant" &&
    lastMessage.parts.some(
      (part) => "state" in part && part.state === "approval-requested",
    );
  const thread = activeTask;
  const isRunInProgress =
    (thread?.status === "in_progress" || thread?.status === "expired") &&
    connStatus.kind === "ready" &&
    messages.length > 0;

  // Shared tail for dispatching a fresh user message — used by BOTH a plain
  // composer send (sendMessageInternal) and a re-POSTed queued-message edit
  // (editQueuedMessage). Builds requestOptions from the current thread/prefs
  // state, then either queues the message behind an in-progress run or
  // submits it immediately. Owns releasing the `sendInFlight` latch (finally):
  // callers are responsible for the synchronous latch check + add BEFORE
  // calling this, so a re-entrant call is rejected before any work happens.
  //
  // Resolves `true` when the message was handed off (queued or submitted).
  // The enqueue branch handles its own errors (toast + chatError, never
  // rethrows) and resolves `false` on failure so edit-flow callers can react;
  // the immediate-submit branch still RETHROWS on failure — unchanged
  // plain-send behavior (sendMessageInternal ignores the return value).
  async function dispatchUserMessage(
    message: ChatMessage,
    voiceMode = false,
    voiceTranscript?: VoiceTranscript,
  ): Promise<boolean> {
    // Capture at dispatch time (frozen in closure)
    const capturedTaskId = taskId;
    const capturedVirtualMcpId = virtualMcpId;

    // Coding-agent harnesses have no hosted AI SDK/headless dispatch contract.
    // A persisted row can still reach this shared provider, so fail closed before
    // enqueue or submit and release any caller-owned latch without touching
    // the wire.
    if (hostedRuntimeBlocked) {
      reportHostedLegacyDispatchBlocked();
      sendInFlight.delete(capturedTaskId);
      return false;
    }

    const appContextEntries = Object.entries(appContexts);
    const appContextSection =
      appContextEntries.length > 0
        ? appContextEntries
            .map(([source, text]) => `### App Context: ${source}\n${text}`)
            .join("\n\n")
        : "";
    const system = [contextPrompt, appContextSection]
      .filter(Boolean)
      .join("\n\n");

    let modeToSend: ChatMode = chatMode;
    if (modeToSend === "gen-image" && !imageModel) {
      modeToSend = "default";
    }
    if (modeToSend === "web-search" && !webSearchModel) {
      modeToSend = "default";
    }
    if (modeToSend === "deep-research" && !deepResearchModel) {
      modeToSend = "default";
    }
    // Plan and gen-image modes are sticky — the user explicitly toggles them
    // off. Web-search and deep-research are one-shot (reset after each send).
    if (modeToSend === "web-search" || modeToSend === "deep-research") {
      setChatMode("default");
    }

    const submitSettings = resolveSubmitSettings({
      thread: activeTask
        ? {
            harness_id: activeTask.harness_id ?? null,
            branch: activeTask.branch ?? null,
          }
        : null,
      globals: {
        branch: currentBranch,
      },
    });

    // First message on an unlocked thread: the server pins both runtime fields,
    // but that write never flows back through `/watch`. Mirror the complete pin
    // into the store now so `findReusableNewChat` stops treating the
    // (now non-empty, often just-failed) thread as an empty "New chat" and
    // dropping the user back onto it. LIST/GET is authoritative; this only keeps the live view correct while
    // its row refresh is still in flight.
    if (!activeTask?.harness_id) {
      manager.patchThread({
        id: capturedTaskId,
        harness_id: newChatHarness,
        updated_at: new Date().toISOString(),
      });
    }

    const requestOptions: RequestOptions = {
      ...(voiceMode || voiceEnabled ? { voiceMode } : {}),
      ...(voiceMode && voiceTranscript ? { voiceTranscript } : {}),
      tier: requestTier,
      mode: modeToSend,
      toolApprovalLevel:
        preferences.toolApprovalLevel ?? readToolApprovalLevel(),
      system: system || undefined,
      agent: { id: capturedVirtualMcpId },
      thread_id: capturedTaskId,
      ...submitSettings,
    };

    // A run is already streaming (this thread) or in progress (hosted): this
    // message can't be the current turn, so queue it behind the running one.
    // It stays tray-only — nothing renders in the body — until the gate's
    // `in_progress` event carries this message's id; the full message is
    // stashed now so that dispatch-time flip can apply it with zero fetches.
    // Otherwise this is the current turn — submit normally so it streams
    // immediately.
    try {
      if (isStreaming || isRunInProgress) {
        let queuedOk = true;
        try {
          stashPendingBody(capturedTaskId, message);
          const delivery = await conn.enqueue(message, requestOptions);
          if (delivery.kind === "live") {
            // Delivered into the running sandbox turn: no queue entry. It
            // shows in the body, and moves to where the agent read it once the
            // run says so (`data-live-message`).
            dropPendingBody(capturedTaskId, message.id);
            conn.applyLocalMessage(withLiveRunId(message, delivery.liveRunId));
            return true;
          }
          enqueueMessage(capturedTaskId, {
            workflowId: `thread-run:${capturedTaskId}:${message.id}`,
            messageId: message.id,
            text: textFromParts(message.parts),
            // Computed locally so the tray's edit affordance is correct from
            // the first render — leaving this undefined for one server
            // round-trip would offer "edit" on an attachment-bearing turn,
            // and an edit taken in that window drops the attachment for good.
            hasAttachments: message.parts.some((p) => p.type === "file"),
            status: "queued",
            enqueuedAt: Date.now(),
            optimistic: true,
          });
          // The body now trails the gate: this queued turn's reply will fold
          // into a transient stream id when it dequeues and never lands in
          // the body on its own. Mark the thread dirty so each run terminal
          // reconciles the body against the server until the queue drains.
          markQueueDirty(capturedTaskId);
        } catch (err) {
          // The POST never landed — nothing was appended to the body, so
          // just drop the stash and the optimistic tray entry.
          queuedOk = false;
          dropPendingBody(capturedTaskId, message.id);
          removeMessage(capturedTaskId, message.id);
          const error = err instanceof Error ? err : new Error(String(err));
          setChatError(error);
          toast.error(
            isPayloadTooLargeError(error)
              ? t("chat.chatContext.messageTooLarge", {
                  limit: MAX_ATTACHMENTS_MB,
                })
              : err instanceof Error
                ? err.message
                : t("chat.chatContext.failedToQueueMessage"),
          );
        }
        // Reconcile the optimistic row against the gate's authoritative list.
        void refreshMessageQueue(org.slug, capturedTaskId);
        return queuedOk;
      }
      await conn.submit({ kind: "message", message }, requestOptions);
      return true;
    } finally {
      sendInFlight.delete(capturedTaskId);
    }
  }

  // sendMessage — captures context at call time
  async function sendMessageInternal(params: SendMessageParams): Promise<void> {
    const parts = params.parts ?? derivePartsFromTiptapDoc(params.tiptapDoc);
    if (parts.length === 0) return;

    const messageMetadata: Metadata = {
      tiptapDoc: stripFileDataFromTiptapDoc(params.tiptapDoc),
      created_at: new Date().toISOString(),
      user: {
        avatar: user?.image ?? undefined,
        name: user?.name ?? "you",
      },
    };

    const userMessage: ChatMessage = {
      id: crypto.randomUUID(),
      role: "user",
      parts,
      metadata: messageMetadata,
    };

    // The composer checks this before handing over a draft; this catches the
    // other callers (autosend, programmatic sends) before the route's 413.
    if (exceedsMessageBodyLimit(userMessage)) {
      toast.error(
        t("chat.chatContext.messageTooLarge", { limit: MAX_ATTACHMENTS_MB }),
      );
      return;
    }

    // Synchronous per-thread latch — drop a re-entrant send (double-Enter)
    // before it double-queues the draft.
    if (sendInFlight.has(taskId)) {
      toast.info(t("chat.chatContext.stillSendingPreviousMessage"));
      return;
    }
    sendInFlight.add(taskId);

    // Drop any error banner from a prior turn — explicitly sending a new
    // message means the user has moved on and a stale "network error"
    // toast on top of a fresh request is just noise. (finishReason is
    // cleared inside conn.submit synchronously.)
    setChatError(null);
    setTiptapDoc(undefined);

    await dispatchUserMessage(userMessage);
  }

  // Edit a QUEUED message: cancel the old gate workflow (server also deletes
  // its persisted parts), then re-POST the edited text as a fresh message —
  // which re-enqueues at the queue TAIL (DBOS workflow ids are once-ever; an
  // accepted trade-off, only observable with 2+ queued). Text-only by design.
  //
  // Resolves `true` only when the edited message was dispatched OK; `false`
  // on any failure (latch drop, cancel failure, failed re-POST) so the tray
  // can keep the user's draft alive instead of discarding it. Every false
  // path surfaces its own toast.
  async function editQueuedMessage(
    messageId: string,
    text: string,
  ): Promise<boolean> {
    // Reject before cancelling the persisted original: the replacement cannot
    // enter hosted dispatch, so cancelling first would silently lose the turn.
    if (hostedRuntimeBlocked) {
      reportHostedLegacyDispatchBlocked();
      return false;
    }

    // Same synchronous per-thread latch sendMessageInternal uses — an edit
    // is itself a dispatch, so it must not race a concurrent send/edit. The
    // tray probes isSendInFlight() before calling, so this drop is a
    // belt-and-braces guard — but report it honestly rather than resolving
    // as if the edit happened.
    if (sendInFlight.has(taskId)) {
      toast.info(t("chat.chatContext.stillSendingPreviousMessage"));
      return false;
    }
    sendInFlight.add(taskId);

    const ok = await queueActions.cancel(taskId, messageId);
    if (!ok) {
      sendInFlight.delete(taskId);
      toast.error(t("chat.chatContext.couldNotRemoveOriginalMessage"));
      return false;
    }
    dropPendingBody(taskId, messageId);
    // A reload/refetch may have preloaded the original queued message's
    // persisted row into the local body store (render-hidden only while it
    // stayed queued). The cancel just deleted its server parts and its
    // queue entry — drop the stale local row too or the ORIGINAL text
    // resurrects as a forever-unanswered bubble while the edited text is
    // queued. Removing an absent id is a no-op, so call unconditionally.
    conn.removeLocalMessage(messageId);

    const edited: ChatMessage = {
      id: crypto.randomUUID(),
      role: "user",
      parts: [{ type: "text", text }],
      metadata: {
        created_at: new Date().toISOString(),
        user: {
          avatar: user?.image ?? undefined,
          name: user?.name ?? "you",
        },
      },
    };
    // Reuse the exact enqueue-or-submit branch sendMessageInternal runs.
    // The enqueue branch resolves false on failure (it toasts internally);
    // the immediate-submit branch rethrows instead — map that to false too
    // (with its own toast) so the tray sees one honest boolean either way.
    try {
      return await dispatchUserMessage(edited);
    } catch (err) {
      toast.error(
        err instanceof Error
          ? err.message
          : t("chat.chatContext.failedToSendEditedMessage"),
      );
      return false;
    }
  }

  // Cancel run
  const cancelRun = async () => {
    conn.stop();
    try {
      const res = await fetch(`/api/${org.slug}/decopilot/cancel/${taskId}`, {
        method: "POST",
        credentials: "include",
      });
      // 404 means the thread was never persisted (optimistic-only) — nothing to cancel
      if (res.status === 404) return;
      if (!res.ok) {
        const data = (await res.json().catch(() => ({}))) as {
          message?: string;
        };
        throw new Error(
          data.message ??
            t("chat.chatContext.cancelFailedStatus", { status: res.status }),
        );
      }
    } catch (err) {
      const msg =
        err instanceof Error
          ? err.message
          : t("chat.chatContext.failedToCancel");
      toast.error(msg);
      console.error("[chat] cancelRun", err);
    }
  };

  // sendMessage wrapper: accept both SendMessageParams and raw tiptapDoc
  const sendMessagePublic = (
    params: SendMessageParams | Metadata["tiptapDoc"],
  ): Promise<void> => sendMessageInternal(toSendMessageParams(params));

  // Autosend consumer: the URL carries only `autosend=true`; the message
  // body lives in sessionStorage keyed by locator + taskId. It only boots empty
  // threads, and the stored status gates duplicate sends across remounts.
  const autosendSearch = useSearch({ strict: false }) as { autosend?: string };
  const shouldAutosend = autosendSearch.autosend === AUTOSEND_QUERY_VALUE;
  // oxlint-disable react/set-state-in-effect
  // The send is the effect's payload, not a state sync: it fires once per
  // claimed autosend and there is no render-time expression for "has this
  // thread already sent".
  // oxlint-disable-next-line ban-use-effect/ban-use-effect, react-hooks/exhaustive-deps -- storage status, not function identity, gates duplicate sends
  useEffect(() => {
    if (!shouldAutosend) return;
    // Before the first page lands an existing thread still looks empty.
    if (connStatus.kind === "loading") return;
    if (messages.length > 0) return;
    if (hostedRuntimeBlocked) return;

    const payload = claimStoredAutosend(sessionStorage, locator, taskId);
    if (!payload) return;

    void sendMessageInternal(payload.message).then(() => {
      clearStoredAutosend(sessionStorage, locator, taskId);
    });
    // oxlint-disable-next-line eslint-plugin-react-hooks/exhaustive-deps -- storage status, not function identity, gates duplicate sends
  }, [
    shouldAutosend,
    connStatus.kind,
    messages.length,
    hostedRuntimeBlocked,
    locator,
    taskId,
    // oxlint-disable-next-line eslint-plugin-react-hooks/exhaustive-deps -- storage claim and task-scoped request id, not callback identity, gate duplicate sends
    sendMessageInternal,
  ]);
  // oxlint-enable react/set-state-in-effect

  const streamValue: ChatStreamContextValue = {
    ready: conn.ready,
    voiceContext: voiceEnabled
      ? [
          contextPrompt,
          ...Object.entries(appContexts).map(
            ([source, text]) => `${source}: ${text}`,
          ),
        ]
          .filter(Boolean)
          .join("\n\n")
      : undefined,
    sendVoiceMessage: async (messageId, text, transcript) => {
      if (sendInFlight.has(taskId)) return false;
      sendInFlight.add(taskId);
      setChatError(null);
      return dispatchUserMessage(
        {
          id: messageId,
          role: "user",
          parts: [{ type: "text", text }],
          metadata: {
            created_at: new Date().toISOString(),
            user: {
              name: user?.name ?? "you",
              avatar: user?.image ?? undefined,
            },
          },
        },
        true,
        transcript,
      );
    },
    messages,
    status: statusToString(connStatus),
    sendMessage: sendMessagePublic,
    editQueuedMessage,
    stop: () => {
      if (hostedRuntimeBlocked) {
        reportHostedLegacyDispatchBlocked();
        return;
      }
      void cancelRun();
    },
    submit: async (action, opts) => {
      if (hostedRuntimeBlocked) {
        reportHostedLegacyDispatchBlocked();
        return;
      }
      // Claude Code cannot take an injected tool result; the server resolves the part.
      if (
        action.kind === "toolOutput" &&
        (activeTask?.harness_id === "claude-code" ||
          activeTask?.harness_id === "codex")
      ) {
        const { response } = (action.output ?? {}) as { response?: unknown };
        await conn.submit(
          {
            kind: "message",
            message: {
              id: crypto.randomUUID(),
              role: "user",
              parts: [
                {
                  type: "text",
                  text:
                    typeof response === "string"
                      ? response
                      : JSON.stringify(action.output),
                },
              ],
              metadata: {
                created_at: new Date().toISOString(),
                user: {
                  avatar: user?.image ?? undefined,
                  name: user?.name ?? "you",
                },
                toolOutput: {
                  toolCallId: action.toolCallId,
                  output: action.output,
                },
              },
            },
          },
          opts,
        );
        return;
      }
      await conn.submit(action, opts);
    },
    removeLocalMessage: (messageId) => conn.removeLocalMessage(messageId),
    isSendInFlight: () => sendInFlight.has(taskId),
    error: chatError,
    clearError: () => setChatError(null),
    finishReason,
    runStatusStage,
    clearFinishReason: () => conn.finishReason.set(null),
    isStreaming,
    isChatEmpty,
    isWaitingForApprovals: isWaitingForApprovals ?? false,
    isRunInProgress,
    hasMoreOlder,
    isFetchingOlder,
    fetchOlderMessages: conn.fetchOlderMessages.bind(conn),
  };

  return streamValue;
}

// ============================================================================
// Hooks
// ============================================================================

export function useChatStream(): ChatStreamContextValue {
  const t = useT();
  const ctx = useContext(ChatStreamCtx);
  if (!ctx) throw new Error(t("chat.chatContext.useChatStreamMissingContext"));
  return ctx;
}

export function useOptionalChatStream(): ChatStreamContextValue | null {
  return useContext(ChatStreamCtx);
}

export function useChatTask(): ChatTaskContextValue {
  const t = useT();
  const ctx = useContext(ChatTaskCtx);
  if (!ctx) throw new Error(t("chat.chatContext.useChatTaskMissingContext"));
  return ctx;
}

export function useChatPrefs(): ChatPrefsContextValue {
  const t = useT();
  const ctx = useContext(ChatPrefsCtx);
  if (!ctx) throw new Error(t("chat.chatContext.useChatPrefsMissingContext"));
  return ctx;
}

export function useOptionalChatPrefs(): ChatPrefsContextValue | null {
  return useContext(ChatPrefsCtx);
}

export function useOptionalChatTask(): ChatTaskContextValue | null {
  return useContext(ChatTaskCtx);
}
