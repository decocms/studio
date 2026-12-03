/**
 * Channel ingestion: a channel worker pushes normalized events for one
 * connection, authenticated by that connection's own token (`chit_…`). The
 * organization and the connection come from the token, never from the body;
 * the path only has to agree with them.
 *
 *   POST /api/:org/channels/connections/:connectionId/events
 *   Authorization: Bearer chit_<64 hex>
 *   { "events": ChannelEvent[] }  (1..500)
 *   → 200 { "accepted": n }
 *
 * A message's files and people's pictures are stored by the worker too, in
 * the org's `home` volume, one file at a time:
 *
 *   1. POST /api/:org/channels/connections/:connectionId/uploads
 *      { "kind": "attachment", "conversation_id", "message_id",
 *        "name"?, "type"?, "size"?, "position"? }
 *      or { "kind": "avatar", "person_id", "type"?, "size"? }
 *      → 200 { "path", "upload_url", "expires_at" }
 *   2. PUT <upload_url> with the bytes (the org filesystem's grant upload).
 *   3. The event names the path: `attachments[position].path` on
 *      `message.upsert` (same `name` and `type` as in step 1), `avatar_path`
 *      on `person.upsert`. → 200 { "accepted": n, "media": { "copied",
 *      "pending" } }: a file not there yet leaves its attachment `pending`.
 *
 * Studio builds every path and accepts no other (`channel-uploads.ts`).
 * Neither route is rate limited: a batch is bounded by its size, an upload by
 * the volume's quota.
 */

import { Hono } from "hono";
import type { Context } from "hono";
import { bodyLimit } from "hono/body-limit";
import { z } from "zod";
import { getPublicUrl } from "@/core/server-constants";
import type { StudioContext } from "@/core/studio-context";
import { mintOrgFsUploadToken } from "@/file-storage/upload-grant";
import { CHANNEL_TOKEN_PREFIX, ChannelEventSchema } from "@/storage/channels";
import {
  ChannelUploadRequestSchema,
  planChannelUpload,
  resolveEventFiles,
} from "@/tools/channels/channel-uploads";
import { AVATAR_RECHECK_MS } from "@/tools/channels/hub-avatars";
import { MEDIA_ACTOR, MEDIA_VOLUME } from "@/tools/channels/hub-media";
import { bearerToken } from "./credential-vault";

const MAX_BODY_SIZE = 1_048_576; // 1MB
const MAX_UPLOAD_REQUEST_SIZE = 16_384;
const TOKEN = new RegExp(`^${CHANNEL_TOKEN_PREFIX}[0-9a-f]{64}$`);

const ChannelEventsBodySchema = z.object({
  events: z.array(ChannelEventSchema).min(1).max(500),
});

type Ctx = Context<{ Variables: { studioContext: StudioContext } }>;

/** The connection the request's token belongs to, when the path agrees. */
async function connectionOf(c: Ctx) {
  const ctx = c.get("studioContext");
  const token = bearerToken(c.req.header("authorization"));
  const owner =
    token && TOKEN.test(token)
      ? await ctx.storage.channels.connectionForToken(token)
      : null;
  return owner &&
    owner.id === c.req.param("connectionId") &&
    owner.organizationId === ctx.organization?.id
    ? owner
    : null;
}

// One answer for every failure: no hint which part was wrong.
const unauthorized = (c: Ctx) => c.json({ error: "Unauthorized" }, 401);

export function createChannelEventsRoutes() {
  const app = new Hono<{ Variables: { studioContext: StudioContext } }>();

  app.post(
    "/channels/connections/:connectionId/events",
    bodyLimit({
      maxSize: MAX_BODY_SIZE,
      onError: (c) => c.json({ error: "Payload too large" }, 413),
    }),
    async (c) => {
      const ctx = c.get("studioContext");
      const owner = await connectionOf(c);
      if (!owner) return unauthorized(c);

      const parsed = ChannelEventsBodySchema.safeParse(
        await c.req.json().catch(() => null),
      );
      if (!parsed.success) {
        return c.json(
          { error: "Invalid body", details: parsed.error.issues },
          400,
        );
      }
      const { orgFs } = ctx;
      const resolved = await resolveEventFiles(
        owner.source,
        parsed.data.events,
        async (volume, paths) =>
          orgFs ? orgFs.filesExist(volume, paths) : new Set<string>(),
      );
      if (!resolved.ok) {
        return c.json({ error: "Invalid body", details: resolved.issues }, 400);
      }
      const { files } = resolved;

      await ctx.storage.channels.ingest(
        owner.organizationId,
        owner.id,
        files.events,
      );
      await ctx.storage.channels.recordAvatarPaths(
        owner.id,
        files.avatars,
        new Date(Date.now() + AVATAR_RECHECK_MS),
      );
      // After the messages: a failure here answers 500 and the worker's
      // retry of the batch removes what is left.
      if (orgFs) {
        for (const dir of files.removed) {
          await orgFs.delete(MEDIA_VOLUME, dir, { actor: MEDIA_ACTOR });
        }
      }
      const named = files.copied + files.pending;
      return c.json({
        accepted: parsed.data.events.length,
        ...(named > 0
          ? { media: { copied: files.copied, pending: files.pending } }
          : {}),
      });
    },
  );

  app.post(
    "/channels/connections/:connectionId/uploads",
    bodyLimit({
      maxSize: MAX_UPLOAD_REQUEST_SIZE,
      onError: (c) => c.json({ error: "Payload too large" }, 413),
    }),
    async (c) => {
      const ctx = c.get("studioContext");
      const owner = await connectionOf(c);
      if (!owner) return unauthorized(c);

      const parsed = ChannelUploadRequestSchema.safeParse(
        await c.req.json().catch(() => null),
      );
      if (!parsed.success) {
        return c.json(
          { error: "Invalid body", details: parsed.error.issues },
          400,
        );
      }
      if (!ctx.orgFs) {
        return c.json({ error: "Object storage not configured" }, 503);
      }
      const plan = planChannelUpload(owner.source, parsed.data);
      if (!plan.ok) return c.json({ error: plan.error }, plan.status);

      const { grant } = plan;
      const token = mintOrgFsUploadToken({
        organizationId: owner.organizationId,
        ...grant,
      });
      const org = encodeURIComponent(
        ctx.organization?.slug ?? owner.organizationId,
      );
      return c.json({
        path: grant.path,
        upload_url: `${getPublicUrl()}/api/${org}/fs/${grant.volume}/upload/${token}`,
        expires_at: new Date(grant.expiresAt).toISOString(),
      });
    },
  );

  return app;
}
