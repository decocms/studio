/**
 * Channel ingestion: a channel worker pushes normalized events for one
 * connection, authenticated by that connection's own token (`chit_…`). The
 * organization and the connection come from the token, never from the body.
 * The token is all a worker stores:
 *
 *   GET  /api/channels/ingest/whoami
 *   → 200 { "organization": { "id", "slug" },
 *           "connection": { "id", "source", "external_id", "name", "kind" } }
 *   POST /api/channels/ingest/events
 *   { "events": ChannelEvent[] }  (1..500)
 *   → 200 { "accepted": n }
 *   POST /api/channels/ingest/uploads
 *
 * all three with `Authorization: Bearer chit_<64 hex>`. The older addresses
 * name the org and the connection too, and only have to agree with the token:
 *
 *   POST /api/:org/channels/connections/:connectionId/events
 *   POST /api/:org/channels/connections/:connectionId/uploads
 *
 * A message's files and people's pictures are stored by the worker too, in
 * the org's `home` volume, one file at a time:
 *
 *   1. POST …/uploads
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
 *
 * A `message.upsert` may say who it speaks to, as the worker sees it:
 * `addressed: true` for a DM to the connection's own account (the bot), a
 * mention of it, or a reply to one of its messages; `mentions` lists the
 * source ids it mentions (at most 100; trimmed, blanks and repeats dropped).
 * Both optional: omitted keeps what is stored, so the hub's later copy of the
 * message never clears them. Each connection speaks for its own account: its
 * `false` clears only its own `true`, never another connection's.
 * No route here is rate limited: a batch is bounded by its size, an upload by
 * the volume's quota. Under either address a blocked organization's writes
 * answer 403 `org_blocked`; an archived organization's token is refused.
 */

import { Hono } from "hono";
import type { Context, MiddlewareHandler } from "hono";
import { bodyLimit } from "hono/body-limit";
import { isOrgArchived } from "@decocms/shared/organization/org-archived";
import { isOrgBlocked } from "@/core/org-notice-gate";
import { getPublicUrl } from "@/core/server-constants";
import type { StudioContext } from "@/core/studio-context";
import { mintOrgFsUploadToken } from "@/file-storage/upload-grant";
import {
  type ChannelIngestStarter,
  channelIngestStarter,
} from "@/automations/channel-ingest-workflow";
import {
  CHANNEL_TOKEN_PREFIX,
  type ChannelEvent,
  type TokenConnection,
} from "@/storage/channels";
import {
  ChannelUploadRequestSchema,
  planChannelUpload,
} from "@/tools/channels/channel-uploads";
import {
  type ChannelIngestDeps,
  type ChannelIngestResult,
  ChannelEventsBodySchema,
  checkChannelEvents,
  handsOver,
  ingestChannelEvents,
} from "@/tools/channels/ingest-events";
import { ORG_BLOCKED_BODY } from "../middleware/enforce-org-block";
import { bindOrganization } from "../middleware/resolve-org-from-path";
import { bearerToken } from "./credential-vault";

const MAX_BODY_SIZE = 1_048_576; // 1MB
const MAX_UPLOAD_REQUEST_SIZE = 16_384;
const TOKEN = new RegExp(`^${CHANNEL_TOKEN_PREFIX}[0-9a-f]{64}$`);

type Env = {
  Variables: {
    studioContext: StudioContext;
    channelConnection: TokenConnection;
  };
};
type Ctx = Context<Env>;

/** The connection the request's token was issued for. */
async function connectionOf(c: Ctx): Promise<TokenConnection | null> {
  const token = bearerToken(c.req.header("authorization"));
  return token && TOKEN.test(token)
    ? c.get("studioContext").storage.channels.connectionForToken(token)
    : null;
}

// One answer for every failure: no hint which part was wrong.
const unauthorized = (c: Ctx) => c.json({ error: "Unauthorized" }, 401);

/** Under `/api/:org`: the path has to agree with the token. */
const pathAgreesWithToken: MiddlewareHandler<Env> = async (c, next) => {
  const owner = await connectionOf(c);
  if (
    !owner ||
    owner.id !== c.req.param("connectionId") ||
    owner.organizationId !== c.get("studioContext").organization?.id
  ) {
    return unauthorized(c);
  }
  c.set("channelConnection", owner);
  return next();
};

/**
 * With no org in the path the token names it: bind the request to the
 * connection's organization as `resolveOrgFromPath` would, and refuse what
 * that path refuses (an archived org, a blocked org's writes).
 */
const organizationFromToken: MiddlewareHandler<Env> = async (c, next) => {
  const ctx = c.get("studioContext");
  const owner = await connectionOf(c);
  if (!owner || isOrgArchived(owner.organization)) return unauthorized(c);
  bindOrganization(ctx, owner.organization, undefined);
  if (
    c.req.method !== "GET" &&
    (await isOrgBlocked(ctx.db, owner.organizationId))
  ) {
    return c.json(ORG_BLOCKED_BODY, 403);
  }
  c.set("channelConnection", owner);
  return next();
};

const eventsBodyLimit = bodyLimit({
  maxSize: MAX_BODY_SIZE,
  onError: (c) => c.json({ error: "Payload too large" }, 413),
});
const uploadsBodyLimit = bodyLimit({
  maxSize: MAX_UPLOAD_REQUEST_SIZE,
  onError: (c) => c.json({ error: "Payload too large" }, 413),
});

/**
 * A batch without a hand-over, whose answer carries nothing the store
 * decides: checked here, then recorded as a durable workflow that stores it,
 * offers it to the `channel_message` triggers and tidies its files, each
 * step retried. A failure to record throws (500) and the worker sends the
 * batch again, which joins the same workflow.
 */
async function recordEvents(
  deps: ChannelIngestDeps,
  owner: TokenConnection,
  events: ChannelEvent[],
  raw: unknown[],
  start: ChannelIngestStarter,
): Promise<ChannelIngestResult> {
  const checked = await checkChannelEvents(deps, owner, events);
  if (!checked.ok) return checked;
  await start({
    organizationId: owner.organizationId,
    connectionId: owner.id,
    source: owner.source,
    events: raw,
    receivedAt: Date.now(),
  });
  const { copied, pending } = checked.files;
  return { ok: true, copied, pending };
}

async function ingestEvents(c: Ctx) {
  const ctx = c.get("studioContext");
  const owner = c.get("channelConnection");

  const body: unknown = await c.req.json().catch(() => null);
  const parsed = ChannelEventsBodySchema.safeParse(body);
  if (!parsed.success) {
    return c.json({ error: "Invalid body", details: parsed.error.issues }, 400);
  }
  const deps = { db: ctx.db, channels: ctx.storage.channels, orgFs: ctx.orgFs };
  const { events } = parsed.data;
  const start = channelIngestStarter();
  const result =
    start && !handsOver(owner, events)
      ? await recordEvents(
          deps,
          owner,
          events,
          (body as { events: unknown[] }).events,
          start,
        )
      : // A hand-over's answer (`handed`) waits for its dispatch. A failure
        // after the messages answers 500, and the worker's retry of the
        // batch does what is left.
        await ingestChannelEvents(deps, owner, events);
  if (!result.ok) {
    return result.blocked
      ? c.json(ORG_BLOCKED_BODY, 403)
      : c.json({ error: "Invalid body", details: result.issues }, 400);
  }
  const named = result.copied + result.pending;
  return c.json({
    accepted: parsed.data.events.length,
    // The source's agent answers what it handed over and nothing took.
    ...(result.handed !== undefined ? { handed: result.handed } : {}),
    ...(named > 0
      ? { media: { copied: result.copied, pending: result.pending } }
      : {}),
  });
}

async function grantUpload(c: Ctx) {
  const ctx = c.get("studioContext");
  const owner = c.get("channelConnection");

  const parsed = ChannelUploadRequestSchema.safeParse(
    await c.req.json().catch(() => null),
  );
  if (!parsed.success) {
    return c.json({ error: "Invalid body", details: parsed.error.issues }, 400);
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
}

/** `/api/:org/channels/connections/:connectionId/{events,uploads}`. */
export function createChannelEventsRoutes() {
  const app = new Hono<Env>();
  const base = "/channels/connections/:connectionId";
  app.post(
    `${base}/events`,
    eventsBodyLimit,
    pathAgreesWithToken,
    ingestEvents,
  );
  app.post(
    `${base}/uploads`,
    uploadsBodyLimit,
    pathAgreesWithToken,
    grantUpload,
  );
  return app;
}

/** `/api/channels/ingest/{whoami,events,uploads}`: the token alone. */
export function createChannelIngestRoutes() {
  const app = new Hono<Env>();
  app.get("/whoami", organizationFromToken, (c) => {
    const owner = c.get("channelConnection");
    return c.json({
      organization: {
        id: owner.organization.id,
        slug: owner.organization.slug,
      },
      connection: {
        id: owner.id,
        source: owner.source,
        external_id: owner.externalId,
        name: owner.name,
        kind: owner.kind,
      },
    });
  });
  app.post("/events", eventsBodyLimit, organizationFromToken, ingestEvents);
  app.post("/uploads", uploadsBodyLimit, organizationFromToken, grantUpload);
  return app;
}
