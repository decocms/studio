import { defineTool } from "../../core/define-tool";
import { requireAuth, requireOrganization } from "../../core/studio-context";
import { parseOrgFsKey } from "../../file-storage/org-fs-path";
import { runFsCanRead, runFsScopeOf } from "../../file-storage/run-fs-scope";
import {
  ListObjectsInputSchema,
  ListObjectsOutputSchema,
  requireObjectStorage,
} from "./schema";

export const LIST_OBJECTS = defineTool({
  name: "LIST_OBJECTS",
  description:
    "List objects in the organization's object storage with pagination and prefix filtering support.",
  annotations: {
    title: "List Objects",
    readOnlyHint: true,
    destructiveHint: false,
    idempotentHint: true,
    openWorldHint: false,
  },
  inputSchema: ListObjectsInputSchema,
  outputSchema: ListObjectsOutputSchema,

  handler: async (input, ctx) => {
    requireAuth(ctx);
    requireOrganization(ctx);
    await ctx.access.check();
    const storage = requireObjectStorage(ctx);

    const [result, scope] = await Promise.all([
      storage.list({
        prefix: input.prefix,
        maxKeys: input.maxKeys,
        continuationToken: input.continuationToken,
        delimiter: input.delimiter,
      }),
      runFsScopeOf(ctx),
    ]);
    // A conversation-scoped run lists Library keys as the fs routes list them.
    const visible = (key: string) => {
      const target = parseOrgFsKey(key);
      return !target || runFsCanRead(scope, target.volume, target.path);
    };

    return {
      objects: result.objects
        .filter((obj) => visible(obj.key))
        .map((obj) => ({
          key: obj.key,
          size: obj.size,
          lastModified:
            obj.lastModified?.toISOString?.() ??
            (typeof obj.lastModified === "string"
              ? obj.lastModified
              : new Date().toISOString()),
          etag: obj.etag ?? "",
        })),
      isTruncated: result.isTruncated,
      nextContinuationToken: result.nextContinuationToken,
      commonPrefixes: result.commonPrefixes?.filter(visible),
    };
  },
});
