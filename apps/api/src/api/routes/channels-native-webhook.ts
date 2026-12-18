/**
 * POST /api/_channels/native/:source/:connectionId/webhook — a native
 * source's deliveries for one of its connections, for every source whose
 * provider has `verifyWebhook` and `handleWebhook` (`provider.ts`).
 *
 *   404 { "error": "Unknown webhook" }   no such provider or connection, a
 *       connection of another source, a virtual one, an archived org's
 *   401 { "error": "Invalid signature" } `verifyWebhook` refused it
 *   401 { "error": "Stale delivery" }    its signed timestamp is more than
 *       5 minutes from now
 *   400 { "error": "Body must be JSON" }
 *   403 org_blocked
 *   200 { "received": true }             its run is recorded
 *   200 { "received": true, "duplicate": true } the delivery's run was
 *       there already
 *   500                                  the run could not be recorded: the
 *       source sends it again
 *
 * The connection id in the path is not a secret: the provider checks the
 * delivery (a signature over the exact bytes) against the connection's
 * credential (`channels.connection_credentials`, or the one the provider
 * reads, `webhookCredential`: Jira's signing secret) before the body is
 * parsed. Jira's old per-org URL hands its deliveries to the same
 * recording (`receiveNativeDelivery`, from `jira-webhook.ts`).
 *
 * The request only checks the delivery: its signature and age, that it is
 * JSON, and the org's block. It then records it, as it came, as a durable
 * `channelEvent` run (`automations/channel-event-workflow.ts`) and answers.
 * The run's `parse` step maps it to events (`handleWebhook`, which may ask
 * the source and post there), then stores, offers and tidies them, as a
 * worker's batch. The run's id is the delivery's (its signed id, else a hash
 * of the signed body and time), so a redelivery joins its run; one after a
 * run that ended undone starts another (`startNativeChannelEvent`).
 *
 * Before DBOS is up (scripts, tests) the delivery is mapped and ingested in
 * the request, and a redelivery is handled again: the store is idempotent,
 * and what the provider posts carries an id derived from the delivery.
 *
 * Instance-level (underscore namespace, before the `/api/:org` catch-all),
 * outside session auth: the organization comes from the connection, and
 * `handleWebhook` runs with no caller identity (`NativeWebhookScope`),
 * whatever cookie or key the request carried.
 */
import { createHash } from "node:crypto";
import { type Context, Hono } from "hono";
import { bodyLimit } from "hono/body-limit";
import type { Kysely } from "kysely";
import { isOrgArchived } from "@decocms/shared/organization/org-archived";
import {
  channelEventStarter,
  nativeDeliveryEvents,
  startNativeChannelEvent,
} from "@/automations/channel-event-workflow";
import { isOrgBlocked } from "@/core/org-notice-gate";
import type { StudioContext } from "@/core/studio-context";
import type { ChannelCredentialStorage } from "@/storage/channel-credentials";
import type { ChannelsStorage } from "@/storage/channels";
import type { Database } from "@/storage/types";
import { channelOrgFs } from "@/tools/channels/channel-org-fs";
import {
  ingestChannelEvents,
  NativeChannelEventsSchema,
} from "@/tools/channels/ingest-events";
import { nativeProviderOf } from "@/tools/channels/native";
import { deliveryKey, isFreshDelivery } from "@/tools/channels/native/webhook";
import { ORG_BLOCKED_BODY } from "../middleware/enforce-org-block";

const MAX_BODY_SIZE = 1_048_576; // 1MB

type Env = { Variables: { studioContext: StudioContext } };

/**
 * The key of a delivery the source names no id for: its signed time and
 * body, so the same signed request, replayed, is the same delivery. With
 * no signed time either, two deliveries of the same body may be two
 * events: each is its own run.
 */
function deliveryKeyOf(
  rawBody: string,
  verdict: { deliveryId: string | null; timestamp?: Date },
): string {
  if (verdict.deliveryId?.trim()) return deliveryKey(verdict.deliveryId);
  if (!verdict.timestamp) return `unnamed-${crypto.randomUUID()}`;
  return createHash("sha256")
    .update(`${verdict.timestamp.getTime()}\n${rawBody}`)
    .digest("hex");
}

/** What recording a delivery reads and writes outside the request's caller. */
interface NativeDeliveryDeps {
  db: Kysely<Database>;
  channels: ChannelsStorage;
  credentials: Pick<ChannelCredentialStorage, "get" | "set" | "delete">;
}

/** A delivery its route has verified as the connection's source's own. */
interface VerifiedDelivery {
  connection: { id: string; organizationId: string; source: string };
  rawBody: string;
  verdict: { deliveryId: string | null; timestamp?: Date };
  /** When the request came (ms). */
  receivedAt: number;
}

/**
 * Record a verified delivery and answer for it: its signed time is checked,
 * the body must be JSON and the org not blocked, then, unless its provider
 * has no use for it (`acceptsWebhook`), it becomes the connection's
 * `channelEvent` run, named by the delivery. Both this route
 * and Jira's per-org URL (`jira-webhook.ts`), which verifies its own way,
 * end here.
 */
export async function receiveNativeDelivery(
  c: Context,
  deps: NativeDeliveryDeps,
  { connection, rawBody, verdict, receivedAt }: VerifiedDelivery,
): Promise<Response> {
  const { source } = connection;
  if (!isFreshDelivery(verdict.timestamp)) {
    return c.json({ error: "Stale delivery" }, 401);
  }
  let payload: unknown;
  try {
    payload = JSON.parse(rawBody);
  } catch {
    return c.json({ error: "Body must be JSON" }, 400);
  }
  if (await isOrgBlocked(deps.db, connection.organizationId)) {
    return c.json(ORG_BLOCKED_BODY, 403);
  }
  const provider = nativeProviderOf(source);
  if (provider?.acceptsWebhook && !provider.acceptsWebhook(payload)) {
    return c.json({ received: true, ignored: true });
  }

  const start = channelEventStarter();
  if (start) {
    const key = deliveryKeyOf(rawBody, verdict);
    const serial = provider?.webhookSerial?.(payload);
    // Recorded once this resolves; a failure throws, and the route
    // answers 500 for the source to send it again.
    const { duplicate } = await startNativeChannelEvent(
      {
        connectionId: connection.id,
        body: rawBody,
        receivedAt,
        native: {
          source,
          ...(serial ? { serial } : {}),
        },
      },
      key,
      start,
    );
    return c.json(
      duplicate ? { received: true, duplicate: true } : { received: true },
    );
  }

  // Before DBOS is up: in the request, as the run would (but a Jira
  // status change, whose settle wait is a workflow).
  const events = await nativeDeliveryEvents(
    { db: deps.db, credentials: deps.credentials },
    connection.id,
    source,
    rawBody,
  );
  if (!events) return c.json({ accepted: 0 });
  const batch = NativeChannelEventsSchema.parse({ events });
  const result = await ingestChannelEvents(
    {
      db: deps.db,
      channels: deps.channels,
      orgFs: channelOrgFs(deps.db, connection.organizationId),
    },
    connection,
    batch.events,
  );
  if (!result.ok) {
    if (result.blocked) return c.json(ORG_BLOCKED_BODY, 403);
    console.error(
      JSON.stringify({
        event: "channels_native_webhook_refused",
        source,
        issues: result.issues,
      }),
    );
    return c.json({ error: "The delivery could not be ingested" }, 500);
  }
  await provider?.afterWebhookStored?.(
    { organizationId: connection.organizationId, connectionId: connection.id },
    batch.events,
  );
  return c.json({ accepted: batch.events.length });
}

export function createNativeChannelWebhookRoutes() {
  const app = new Hono<Env>();
  app.post(
    "/native/:source/:connectionId/webhook",
    bodyLimit({
      maxSize: MAX_BODY_SIZE,
      onError: (c) => c.json({ error: "Payload too large" }, 413),
    }),
    async (c) => {
      // Each trigger judges `max_age_s` against it, however late it is stored.
      const receivedAt = Date.now();
      const ctx = c.get("studioContext");
      const source = c.req.param("source");
      const unknown = () => c.json({ error: "Unknown webhook" }, 404);

      const provider = nativeProviderOf(source);
      if (!provider?.verifyWebhook || !provider.handleWebhook) return unknown();
      const connection = await ctx.storage.channelWebhooks.connection(
        c.req.param("connectionId"),
      );
      if (
        !connection ||
        connection.source !== source ||
        isOrgArchived(connection.organization)
      ) {
        return unknown();
      }
      const target = {
        organizationId: connection.organizationId,
        connectionId: connection.id,
      };

      // Raw body first: the signature covers the exact bytes.
      const rawBody = await c.req.text();
      const credential = provider.webhookCredential
        ? await provider.webhookCredential(ctx, target)
        : await ctx.storage.channelCredentials.get(
            target.organizationId,
            target.connectionId,
          );
      const verdict = await provider.verifyWebhook(
        { rawBody, headers: c.req.raw.headers },
        credential,
      );
      if (!verdict.ok) return c.json({ error: "Invalid signature" }, 401);
      return receiveNativeDelivery(
        c,
        {
          db: ctx.db,
          channels: ctx.storage.channels,
          credentials: ctx.storage.channelCredentials,
        },
        { connection, rawBody, verdict, receivedAt },
      );
    },
  );
  return app;
}
