/**
 * Editor v8: a coding session's sandbox, previewed in the deco Editor app.
 *
 * The Site Editor of an Editor v8 project is the deco Editor MCP App, which
 * previews a hosted-CMS draft on the draft's `previewServerUrl`. A coding
 * session runs the site's code in a sandbox on the thread's branch, so Studio
 * points a draft named after that branch at the sandbox's dev server
 * (`create_draft`, then `update_draft { previewServerUrl }`) and, once that
 * succeeded, names the draft in the app's host context (`project.draft`), so
 * the open editor switches to it. Everything here is pure; the calls are made
 * by `useCodingSessionDraft`.
 */

import {
  getGatewayClientId,
  stripToolNamespace,
} from "@decocms/mcp-utils/aggregate";
import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js";
import type { ThreadRuntime } from "@decocms/shared/thread/session-runtime";
import { EDITOR_APP_TOOL } from "@/components/sidebar/editor-app-routes";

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
  branch: string | null;
  /** The sandbox's public dev-server URL (`sandboxMap[user][branch]`). */
  previewUrl: string | null;
  /** The sandbox reported its dev server `running`. */
  devServerRunning: boolean;
  org: string;
  site: string | null | undefined;
}

/** The draft a coding session's preview is wired to. */
export interface CodingSessionDraft {
  /** One wiring per (thread, sandbox origin): a new sandbox handle rewires. */
  key: string;
  org: string;
  site: string;
  draft: string;
  previewServerUrl: string;
}

/** An http(s) URL's origin, or null. */
function httpOrigin(url: string | null | undefined): string | null {
  if (!url) return null;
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
 * The draft to wire, or null when the open app is not the Editor v8 Site
 * Editor, the session is not a coding session, or its sandbox is not serving
 * yet. Null keeps the editor on whatever draft it opens by itself.
 */
export function codingSessionDraft(
  input: CodingSessionDraftInput,
): CodingSessionDraft | null {
  if (!input.editorV8 || input.appToolName !== EDITOR_APP_TOOL) return null;
  if (input.runtime !== "sandbox") return null;
  if (!input.threadId || !input.branch || !input.site) return null;
  if (!input.devServerRunning) return null;
  const previewServerUrl = httpOrigin(input.previewUrl);
  if (!previewServerUrl) return null;
  return {
    key: `${input.threadId}::${previewServerUrl}`,
    org: input.org,
    site: input.site,
    draft: input.branch,
    previewServerUrl,
  };
}

interface EditorToolCall {
  name: string;
  arguments: Record<string, string>;
}

/** `create_draft` (idempotent), then `update_draft` with the preview origin. */
export function codingSessionDraftCalls(
  target: CodingSessionDraft,
): [create: EditorToolCall, update: EditorToolCall] {
  const draft = { org: target.org, site: target.site, draft: target.draft };
  return [
    { name: CREATE_DRAFT_TOOL, arguments: draft },
    {
      name: UPDATE_DRAFT_TOOL,
      arguments: { ...draft, previewServerUrl: target.previewServerUrl },
    },
  ];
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
  | { kind: "failed"; message: string };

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
