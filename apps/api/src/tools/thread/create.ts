/**
 * COLLECTION_THREADS_CREATE Tool
 *
 * Create a new thread for a virtual MCP.
 *
 * Runtime: ALWAYS stamped here, once. `data.runtime` wins when given and is
 * honored verbatim (never validated against project state); otherwise the
 * project's Fast Preview capability picks the default. Immutable afterwards —
 * see `update.ts`.
 *
 * Branch resolution (only meaningful when the vMCP has a repository):
 * honor `data.branch`, else the most-recently-touched `sandboxMap[userId]`
 * branch (warm sandbox; skipped when chats run in sandboxes), else
 * `generateBranchName` (`<user-slug>-<timestamp>`).
 * A `runtime: "sandbox"` coding session deliberately shares the caller's
 * branch — it continues the CMS draft; the two runtimes are told apart by the
 * thread's own stamp, never by the branch.
 *
 * Step 2 only sees sandboxes that finished provisioning — `setSandboxMapEntry`
 * runs after `provider.ensure` returns. So a SANDBOX_START in flight is
 * invisible here and step 3 mints a sibling branch; the frontend must never
 * auto-start without a branch (see `shouldAutoStart`).
 *
 * Threads created on a vMCP without a repository always get `branch = null`.
 *
 * Idempotent on `id` collisions (storage uses INSERT … ON CONFLICT DO NOTHING).
 */

import { z } from "zod";
import { posthog } from "../../posthog";
import { defineTool } from "../../core/define-tool";
import {
  getUserId,
  requireAuth,
  requireOrganization,
} from "../../core/studio-context";
import {
  normalizeThreadForResponse,
  requireOwnedVirtualMcp,
  type RepositoryMetadata,
} from "./helpers";
import {
  ThreadCreateDataSchema,
  ThreadEntitySchema,
} from "@decocms/shared/thread/schema";
import {
  defaultThreadRuntime,
  type VmcpRuntimeMetadata,
} from "@decocms/shared/thread/session-runtime";
import { generatePrefixedId } from "@decocms/shared/utils/generate-id";
import {
  branchUserLabel,
  generateBranchName,
  isBlogDraftBranch,
} from "@decocms/shared/branch-name";
import { AGENT_SANDBOX_KIND } from "../sandbox/sandbox-map";
import { startThreadSandbox } from "../../harnesses/sandbox-only-chats";
import { agentSandboxEnabled, getSettings } from "../../settings";
import { threadHiddenByRunScope } from "./run-scope";

const CreateInputSchema = z.object({
  data: ThreadCreateDataSchema.describe(
    "Data for the new thread (id is auto-generated if not provided)",
  ),
});

export type CreateThreadInput = z.infer<typeof CreateInputSchema>;

const CreateOutputSchema = z.object({
  item: ThreadEntitySchema.describe("The created thread entity"),
});

type SandboxMapMeta = {
  sandboxMap?: Record<
    string,
    Record<string, Record<string, { createdAt?: number }>>
  >;
};

/**
 * Pick the user's most-recently-touched hosted branch from sandboxMap. Native
 * desktop siblings are not routable by the API and cannot warm a hosted chat.
 * A Blog draft is never offered: a chat that names no branch is not Blog work.
 */
export function pickWarmBranchFromSandboxMap(
  sandboxMap: SandboxMapMeta["sandboxMap"],
  userId: string,
): string | undefined {
  const branchMap = sandboxMap?.[userId];
  if (!branchMap) return undefined;
  const sorted = Object.entries(branchMap)
    .filter(
      ([branch, kinds]) =>
        AGENT_SANDBOX_KIND in kinds && !isBlogDraftBranch(branch),
    )
    .sort(
      ([, aKinds], [, bKinds]) =>
        (bKinds[AGENT_SANDBOX_KIND]?.createdAt ?? 0) -
        (aKinds[AGENT_SANDBOX_KIND]?.createdAt ?? 0),
    );
  return sorted[0]?.[0];
}

export const COLLECTION_THREADS_CREATE = defineTool({
  name: "COLLECTION_THREADS_CREATE",
  description: "Create a new thread for organizing messages and conversations.",
  annotations: {
    title: "Create Thread",
    readOnlyHint: false,
    destructiveHint: true,
    idempotentHint: true,
    openWorldHint: false,
  },
  inputSchema: CreateInputSchema,
  outputSchema: CreateOutputSchema,

  handler: async (input, ctx) => {
    requireAuth(ctx);
    const organization = requireOrganization(ctx);
    await ctx.access.check();

    const userId = getUserId(ctx);
    if (!userId) {
      throw new Error("User ID required to create thread");
    }

    const { data } = input;
    const taskId = data.id ?? generatePrefixedId("thrd");
    // Creating an existing id returns that thread: under a run's scope, one
    // it doesn't read answers as another org's id does.
    if (data.id && (await threadHiddenByRunScope(ctx, data.id))) {
      if (await ctx.storage.threads.get(data.id)) {
        throw new Error(`Thread id "${data.id}" is already in use`);
      }
    }

    const vmcp = await requireOwnedVirtualMcp(
      ctx.storage.virtualMcps,
      data.virtual_mcp_id,
      organization.id,
    );

    // The runtime stamp reads the stored metadata, the "Blocks v8 site"
    // switch included (an org admin's): no repository read.
    const metadata = (vmcp.metadata ?? null) as
      | (RepositoryMetadata & SandboxMapMeta & VmcpRuntimeMetadata)
      | null
      | undefined;
    const repository = metadata?.repository;
    let branch: string | null = null;
    const sandboxOnlyChats = agentSandboxEnabled();
    if (repository) {
      // Sandbox-only chats get one sandbox each, so none inherits a warm one.
      const warmBranch = sandboxOnlyChats
        ? undefined
        : pickWarmBranchFromSandboxMap(metadata?.sandboxMap, userId);
      branch =
        data.branch ??
        warmBranch ??
        generateBranchName(branchUserLabel(ctx.auth.user));
    }

    const result = await ctx.storage.threads.create({
      id: taskId,
      organization_id: organization.id,
      title: data.title,
      description: data.description,
      virtual_mcp_id: data.virtual_mcp_id,
      branch,
      created_by: userId,
      metadata: { runtime: data.runtime ?? defaultThreadRuntime(metadata) },
    });

    // Skip on a replayed/idempotent call (same id already existed) — the
    // conflict path returns the pre-existing row, and firing again would
    // double-count "chat_started" for a thread that was never actually created.
    if (
      result.isNew &&
      sandboxOnlyChats &&
      getSettings().sandboxPrewarmOnThreadCreateEnabled
    ) {
      void startThreadSandbox(ctx, result).catch((err) =>
        console.warn("[thread-create] sandbox prewarm failed", err),
      );
    }
    if (result.isNew) {
      posthog.capture({
        distinctId: userId,
        event: "chat_started",
        groups: { organization: organization.id },
        properties: {
          organization_id: organization.id,
          thread_id: taskId,
          has_title: !!input.data.title,
          created_via: "tool",
        },
      });
    }

    return {
      item: normalizeThreadForResponse(result),
    };
  },
});
