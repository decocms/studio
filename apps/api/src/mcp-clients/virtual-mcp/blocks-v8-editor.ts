/**
 * The deco Editor tools a Blocks v8 project's chat gets without anyone adding
 * the editor connection to the project.
 *
 * A Blocks v8 site's content lives in the editor's drafts, and the chat's
 * prompt (`HOSTED_V8_CONTENT_RULES`) hands each content change to the editor
 * open next to the chat with `edit_open_draft`. That tool lives on the org's
 * well-known editor connection (`editor_<org>`), which no project lists by
 * itself, so the chat had no such tool ("Unknown tool: edit_open_draft").
 *
 * Only `edit_open_draft`, on purpose: it writes nothing and needs no editor app
 * token (the open editor frame saves the change with the person's own session),
 * while the editor's CMS tools (`content_rpc`, `publish`, ...) are exactly what
 * a chat run must not call. No run is sent an editor app token
 * (`connectionAppToken` in mcp-clients/outbound/headers.ts).
 */

import { isBlocksV8Project } from "@decocms/shared/blocks-major";
import { listsAllow } from "@decocms/shared/auth/permission-list";
import { getEditorConnectionId } from "@decocms/shared/sdk";
import type { VirtualMCPEntity } from "../../tools/virtual/schema";

/** decocms/editor `src/handoff.ts` `HANDOFF_TOOL`. */
const EDIT_OPEN_DRAFT_TOOL = "edit_open_draft";

/** The editor tools a Blocks v8 chat gets. */
export const BLOCKS_V8_EDITOR_TOOLS: readonly string[] = [EDIT_OPEN_DRAFT_TOOL];

/**
 * The editor connection entry to graft onto a Blocks v8 project, or null when
 * the project is not Blocks v8, has no org, or already lists the editor
 * connection itself (its own selection then stands). Pure, so the
 * inject/skip decision is unit-tested without a StudioContext. Whether the
 * connection exists (an "Editor v8" project in the org and an allowlisted
 * editor origin) is the connection storage's answer, read by the caller.
 */
export function blocksV8EditorConnection(
  virtualMcp: Pick<
    VirtualMCPEntity,
    "organization_id" | "metadata" | "connections"
  >,
): VirtualMCPEntity["connections"][number] | null {
  if (!virtualMcp.organization_id) return null;
  if (!isBlocksV8Project(virtualMcp.metadata)) return null;
  const editorId = getEditorConnectionId(virtualMcp.organization_id);
  if (virtualMcp.connections.some((c) => c.connection_id === editorId)) {
    return null;
  }
  return {
    connection_id: editorId,
    selected_tools: [...BLOCKS_V8_EDITOR_TOOLS],
    selected_resources: null,
    selected_prompts: null,
  };
}

/**
 * A run key's grants with the editor connection's entry narrowed to
 * {@link BLOCKS_V8_EDITOR_TOOLS}: kept only for the tools the dispatcher's own
 * grant allows, dropped when it allows none. Other entries are untouched.
 */
export function narrowEditorGrant(
  grants: Record<string, string[]>,
  editorId: string,
): Record<string, string[]> {
  const granted = grants[editorId];
  if (!granted) return grants;
  const { [editorId]: _editor, ...rest } = grants;
  const allowed = BLOCKS_V8_EDITOR_TOOLS.filter((tool) =>
    listsAllow([granted], tool),
  );
  return allowed.length > 0 ? { ...rest, [editorId]: allowed } : rest;
}
