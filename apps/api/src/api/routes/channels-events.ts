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
 *
 * The body is checked here (400 when it isn't a batch, or names a file
 * path that isn't Studio's own), then recorded as a durable
 * `channelEvent` workflow, on the worker pods' queue, before the 200
 * (`automations/channel-event-workflow.ts`), which stores and offers it; a
 * resend is another run, which applies only what the first didn't. A
 * hand-over waits for its answer: `handed`, how many of its messages the
 * worker must not answer, and `policy_refused`, how many of those the
 * connection's policy refused, which nobody answers. With `handed: 0` the
 * worker answers.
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
 *      on `person.upsert`. A file not there yet leaves its attachment
 *      `pending`.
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
 *
 * A `conversation.upsert` may say whether that account receives it now:
 * `receiving: false` once it left or is disconnected, which Studio shows on the
 * conversation, and `true` once it is back. Omitted keeps what is stored.
 *
 * A connection has an allowance of requests and bytes a minute, the same one
 * under both addresses (`channel-ingest-rate-limit.ts`). Over it the answer is
 * 429 with Retry-After: keep the batch and send it again. An upload is also
 * bounded by the volume's quota. Under either address a blocked organization's
 * writes answer 403 `org_blocked`; an archived organization's token is refused.
 */

import { Hono } from "hono";
import type { Context, MiddlewareHandler } from "hono";
import { bodyLimit } from "hono/body-limit";
import { isOrgArchived } from "@decocms/shared/organization/org-archived";
import {
  type ChannelEventStarter,
  channelEventStarter,
  type HandedAnswer,
  handedAnswer,
} from "@/automations/channel-event-workflow";
import { isOrgBlocked } from "@/core/org-notice-gate";
import { getPublicUrl } from "@/core/server-constants";
import type { StudioContext } from "@/core/studio-context";
import { mintOrgFsUploadToken } from "@/file-storage/upload-grant";
import {
  CHANNEL_TOKEN_PREFIX,
  type ChannelEvent,
  type TokenConnection,
} from "@/storage/channels";
import {
  ChannelUploadRequestSchema,
  planChannelUpload,
  resolveEventFiles,
} from "@/tools/channels/channel-uploads";
import {
  ChannelEventsBodySchema,
  handsOver,
  ingestChannelEvents,
} from "@/tools/channels/ingest-events";
import { createChannelIngestRateLimit } from "../middleware/channel-ingest-rate-limit";
import { ORG_BLOCKED_BODY } from "../middleware/enforce-org-block";
import { bindOrganization } from "../middleware/resolve-org-from-path";
import { bearerToken } from "./credential-vault";

const MAX_BODY_SIZE = 1_048_576; // 1MB
const MAX_UPLOAD_REQUEST_SIZE = 16_384;
const TOKEN = new RegExp(`^${CHANNEL_TOKEN_PREFIX}[0-9a-f]{64}$`);

/**
 * How long a hand-over waits for its answer. The worker gives up on the
 * request after 20s and asks again; a hand-over used to answer within a
 * second or two (the offer ran in the request).
 */
const HANDOVER_WAIT_MS = 10_000;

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

/** One for both addresses, so a connection has a single allowance. */
const rateLimit = createChannelIngestRateLimit();

function parseJson(body: string): unknown {
  try {
    return JSON.parse(body);
  } catch {
    return null;
  }
}

/**
 * Record the batch as a `channelEvent` workflow and answer. A failure to
 * record it answers 500 and the worker sends it again. A hand-over (the
 * number's own connection) then waits for the workflow's answer, which
 * says who answers the founder: on a timeout or an unsettled answer, 503,
 * so the worker sends it again. The resend's run offers the hand-over again, and its claim
 * answers as the first run's did: one of them takes it, never both.
 */
async function recordEvents(
  c: Ctx,
  owner: TokenConnection,
  body: string,
  events: ChannelEvent[],
  start: ChannelEventStarter,
) {
  // Only the paths: whether each file is there yet is the workflow's.
  const files = await resolveEventFiles(
    owner,
    events,
    async () => new Set(),
    (messages) =>
      c.get("studioContext").storage.channels.messageFiles(owner, messages),
  );
  if (!files.ok) {
    return c.json({ error: "Invalid body", details: files.issues }, 400);
  }
  const workflowID = await start({
    connectionId: owner.id,
    body,
    receivedAt: Date.now(),
  });
  const posted = (JSON.parse(body) as { events: unknown[] }).events;
  if (!handsOver(owner.id, posted)) {
    return c.json({ accepted: events.length });
  }
  const answer = await handedAnswer(workflowID, HANDOVER_WAIT_MS);
  return answerHandOver(c, events.length, answer);
}

function answerHandOver(c: Ctx, accepted: number, answer: HandedAnswer | null) {
  // Not decided in time, or not settled (what decides it failed): the
  // worker sends it again rather than answer beside a later take.
  if (!answer || ("handed" in answer && answer.handed === null)) {
    c.header("Retry-After", "5");
    return c.json({ error: "The hand-over is still being decided" }, 503);
  }
  if ("refused" in answer) {
    if (answer.refused === "invalid") {
      return c.json({ error: "Invalid body", details: answer.issues }, 400);
    }
    return answer.refused === "blocked"
      ? c.json(ORG_BLOCKED_BODY, 403)
      : unauthorized(c);
  }
  return c.json({
    accepted,
    handed: answer.handed,
    ...(answer.policyRefused ? { policy_refused: answer.policyRefused } : {}),
  });
}

async function ingestEvents(c: Ctx) {
  const ctx = c.get("studioContext");
  const owner = c.get("channelConnection");
  const body = await c.req.text();

  const parsed = ChannelEventsBodySchema.safeParse(parseJson(body));
  if (!parsed.success) {
    return c.json({ error: "Invalid body", details: parsed.error.issues }, 400);
  }
  const start = channelEventStarter();
  if (start) return recordEvents(c, owner, body, parsed.data.events, start);

  // Before DBOS is up (scripts, tests): in the request.
  // A failure after the messages answers 500, and the worker's retry of
  // the batch does what is left.
  const result = await ingestChannelEvents(
    { db: ctx.db, channels: ctx.storage.channels, orgFs: ctx.orgFs },
    owner,
    parsed.data.events,
  );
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
    ...(result.policyRefused ? { policy_refused: result.policyRefused } : {}),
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
  const plan = planChannelUpload(owner, parsed.data);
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
    rateLimit,
    ingestEvents,
  );
  app.post(
    `${base}/uploads`,
    uploadsBodyLimit,
    pathAgreesWithToken,
    rateLimit,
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
  app.post(
    "/events",
    eventsBodyLimit,
    organizationFromToken,
    rateLimit,
    ingestEvents,
  );
  app.post(
    "/uploads",
    uploadsBodyLimit,
    organizationFromToken,
    rateLimit,
    grantUpload,
  );
  return app;
}
