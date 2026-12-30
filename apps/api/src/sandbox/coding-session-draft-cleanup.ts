/**
 * Editor v8: clearing the preview of a coding session's draft once its sandbox
 * is gone.
 *
 * In a project whose Site Editor is the deco Editor app, the web points a
 * hosted-CMS draft named after the session's branch at the session's sandbox
 * (`update_draft { previewServerUrl: <sandbox origin>, trustHost: false }`,
 * apps/web `useCodingSessionDraft`). When the session is abandoned (the
 * sandbox stopped or reaped, the chat archived or deleted), the draft would
 * keep previewing that dead origin. This clears it with
 * `update_draft { previewServerUrl: null }`, as the sandbox's owner, and only
 * while the draft still points at that sandbox: a newer session on the same
 * branch keeps its own address.
 *
 * Best effort by construction: nothing here throws, failures are logged and
 * retried a bounded number of times, and callers never await it on a path
 * that must not wait (a stop, a delete).
 */

import { isEditorV8Project } from "@decocms/shared/editor-v8";
import { siteEditorDraftName } from "@decocms/shared/site-editor-draft";
import { retry } from "@decocms/shared/std";
import type { Client } from "@modelcontextprotocol/sdk/client/index.js";
import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js";

/** A draft that may point at one sandbox, and who may clear it. */
export interface CodingSessionDraftTarget {
  organizationId: string;
  orgSlug: string;
  /** The sandbox's owner: the editor is called as them. */
  ownerId: string;
  site: string;
  draft: string;
  /** The sandbox's preview origin. */
  origin: string;
}

/** An http(s) URL's origin, or null. */
function httpOrigin(url: unknown): string | null {
  if (typeof url !== "string" || !url) return null;
  try {
    const parsed = new URL(url);
    return parsed.protocol === "https:" || parsed.protocol === "http:"
      ? parsed.origin
      : null;
  } catch {
    return null;
  }
}

function siteSlugOf(metadata: unknown): string | null {
  if (!metadata || typeof metadata !== "object") return null;
  const slug = (metadata as Record<string, unknown>).siteSlug;
  return typeof slug === "string" && slug.trim() ? slug.trim() : null;
}

/**
 * The draft a sandbox's session may have wired, or null: only in an Editor v8
 * project with a site, for a branch that names a draft
 * (`siteEditorDraftName`), and a sandbox with an http(s) preview.
 */
export function codingSessionDraftTarget(input: {
  organizationId: string;
  orgSlug: string;
  ownerId: string;
  branch: string | null | undefined;
  projectMetadata: unknown;
  previewUrl: unknown;
}): CodingSessionDraftTarget | null {
  const metadata = input.projectMetadata as object | null | undefined;
  if (!isEditorV8Project(metadata)) return null;
  const site = siteSlugOf(metadata);
  const draft = siteEditorDraftName(input.branch);
  const origin = httpOrigin(input.previewUrl);
  if (!site || !draft || !origin || !input.orgSlug) return null;
  return {
    organizationId: input.organizationId,
    orgSlug: input.orgSlug,
    ownerId: input.ownerId,
    site,
    draft,
    origin,
  };
}

/** An MCP client on the deco Editor acting as the sandbox's owner. */
export interface OwnerEditor {
  client: Pick<Client, "callTool">;
  /** Releases the client and the owner's short-lived credential. */
  close(): Promise<void>;
}

/** Null when the org has no editor connection, or the owner may not use it. */
export type OpenOwnerEditor = (
  target: CodingSessionDraftTarget,
) => Promise<OwnerEditor | null>;

export type CodingSessionDraftCleanup =
  | "cleared"
  /** The draft points elsewhere (a newer session) or nowhere. */
  | "not-ours"
  | "no-draft"
  | "no-editor"
  | "refused"
  | "failed";

/** An editor answer worth another attempt (a 5xx, a 429, a lost call). */
class TransientEditorError extends Error {}
/** An editor answer that another attempt cannot change (a 4xx). */
class EditorRefusal extends Error {
  constructor(
    readonly status: number,
    message: string,
  ) {
    super(message);
  }
}

function resultText(result: CallToolResult): string {
  return (result.content ?? [])
    .flatMap((item) => (item.type === "text" ? [item.text] : []))
    .join("\n")
    .trim();
}

/** The editor's error status (`structuredContent.status`), or null. */
function errorStatus(result: CallToolResult): number | null {
  const status = (result.structuredContent as { status?: unknown } | undefined)
    ?.status;
  return typeof status === "number" ? status : null;
}

async function call(
  editor: OwnerEditor,
  name: string,
  args: Record<string, unknown>,
): Promise<CallToolResult> {
  let result: CallToolResult;
  try {
    result = (await editor.client.callTool({
      name,
      arguments: args,
    })) as CallToolResult;
  } catch (error) {
    throw new TransientEditorError(
      `${name}: ${error instanceof Error ? error.message : String(error)}`,
    );
  }
  if (!result.isError) return result;
  const status = errorStatus(result);
  const message = `${name}: ${resultText(result) || "failed"}`;
  if (status !== null && status >= 400 && status < 500 && status !== 429) {
    throw new EditorRefusal(status, message);
  }
  throw new TransientEditorError(message);
}

/** The draft's own preview address, from `get_draft`. */
function draftPreviewServerUrl(result: CallToolResult): unknown {
  const structured = result.structuredContent;
  if (structured && typeof structured === "object") {
    return (structured as Record<string, unknown>).previewServerUrl;
  }
  try {
    const parsed: unknown = JSON.parse(resultText(result));
    return parsed && typeof parsed === "object"
      ? (parsed as Record<string, unknown>).previewServerUrl
      : undefined;
  } catch {
    return undefined;
  }
}

async function clearOnce(
  editor: OwnerEditor,
  target: CodingSessionDraftTarget,
): Promise<CodingSessionDraftCleanup> {
  const at = { org: target.orgSlug, site: target.site, draft: target.draft };
  let found: CallToolResult;
  try {
    found = await call(editor, "get_draft", at);
  } catch (error) {
    if (error instanceof EditorRefusal && error.status === 404) {
      return "no-draft";
    }
    throw error;
  }
  if (httpOrigin(draftPreviewServerUrl(found)) !== target.origin) {
    return "not-ours";
  }
  await call(editor, "update_draft", { ...at, previewServerUrl: null });
  return "cleared";
}

export interface ClearCodingSessionDraftOptions {
  /** Attempts on a transient editor failure. */
  maxAttempts?: number;
  minTimeout?: number;
  maxTimeout?: number;
}

/**
 * Clears `target`'s draft preview when it still points at the sandbox. Never
 * throws.
 */
export async function clearCodingSessionDraft(
  target: CodingSessionDraftTarget,
  openEditor: OpenOwnerEditor,
  options: ClearCodingSessionDraftOptions = {},
): Promise<CodingSessionDraftCleanup> {
  const where = `${target.site}/${target.draft}`;
  let editor: OwnerEditor | null;
  try {
    editor = await openEditor(target);
  } catch (error) {
    console.warn(
      `[coding-session-draft] could not reach the editor for ${where}: ${
        error instanceof Error ? error.message : String(error)
      }`,
    );
    return "failed";
  }
  if (!editor) return "no-editor";
  try {
    return await retry(() => clearOnce(editor, target), {
      maxAttempts: options.maxAttempts ?? 3,
      minTimeout: options.minTimeout ?? 500,
      maxTimeout: options.maxTimeout ?? 4000,
      isRetriable: (error) => error instanceof TransientEditorError,
    });
  } catch (error) {
    const cause = error instanceof Error && error.cause ? error.cause : error;
    const refused = cause instanceof EditorRefusal;
    console.warn(
      `[coding-session-draft] could not clear the preview of ${where}: ${
        cause instanceof Error ? cause.message : String(cause)
      }`,
    );
    return refused ? "refused" : "failed";
  } finally {
    await editor.close().catch(() => {});
  }
}
