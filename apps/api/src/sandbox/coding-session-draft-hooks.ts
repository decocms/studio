/**
 * Where a coding session ends on a path Studio sees: its sandbox stopped
 * (`SANDBOX_DELETE`), its chat archived or deleted. Each clears the session's
 * draft preview (`clearCodingSessionDraft`) when the caller is the sandbox's
 * owner, with the caller's own credential (`callerEditorOpener`); anyone
 * else's action leaves it. Never awaited by the caller, never throws. A
 * sandbox reaped while idle is cleared by its owner's own browser the next
 * time they open the Site Editor (apps/web `useStaleSessionDraftCleanup`).
 */

import { readThreadRuntime } from "@decocms/shared/thread/session-runtime";
import { getUserId, type StudioContext } from "@/core/studio-context";
import type { Thread } from "@/storage/types";
import { readSandboxMap, resolveVm } from "@/tools/sandbox/sandbox-map";
import {
  clearCodingSessionDraft,
  type CodingSessionDraftTarget,
  codingSessionDraftTarget,
  type OpenOwnerEditor,
} from "./coding-session-draft-cleanup";
import { callerEditorOpener } from "./caller-editor";

function log(where: string, error: unknown) {
  console.warn(
    `[coding-session-draft] ${where}: ${error instanceof Error ? error.message : String(error)}`,
  );
}

/** A stopped sandbox's draft; `previewUrl` read before its entry was removed. */
export async function clearStoppedSandboxDraft(
  ctx: StudioContext,
  input: {
    projectMetadata: unknown;
    ownerId: string;
    branch: string;
    previewUrl: string | null | undefined;
  },
  openEditor: OpenOwnerEditor = callerEditorOpener(ctx),
): Promise<void> {
  try {
    const organization = ctx.organization;
    if (!organization?.slug || getUserId(ctx) !== input.ownerId) return;
    const target = codingSessionDraftTarget({
      organizationId: organization.id,
      orgSlug: organization.slug,
      ownerId: input.ownerId,
      branch: input.branch,
      projectMetadata: input.projectMetadata,
      previewUrl: input.previewUrl,
    });
    if (target) await clearCodingSessionDraft(target, openEditor);
  } catch (error) {
    log("stop", error);
  }
}

/**
 * Whether another chat of the same person still works on `branch` in the
 * project: it shares the sandbox (one per person and branch), so its draft
 * stays.
 */
export async function branchStillInUse(
  ctx: Pick<StudioContext, "db">,
  thread: Pick<
    Thread,
    "id" | "organization_id" | "virtual_mcp_id" | "branch" | "created_by"
  >,
): Promise<boolean> {
  if (!thread.branch) return false;
  const other = await ctx.db
    .selectFrom("threads")
    .select("id")
    .where("organization_id", "=", thread.organization_id)
    .where("virtual_mcp_id", "=", thread.virtual_mcp_id)
    .where("created_by", "=", thread.created_by)
    .where("branch", "=", thread.branch)
    .where("id", "!=", thread.id)
    .where((eb) => eb.or([eb("hidden", "is", null), eb("hidden", "=", false)]))
    .limit(1)
    .executeTakeFirst();
  return !!other;
}

type SessionThread = Pick<
  Thread,
  | "id"
  | "organization_id"
  | "virtual_mcp_id"
  | "branch"
  | "created_by"
  | "metadata"
>;

/**
 * The draft an archived or deleted chat may have wired: only a coding session
 * (`runtime` sandbox) whose owner still has a sandbox recorded on its branch.
 */
export function threadSessionDraftTarget(input: {
  organization: { id: string; slug?: string | null };
  thread: SessionThread;
  project: { organization_id: string | null; metadata: unknown } | null;
}): CodingSessionDraftTarget | null {
  const { organization, thread, project } = input;
  if (!organization.slug || !thread.branch) return null;
  if (!project || project.organization_id !== organization.id) return null;
  const metadata = project.metadata as Parameters<typeof readThreadRuntime>[1];
  if (readThreadRuntime(thread.metadata, metadata) !== "sandbox") return null;
  const entry = resolveVm(
    readSandboxMap((project.metadata ?? {}) as Record<string, unknown>),
    thread.created_by,
    thread.branch,
  );
  return codingSessionDraftTarget({
    organizationId: organization.id,
    orgSlug: organization.slug,
    ownerId: thread.created_by,
    branch: thread.branch,
    projectMetadata: project.metadata,
    previewUrl: entry?.previewUrl,
  });
}

/** An archived or deleted chat's draft, when it was a coding session. */
export async function clearThreadSessionDraft(
  ctx: StudioContext,
  thread: SessionThread,
  openEditor: OpenOwnerEditor = callerEditorOpener(ctx),
): Promise<void> {
  try {
    const organization = ctx.organization;
    // Only the chat's owner clears its draft, as themselves.
    if (!organization || getUserId(ctx) !== thread.created_by) return;
    const project = await ctx.storage.virtualMcps.findById(
      thread.virtual_mcp_id,
    );
    const target = threadSessionDraftTarget({ organization, thread, project });
    if (!target || (await branchStillInUse(ctx, thread))) return;
    await clearCodingSessionDraft(target, openEditor);
  } catch (error) {
    log("chat", error);
  }
}
