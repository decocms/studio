/**
 * The deco Editor, called as a sandbox's owner from a path that has no request
 * of theirs (a sweep, a teammate's delete): `openOwnerEditor`.
 *
 * The editor takes an app token, which Studio issues only to a person's own
 * credential (`appTokenSubject`): a session, an OAuth token, or an API key
 * bound to one organization. So this mints the owner a short-lived API key,
 * bound to the organization and narrowed to the editor and CMS permissions
 * the owner's role grants (the same narrowing a run's key gets,
 * `cmsKeyGrantsFor`), authenticates with it through the normal request path,
 * and calls the org's editor connection, whose outbound headers carry the app
 * token `issueAppToken` mints for that key. The key is deleted on close and
 * expires on its own in five minutes.
 */

import type { Kysely } from "kysely";
import { EDITOR_PERMISSIONS } from "@decocms/shared/app-catalog";
import { getEditorConnectionId } from "@decocms/shared/sdk";
import { CMS_PERMISSIONS } from "@decocms/shared/tools/registry-metadata";
import { auth } from "@/auth";
import { ContextFactory } from "@/core/context-factory";
import { getPublicUrl } from "@/core/server-constants";
import { deleteApiKeyForOrganization } from "@/core/sessionless-api-keys";
import { cmsKeyGrantsFor } from "@/harnesses/org-mcp-grants";
import { dispatcherAuthority } from "@/harnesses/sandbox-dispatch-client";
import { clientFromConnection } from "@/mcp-clients/client";
import type { Database } from "@/storage/types";
import { buildOrgContext } from "@/tools/task-board/org-context";
import type {
  CodingSessionDraftTarget,
  OpenOwnerEditor,
} from "./coding-session-draft-cleanup";

/** What reading a draft and clearing its preview address needs. */
const OWNER_EDITOR_KEYS = [
  CMS_PERMISSIONS.read,
  CMS_PERMISSIONS.write,
  EDITOR_PERMISSIONS.siteRead,
  EDITOR_PERMISSIONS.draftWrite,
  EDITOR_PERMISSIONS.settingsWrite,
] as const;

/** The minimum Better Auth allows (`keyExpiration.minExpiresIn`). */
const KEY_LIFETIME_SECONDS = 5 * 60;

/** `openOwnerEditor` over `db`. */
export function ownerEditorOpener(db: Kysely<Database>): OpenOwnerEditor {
  return (target) => openOwnerEditor(db, target);
}

async function openOwnerEditor(
  db: Kysely<Database>,
  target: CodingSessionDraftTarget,
) {
  const { organizationId, ownerId } = target;
  const orgCtx = await buildOrgContext(db, organizationId);
  if (!orgCtx) return null;
  // Resolved only while the org has an Editor v8 project and an allowlisted
  // editor origin; absent otherwise, and then nothing is called.
  const editor = await orgCtx.storage.connections
    .findById(getEditorConnectionId(organizationId), organizationId)
    .catch(() => null);
  if (!editor || editor.status !== "active") return null;

  const authority = await dispatcherAuthority(db, organizationId, ownerId);
  if (!authority.role) return null;
  const self = cmsKeyGrantsFor({ ...authority, keys: OWNER_EDITOR_KEYS });
  if (!self.includes(EDITOR_PERMISSIONS.settingsWrite)) return null;

  const key = await auth.api.createApiKey({
    body: {
      name: "site-editor-draft-cleanup",
      userId: ownerId,
      permissions: { self },
      expiresIn: KEY_LIFETIME_SECONDS,
      rateLimitEnabled: false,
      metadata: {
        organization: { id: organizationId },
        purpose: "site-editor-draft-cleanup",
      },
    },
  });
  const dropKey = () =>
    deleteApiKeyForOrganization(auth, organizationId, key.id).catch(() => {});
  try {
    const ctx = await ContextFactory.create(
      new Request(`${getPublicUrl()}/api/${target.orgSlug}/mcp`, {
        headers: { authorization: `Bearer ${key.key}` },
      }),
    );
    const client = await clientFromConnection(editor, ctx, false);
    return {
      client,
      close: async () => {
        await client.close().catch(() => {});
        await dropKey();
      },
    };
  } catch (error) {
    await dropKey();
    throw error;
  }
}
