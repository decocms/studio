import z from "zod";
import { defineTool } from "../../core/define-tool";
import { requireAuth, requireOrganization } from "../../core/studio-context";
import { MCP_TOOL_CALL_TIMEOUT_MS } from "../../core/constants";
import { clientFromConnection } from "../../mcp-clients";
import {
  projectVtexConnection,
  VTEX_MEDIA_LIST_TOOL,
} from "../../file-storage/vtex-file-manager";

const PAGE_SIZE = 100;

const mediaListResult = z.object({
  items: z.array(
    z.object({
      url: z.string(),
      size: z.number().optional(),
      createdAt: z.string().optional(),
    }),
  ),
  nextCursor: z.string().optional(),
});

const pickerItem = z.object({
  key: z.string(),
  size: z.number(),
  lastModified: z.string().nullable(),
  publicUrl: z.string(),
});

/** A gallery entry as the Assets screen lists it; `null` for a non-https URL. */
function toPickerItem(
  item: z.infer<typeof mediaListResult>["items"][number],
) {
  let url: URL;
  try {
    url = new URL(item.url);
  } catch {
    return null;
  }
  if (url.protocol !== "https:") return null;
  return {
    // The same key the upload route answers for a file it sent to VTEX.
    key: url.pathname.slice(1),
    size: item.size ?? 0,
    lastModified: item.createdAt ?? null,
    publicUrl: url.href,
  };
}

/** What a connection answered, as a page; any other answer is an empty page. */
export function toPickerPage(result: Record<string, unknown>) {
  const parsed =
    result.isError === true
      ? null
      : mediaListResult.safeParse(result.structuredContent);
  if (!parsed?.success) return { items: [], nextCursor: null };
  return {
    items: parsed.data.items.map(toPickerItem).filter((item) => item !== null),
    nextCursor: parsed.data.nextCursor ?? null,
  };
}

export const FILE_VTEX_MEDIA_LIST = defineTool({
  name: "FILE_VTEX_MEDIA_LIST",
  description:
    "List the images and videos in the project's VTEX store admin Multimedia gallery (newest first), when the project has VTEX media uploads on. Used by the Assets screen next to the bucket's files.",
  annotations: {
    readOnlyHint: true,
    idempotentHint: true,
  },
  inputSchema: z.object({
    projectId: z.string().min(1),
    cursor: z.string().max(512).nullable().optional(),
    search: z.string().max(256).nullable().optional(),
  }),
  outputSchema: z.object({
    items: z.array(pickerItem),
    nextCursor: z.string().nullable(),
  }),
  handler: async (input, ctx) => {
    requireAuth(ctx);
    const org = requireOrganization(ctx);
    await ctx.access.check();

    const connection = await projectVtexConnection(
      ctx,
      org.id,
      input.projectId,
      undefined,
    );
    if (!connection) return { items: [], nextCursor: null };

    // Not super-user: the editor must be allowed to call the list tool on
    // this connection.
    const client = await clientFromConnection(connection, ctx, false);
    try {
      const result = await client.callTool(
        {
          name: VTEX_MEDIA_LIST_TOOL,
          arguments: {
            first: PAGE_SIZE,
            ...(input.cursor ? { after: input.cursor } : {}),
            ...(input.search?.trim() ? { search: input.search.trim() } : {}),
          },
        },
        undefined,
        { timeout: MCP_TOOL_CALL_TIMEOUT_MS },
      );
      return toPickerPage(result);
    } catch {
      // A connection without the tool yet, or a store that refuses it, only
      // hides the gallery: the bucket's files still list.
      return { items: [], nextCursor: null };
    } finally {
      await client.close().catch(() => {});
    }
  },
});
