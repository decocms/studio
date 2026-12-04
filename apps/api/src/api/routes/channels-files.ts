/**
 * The files of a virtual channel connection (one added with a key, see
 * `tools/channels/virtual.ts`): a message's attachment or its author's
 * picture, which live in the files of the organization that issued the key.
 *
 *   GET /api/:org/channels/connections/:connectionId/files
 *       ?conversation=<id>&message=<id>&path=<channels/media/… | channels/avatars/…>
 *
 * The caller is a member (or key) of `:org` who may read channel messages.
 * A file is served only while the connection's key still opens, the message
 * is one the key reads, and that message holds the file. The org filesystem's
 * own sharing (public or password on a path) is not used: it opens a path to
 * anyone, under an address that names the organization the file belongs to,
 * and can't follow one key or which conversations it reads.
 *
 * Every refusal after the caller's own access is the same 404.
 */

import { orgFlagEnabled } from "@decocms/shared/organization/schema";
import { Hono } from "hono";
import type { Context } from "hono";
import { z } from "zod";
import { ForbiddenError, UnauthorizedError } from "@/core/access-control";
import type { StudioContext } from "@/core/studio-context";
import {
  OrgFsNotFoundError,
  OrgFsValidationError,
} from "@/file-storage/org-fs";
import { detectContentType } from "@/object-storage/key-utils";
import { ChannelFilePathSchema } from "@/storage/channels";
import { MEDIA_VOLUME } from "@/tools/channels/hub-media";
import { originFiles, resolveVirtual } from "@/tools/channels/virtual";
import { fsByteResponse } from "../utils/fs-bytes";

type Env = { Variables: { studioContext: StudioContext } };

const READ_TOOL = "CHANNELS_MESSAGE_LIST";

const QuerySchema = z.object({
  conversation: z.string().min(1).max(512),
  message: z.string().min(1).max(512),
  path: ChannelFilePathSchema,
});

/** What a page may embed; anything else a participant sent only downloads. */
const embeds = (path: string) => {
  const type = detectContentType(path);
  return (
    (type.startsWith("image/") && type !== "image/svg+xml") ||
    type.startsWith("audio/") ||
    type.startsWith("video/")
  );
};

async function readDenied(
  c: Context<Env>,
  ctx: StudioContext,
): Promise<Response | null> {
  try {
    await ctx.access.check(READ_TOOL);
    return null;
  } catch (err) {
    if (err instanceof UnauthorizedError) {
      return c.json({ error: err.message }, 401);
    }
    if (err instanceof ForbiddenError) {
      return c.json({ error: err.message }, 403);
    }
    throw err;
  }
}

export const createChannelFilesRoutes = () => {
  const app = new Hono<Env>();

  app.get("/channels/connections/:connectionId/files", async (c) => {
    const ctx = c.get("studioContext");
    const notFound = () => c.json({ error: "Not found" }, 404);
    if (!ctx.auth?.user?.id) return c.json({ error: "Unauthorized" }, 401);
    const organization = ctx.organization;
    if (!organization?.id) {
      return c.json({ error: "Organization required" }, 400);
    }
    const denied = await readDenied(c, ctx);
    if (denied) return denied;
    const settings = await ctx.storage.organizationSettings.get(
      organization.id,
    );
    if (!orgFlagEnabled(settings?.flags, "channels_enabled")) return notFound();
    // A share key of this org reads none of its virtual connections.
    if (ctx.auth.apiKey?.metadata?.channelsScope !== undefined) {
      return notFound();
    }
    const query = QuerySchema.safeParse(c.req.query());
    if (!query.success) return notFound();

    const connectionId = c.req.param("connectionId");
    const rows = await ctx.storage.channels.listVirtualConnections(
      organization.id,
      connectionId,
    );
    const origin = (
      await resolveVirtual(ctx, organization.id, rows, READ_TOOL)
    ).get(connectionId);
    if (!origin) return notFound();
    const held = await ctx.storage.channels.holdsFile(
      origin.organizationId,
      {
        connectionId: origin.connectionId,
        conversationId: query.data.conversation,
        messageId: query.data.message,
        path: query.data.path,
      },
      origin.scope,
    );
    if (!held) return notFound();
    try {
      const bytes = await originFiles(ctx, origin).read(
        MEDIA_VOLUME,
        query.data.path,
      );
      return fsByteResponse(c, bytes, query.data.path, false, {
        downloadOnly: !embeds(query.data.path),
      });
    } catch (err) {
      if (
        err instanceof OrgFsNotFoundError ||
        err instanceof OrgFsValidationError
      ) {
        return notFound();
      }
      throw err;
    }
  });

  return app;
};
