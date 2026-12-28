import type { TiptapDoc } from "./tiptap.ts";

export type SimpleModeTier =
  | "fast"
  | "smart"
  | "thinking"
  | "image"
  | "web_search"
  | "deep_research";

export type ToolApprovalLevel = "auto" | "readonly";

/** Byte cap on `POST /:org/decopilot/threads/:threadId/messages`. A turn can
 *  carry inline base64 `data:` attachments, so the composer checks a draft
 *  against this same number before sending instead of meeting a 413. */
export const MAX_CHAT_MESSAGE_BODY_BYTES = 25 * 1024 * 1024;

export type ChatMode =
  | "default"
  | "plan"
  | "web-search"
  | "deep-research"
  | "gen-image";

export interface ChatAgentConfig {
  id: string | null;
}

export interface ChatUserConfig {
  name?: string;
  avatar?: string;
}

/**
 * Metadata persisted and transported alongside a Studio thread message.
 */
export interface Metadata {
  /** Models reported by the executor for this message. */
  models?: Record<string, { id: string; title?: string; provider?: string }>;
  reasoning_start_at?: string | Date;
  reasoning_end_at?: string | Date;
  /** Tier to use for model resolution on the backend */
  tier?: SimpleModeTier;
  agent?: ChatAgentConfig;
  user?: ChatUserConfig;
  created_at?: string | Date;
  thread_id?: string;
  /** Git branch to pin this thread to on creation. repository-linked projects only. */
  branch?: string | null;
  title?: string;
  /** System prompt to prepend to messages at the transport layer */
  system?: string;
  /**
   * Marks a system-initiated turn (e.g. the background-tool reaction nudge)
   * the model must see but the user must not.
   */
  internal?: boolean;
  /**
   * Set on a backgrounded subtask's run messages to the originating
   * `subtask` tool call's job id.
   */
  subtaskJobId?: string;
  /** Set on a turn auto-resumed after a backgrounded tool finished. */
  resumedFromBackground?: boolean;
  /** Tiptap document for rich user input. */
  tiptapDoc?: TiptapDoc;
  /** Agent mentions in this message, used to render delegation cards. */
  agentMentions?: Array<{ agentId: string; title: string; taskId?: string }>;
  /** The user's answer to an interactive tool call of a claude-code thread,
   *  sent as a message because the harness cannot take a tool result. */
  toolOutput?: { toolCallId: string; output: unknown };
  /** A user message delivered into a running claude-code turn instead of
   *  queued behind it: the daemon run it went to. The run's
   *  `data-live-message` part marks where the model read it. */
  liveRunId?: string;
  /** The version of the automation's instruction files this user message
   *  carries (`turn-instructions.ts`). */
  instructionsHash?: string;
  /** A run that answered this message ended well, so its model has those
   *  instruction files. */
  instructionsRead?: boolean;
  /** Tool approval level at send time. */
  toolApprovalLevel?: ToolApprovalLevel;
  /** Decopilot mode, matching the stream schema's `mode` field. */
  mode?: ChatMode;
  /** @deprecated Old one-shot flags — prefer `mode`. */
  forceImageGeneration?: boolean;
  /** @deprecated Old one-shot flags — prefer `mode`. */
  forceWebSearch?: boolean;
  usage?: {
    inputTokens?: number;
    outputTokens?: number;
    totalTokens?: number;
    reasoningTokens?: number;
    /** End-of-turn context-window fill. */
    contextTokens?: number;
    /** AI SDK normalized cache token shorthand. */
    cachedInputTokens?: number;
    /** AI SDK normalized cache token breakdown. */
    inputTokenDetails?: {
      cacheReadTokens?: number;
      cacheWriteTokens?: number;
      noCacheTokens?: number;
    };
    providerMetadata?: {
      [key: string]: unknown;
    };
  };
  /** Runtime-reported per-turn limits. */
  modelLimits?: {
    contextWindow: number;
    maxOutputTokens?: number;
  };
}
