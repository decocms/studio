/**
 * The deco Editor as the request's own caller, for `clearCodingSessionDraft`:
 * only when the caller is the sandbox's owner, through the org's editor
 * connection, whose outbound headers carry the caller's own app token
 * (`connectionAppToken`). Studio issues no credential for anyone else here:
 * an app token is only ever a person's own (`appTokenSubject`), so a draft is
 * cleared by its owner or not at all.
 */

import { getEditorConnectionId } from "@decocms/shared/sdk";
import { getUserId, type StudioContext } from "@/core/studio-context";
import { clientFromConnection } from "@/mcp-clients/client";
import type { OpenOwnerEditor } from "./coding-session-draft-cleanup";

export function callerEditorOpener(ctx: StudioContext): OpenOwnerEditor {
  return async (target) => {
    if (getUserId(ctx) !== target.ownerId) return null;
    if (ctx.organization?.id !== target.organizationId) return null;
    // Resolved only while the org has an Editor v8 project and an allowlisted
    // editor origin; absent otherwise, and then nothing is called.
    const editor = await ctx.storage.connections
      .findById(
        getEditorConnectionId(target.organizationId),
        target.organizationId,
      )
      .catch(() => null);
    if (!editor || editor.status !== "active") return null;
    const client = await clientFromConnection(editor, ctx, false);
    return { client, close: () => client.close() };
  };
}
