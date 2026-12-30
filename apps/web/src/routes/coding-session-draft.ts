/**
 * Editor v8: a coding session's sandbox, previewed in the deco Editor app.
 *
 * The Site Editor of an Editor v8 project is the deco Editor MCP App, which
 * previews a hosted-CMS draft on the draft's `previewServerUrl`. A coding
 * session runs the site's code in a sandbox on the thread's branch, so Studio
 * points a draft named after that branch at the sandbox's dev server
 * (`create_draft`, then `update_draft { previewServerUrl }`) and, once that
 * succeeded, names the draft in the app's host context (`project.draft`), so
 * the open editor switches to it. The draft stays named while the sandbox
 * restarts, and its preview is cleared (`previewServerUrl: null`) when the
 * person stops the sandbox. Everything here is pure; the calls are made by
 * `useCodingSessionDraft`.
 */

import {
  getGatewayClientId,
  stripToolNamespace,
} from "@decocms/mcp-utils/aggregate";
import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js";
import { parseBranchMap } from "@decocms/shared/sdk/types";
import { siteEditorDraftName } from "@decocms/shared/site-editor-draft";
import type { ThreadRuntime } from "@decocms/shared/thread/session-runtime";
import { EDITOR_APP_TOOL } from "@/components/sidebar/editor-app-routes";

const LIST_DRAFTS_TOOL = "list_drafts";
const CREATE_DRAFT_TOOL = "create_draft";
const UPDATE_DRAFT_TOOL = "update_draft";

export interface CodingSessionDraftInput {
  /** The project has "Editor v8" on. */
  editorV8: boolean;
  /** The app view's tool, without a gateway namespace. */
  appToolName: string;
  /** The session's runtime, or null until it is known. */
  runtime: ThreadRuntime | null;
  threadId: string | null;
  /** The active thread's branch. */
  branch: string | null;
  /** The branch the sandbox lifecycle answers for. Right after a thread
   *  switch it is still the previous thread's, and so are its preview URL and
   *  phase. */
  lifecycleBranch: string | null;
  /** The sandbox's public dev-server URL (`sandboxMap[user][branch]`). */
  previewUrl: string | null;
  /** The sandbox reported its dev server `running`. */
  devServerRunning: boolean;
  /** The person stopped the sandbox. */
  userStopped: boolean;
  org: string;
  site: string | null | undefined;
}

/** A coding session the Site Editor can preview: its draft, by thread. */
export interface CodingSession {
  /** `thread::draft`: a thread switch or a new branch is a new session. */
  sessionKey: string;
  threadId: string;
  org: string;
  site: string;
  draft: string;
}

/** One wiring of a session's draft to a sandbox origin. */
export interface CodingSessionDraft extends CodingSession {
  /** `sessionKey::origin`: a new sandbox handle rewires. */
  key: string;
  previewServerUrl: string;
}

/** An http(s) URL's origin, or null. */
function httpOrigin(url: unknown): string | null {
  if (typeof url !== "string" || !url) return null;
  try {
    const parsed = new URL(url);
    if (parsed.protocol !== "https:" && parsed.protocol !== "http:") {
      return null;
    }
    return parsed.origin;
  } catch {
    return null;
  }
}

/**
 * The session whose draft the Site Editor shows, or null when the open app is
 * not the Editor v8 Site Editor, the thread is known not to be a coding
 * session, or its branch names no draft (`siteEditorDraftName`: a
 * thread-bound `thread:` sandbox). A runtime not known yet (null) keeps the
 * session, so a draft already wired does not flap while it loads.
 */
export function codingSession(
  input: CodingSessionDraftInput,
): CodingSession | null {
  if (!input.editorV8 || input.appToolName !== EDITOR_APP_TOOL) return null;
  if (input.runtime !== null && input.runtime !== "sandbox") return null;
  const draft = siteEditorDraftName(input.branch);
  if (!input.threadId || !draft || !input.site) return null;
  return {
    sessionKey: `${input.threadId}::${draft}`,
    threadId: input.threadId,
    org: input.org,
    site: input.site,
    draft,
  };
}

/** The sandbox answers for this session's branch, not the previous thread's. */
function lifecycleIsSessions(input: CodingSessionDraftInput): boolean {
  return (
    input.lifecycleBranch !== null && input.lifecycleBranch === input.branch
  );
}

/**
 * The wiring to make now, or null: only for a known coding session whose own
 * sandbox serves (`running`, not stopped) on an http(s) origin.
 */
export function codingSessionWiring(
  session: CodingSession | null,
  input: CodingSessionDraftInput,
): CodingSessionDraft | null {
  if (!session || input.runtime !== "sandbox") return null;
  if (!lifecycleIsSessions(input)) return null;
  if (!input.devServerRunning || input.userStopped) return null;
  const previewServerUrl = httpOrigin(input.previewUrl);
  if (!previewServerUrl) return null;
  return {
    ...session,
    key: `${session.sessionKey}::${previewServerUrl}`,
    previewServerUrl,
  };
}

/** This session's own sandbox serves (`running`, not stopped). */
export function codingSessionServing(
  session: CodingSession | null,
  input: CodingSessionDraftInput,
): boolean {
  return (
    !!session &&
    lifecycleIsSessions(input) &&
    input.devServerRunning &&
    !input.userStopped
  );
}

/** The person stopped this session's own sandbox: clear its draft's preview. */
export function codingSessionStopped(
  session: CodingSession | null,
  input: CodingSessionDraftInput,
): boolean {
  return !!session && input.userStopped && lifecycleIsSessions(input);
}

interface EditorToolCall {
  name: string;
  arguments: Record<string, string | boolean | null>;
}

/**
 * `create_draft` (idempotent), then `update_draft` with the preview origin and
 * `trustHost: false`: the editor saves the draft's address but never writes
 * its host into the site's public `previewHosts` (`latest.json`, readable
 * without auth). A sandbox's address is public, guarded only by its random
 * name, and its dev server serves the repository's source.
 */
export function codingSessionDraftCalls(
  target: CodingSessionDraft,
): [create: EditorToolCall, update: EditorToolCall] {
  const draft = { org: target.org, site: target.site, draft: target.draft };
  return [
    { name: CREATE_DRAFT_TOOL, arguments: draft },
    {
      name: UPDATE_DRAFT_TOOL,
      arguments: {
        ...draft,
        previewServerUrl: target.previewServerUrl,
        trustHost: false,
      },
    },
  ];
}

/** `update_draft` clearing the draft's preview, once its sandbox is gone. */
export function codingSessionClearCall(
  session: Pick<CodingSession, "org" | "site" | "draft">,
): EditorToolCall {
  return {
    name: UPDATE_DRAFT_TOOL,
    arguments: {
      org: session.org,
      site: session.site,
      draft: session.draft,
      previewServerUrl: null,
    },
  };
}

interface ListedTool {
  name: string;
  _meta?: Record<string, unknown>;
}

/** The listed name of an editor tool, namespaced or not; null when absent. */
export function listedToolName(
  tools: readonly ListedTool[],
  name: string,
): string | null {
  const tool =
    tools.find((t) => t.name === name) ??
    tools.find(
      (t) => stripToolNamespace(t.name, getGatewayClientId(t._meta)) === name,
    );
  return tool?.name ?? null;
}

export type CodingSessionDraftOutcome =
  | { kind: "wired" }
  /** The person may not point a draft's preview (`editor:settings.write`). */
  | { kind: "forbidden"; message: string }
  /** The editor refused the arguments: one without `trustHost` (an older
   *  deployment) rejects the unknown key. Never retried without it, so no
   *  host is published. */
  | { kind: "unsupported"; message: string }
  /** `permanent`: retrying cannot help (the editor lacks the tool). */
  | { kind: "failed"; message: string; permanent?: true };

function resultText(result: CallToolResult): string {
  return (result.content ?? [])
    .flatMap((item) => (item.type === "text" ? [item.text] : []))
    .join("\n")
    .trim();
}

/** The result's structured answer, or its text read as JSON. */
function resultObject(result: CallToolResult): Record<string, unknown> | null {
  const structured = result.structuredContent;
  if (structured && typeof structured === "object") return structured;
  try {
    const parsed: unknown = JSON.parse(resultText(result));
    return parsed && typeof parsed === "object" && !Array.isArray(parsed)
      ? (parsed as Record<string, unknown>)
      : null;
  } catch {
    return null;
  }
}

const FORBIDDEN =
  /forbidden|permission|not allowed|unauthori[sz]ed|editor:settings\.write|\b403\b/i;
const ALREADY_EXISTS = /already exists|\b409\b/i;

function failure(
  tool: string,
  result: CallToolResult,
): Exclude<CodingSessionDraftOutcome, { kind: "wired" }> {
  const message = resultText(result) || `${tool} failed`;
  // Wrong arguments: retrying the same call cannot help.
  if (
    resultObject(result)?.code === "invalid_arguments" ||
    /\binvalid_arguments\b/.test(message)
  ) {
    return tool === UPDATE_DRAFT_TOOL
      ? {
          kind: "unsupported",
          message: `${tool} refused its arguments (an editor without trustHost?); nothing was published: ${message}`,
        }
      : { kind: "failed", message, permanent: true };
  }
  return FORBIDDEN.test(message)
    ? { kind: "forbidden", message }
    : { kind: "failed", message };
}

/** `create_draft`'s answer: a draft that already exists is fine. */
export function readCreateDraftResult(
  result: CallToolResult,
): CodingSessionDraftOutcome {
  if (!result.isError) return { kind: "wired" };
  if (ALREADY_EXISTS.test(resultText(result))) return { kind: "wired" };
  return failure(CREATE_DRAFT_TOOL, result);
}

/**
 * `update_draft`'s answer. The editor saves the address, then writes the
 * sandbox's host into the live release's trusted hosts and reports that as
 * `previewHosts: { ok: true, state } | { ok: false, error }`. When that write
 * failed, the draft's preview would not render, so the wiring failed (setting
 * the address again retries it).
 */
export function readUpdateDraftResult(
  result: CallToolResult,
): CodingSessionDraftOutcome {
  if (result.isError) return failure(UPDATE_DRAFT_TOOL, result);
  const previewHosts = resultObject(result)?.previewHosts;
  if (
    typeof previewHosts === "object" &&
    previewHosts !== null &&
    "ok" in previewHosts &&
    previewHosts.ok === false
  ) {
    const error =
      "error" in previewHosts && typeof previewHosts.error === "string"
        ? ` (${previewHosts.error})`
        : "";
    return {
      kind: "failed",
      message: `${UPDATE_DRAFT_TOOL}: the sandbox's host is not trusted yet${error}`,
    };
  }
  return { kind: "wired" };
}

/** A draft as `list_drafts` lists it; only the fields read here. */
export interface ListedDraft {
  name: string;
  createdBy?: unknown;
  previewServerUrl?: unknown;
  trustHost?: unknown;
}

/** `list_drafts`'s drafts, or none when the answer is not a list. */
export function readListedDrafts(result: CallToolResult): ListedDraft[] {
  if (result.isError) return [];
  const drafts = resultObject(result)?.drafts;
  if (!Array.isArray(drafts)) return [];
  return drafts.flatMap((draft) =>
    draft && typeof draft === "object" && typeof draft.name === "string"
      ? [draft as ListedDraft]
      : [],
  );
}

/**
 * The preview origins of the sandboxes the project records
 * (`metadata.sandboxMap[user][branch]["agent-sandbox"].previewUrl`), for
 * anyone: a sandbox Studio still records counts as alive, since the web knows
 * no status for a session other than the open one.
 */
export function recordedSandboxOrigins(
  projectMetadata: unknown,
  /** Sandboxes the page knows of besides (the open session's). */
  alsoLive: readonly (string | null)[] = [],
): Set<string> {
  const origins = new Set<string>();
  for (const url of alsoLive) {
    const origin = httpOrigin(url);
    if (origin) origins.add(origin);
  }
  const map =
    projectMetadata && typeof projectMetadata === "object"
      ? (projectMetadata as Record<string, unknown>).sandboxMap
      : null;
  if (!map || typeof map !== "object") return origins;
  for (const branches of Object.values(map)) {
    if (!branches || typeof branches !== "object") continue;
    for (const cell of Object.values(branches)) {
      const origin = httpOrigin(
        parseBranchMap(cell)["agent-sandbox"]?.previewUrl,
      );
      if (origin) origins.add(origin);
    }
  }
  return origins;
}

/**
 * The person's own coding-session drafts whose sandbox is gone, at most
 * `limit`: drafts they created whose address keeps its host out of the public
 * release (`trustHost: false`, which only a coding session sets) and points at
 * an origin no recorded sandbox has (`liveOrigins`). The open session's draft
 * is never one of them: its own wiring owns it.
 */
export function staleSessionDrafts(input: {
  drafts: readonly ListedDraft[];
  userId: string;
  liveOrigins: ReadonlySet<string>;
  activeDraft: string | null;
  limit: number;
}): string[] {
  return input.drafts
    .filter((draft) => {
      if (draft.name === input.activeDraft) return false;
      if (draft.createdBy !== input.userId || draft.trustHost !== false) {
        return false;
      }
      const origin = httpOrigin(draft.previewServerUrl);
      return !!origin && !input.liveOrigins.has(origin);
    })
    .slice(0, input.limit)
    .map((draft) => draft.name);
}

/** The draft is listed without an address: someone cleared it. */
export function draftAddressCleared(
  drafts: readonly ListedDraft[],
  name: string,
): boolean {
  const draft = drafts.find((d) => d.name === name);
  return !!draft && !httpOrigin(draft.previewServerUrl);
}

/** `list_drafts` for the site. */
export function listDraftsCall(at: {
  org: string;
  site: string;
}): EditorToolCall {
  return { name: LIST_DRAFTS_TOOL, arguments: { org: at.org, site: at.site } };
}
