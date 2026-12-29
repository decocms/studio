/**
 * preview_navigate — point the user's live preview at a page of the dev server.
 *
 * Returns at once, like `suggest_task`: the chat UI reads the call's input off
 * the run stream and navigates the preview iframe.
 */

import type { RepositoryBinding } from "@decocms/shared/sdk/types";
import { z } from "zod";
import { defineTool } from "@/core/define-tool";
import {
  requireAuth,
  requireOrganization,
  type StudioContext,
} from "@/core/studio-context";
import { isPreviewWatched } from "@/harnesses/unattended-run";

const PreviewNavigateInputSchema = z.object({
  path: z
    .string()
    .max(2048)
    // `//host` resolves to another origin against the preview's base URL.
    .regex(/^\/(?!\/)/, "Must be a path on the dev server, starting with '/'.")
    .describe(
      "Path on the dev server to show, with any query string, e.g. '/products/blue-shirt' or '/search?q=shoes'.",
    ),
});

/**
 * What the model is told when its chat has no preview of its own. Told the
 * preview was on the page, runs reported a change as visible to a person who
 * was looking at another chat's preview, or at none.
 */
export const NO_PREVIEW_REASON =
  "Studio runs no dev server for this chat, so it has no live preview of its " +
  "own. A preview the person has open most likely belongs to another chat or " +
  "branch, which your edits here do not reach. Do not tell them the preview " +
  "shows your change unless you checked the address they are looking at; say " +
  "which branch holds the change. A chat opened in the repository's project " +
  "has a live preview.";

const PreviewNavigateOutputSchema = z.object({
  shown: z
    .boolean()
    .describe("Whether the chat has a live preview that was navigated."),
  reason: z
    .string()
    .optional()
    .describe("Why nothing was shown; absent when `shown` is true."),
});

/**
 * Whether Studio serves a preview for the run's chat: the rule the dispatch
 * provisions the sandbox by (`isPreviewWatched`). A call that names no thread,
 * or one whose thread or agent cannot be read, keeps the answer it always had.
 */
async function chatHasPreview(ctx: StudioContext): Promise<boolean> {
  const organization = requireOrganization(ctx);
  const threadId = ctx.auth.boundThreadId ?? ctx.metadata?.threadId;
  if (!threadId) return true;
  const thread = await ctx.storage.threads.get(threadId).catch(() => null);
  if (!thread?.virtual_mcp_id) return true;
  const agent = await ctx.storage.virtualMcps
    .findById(thread.virtual_mcp_id, organization.id)
    .catch(() => null);
  if (!agent) return true;
  const metadata = agent.metadata as {
    repository?: RepositoryBinding | null;
  } | null;
  return await isPreviewWatched({
    agentRepository: metadata?.repository,
    thread,
    startedByBuiltin: () =>
      ctx.storage.taskBoard
        .isBuiltinRun(thread.id, organization.id)
        .catch(() => false),
  });
}

export const PREVIEW_NAVIGATE = defineTool({
  name: "preview_navigate",
  description:
    "Navigate the user's live preview of the dev server to a page. Call it after you build or " +
    "change a page so the user sees the result, or when they ask to see a page. The preview " +
    "already hot-reloads edits; call this only to change which page is shown. " +
    "The result says when this chat has no live preview to show it in.",
  annotations: {
    title: "Navigate Preview",
    readOnlyHint: true,
    destructiveHint: false,
    idempotentHint: true,
    openWorldHint: false,
  },
  inputSchema: PreviewNavigateInputSchema,
  outputSchema: PreviewNavigateOutputSchema,
  modelSummary: (result) =>
    result.shown
      ? "The user's preview is now on that page."
      : (result.reason ?? NO_PREVIEW_REASON),
  handler: async (_input, ctx) => {
    requireAuth(ctx);
    requireOrganization(ctx);
    await ctx.access.check();
    if (await chatHasPreview(ctx)) return { shown: true };
    return { shown: false, reason: NO_PREVIEW_REASON };
  },
});
