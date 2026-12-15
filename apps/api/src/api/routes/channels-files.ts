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
 * Every refusal after the caller's own access is the same 404. A file is
 * answered whole or as one byte range, and the browser may keep it for a few
 * minutes.
 */

import { orgFlagEnabled } from "@decocms/shared/organization/schema";
import { Hono } from "hono";
import type { Context } from "hono";
import { z } from "zod";
import { ForbiddenError, UnauthorizedError } from "@/core/access-control";
import { RUN_SCOPE_METADATA_FIELD } from "@/core/run-scope";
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

const BROWSER_CACHE_SEC = 300;

/**
 * The one byte range a request asks for (a player seeking in audio or
 * video), null for the whole file. The file is read whole either way: the
 * org filesystem has no partial read yet.
 */
export function rangeOf(
  header: string | undefined,
  size: number,
): { start: number; end: number } | "unsatisfiable" | null {
  const match = /^bytes=(\d*)-(\d*)$/.exec(header?.trim() ?? "");
  if (!match || (match[1] === "" && match[2] === "")) return null;
  const last = size - 1;
  if (match[1] === "") {
    const suffix = Number(match[2]);
    if (suffix === 0 || size === 0) return "unsatisfiable";
    return { start: Math.max(0, size - suffix), end: last };
  }
  const start = Number(match[1]);
  const end = match[2] === "" ? last : Math.min(Number(match[2]), last);
  if (start > last || start > end) return "unsatisfiable";
  return { start, end };
}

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
    // A share key or a run's conversation scope reads none of this org's
    // virtual connections.
    const keyMetadata = ctx.auth.apiKey?.metadata;
    if (
      keyMetadata?.channelsScope !== undefined ||
      keyMetadata?.[RUN_SCOPE_METADATA_FIELD] !== undefined
    ) {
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
      const range = rangeOf(c.req.header("range"), bytes.byteLength);
      if (range === "unsatisfiable") {
        return c.body(null, 416, {
          "Content-Range": `bytes */${bytes.byteLength}`,
        });
      }
      const res = fsByteResponse(
        c,
        range ? bytes.subarray(range.start, range.end + 1) : bytes,
        query.data.path,
        false,
        { downloadOnly: !embeds(query.data.path) },
      );
      const headers = new Headers(res.headers);
      // A stored file never changes under its path. The browser that was
      // just allowed to read it keeps it for a few minutes, so scrolling a
      // conversation doesn't open the key again for every picture.
      headers.set("Cache-Control", `private, max-age=${BROWSER_CACHE_SEC}`);
      headers.set("Accept-Ranges", "bytes");
      if (range) {
        headers.set(
          "Content-Range",
          `bytes ${range.start}-${range.end}/${bytes.byteLength}`,
        );
      }
      return new Response(res.body, { status: range ? 206 : 200, headers });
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
