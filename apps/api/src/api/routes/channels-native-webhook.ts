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
 *   200 { "accepted": n }                its events were recorded
 *   200 { "accepted": 0, "duplicate": true } the connection already took
 *       in a delivery with this id
 *   500                                  `handleWebhook` failed, or the
 *       events could not be recorded: the source sends it again
 *
 * The connection id in the path is not a secret: the provider checks the
 * delivery (a signature over the exact bytes) against the connection's
 * credential (`channels.connection_credentials`) before the body is parsed.
 * A delivery id is claimed before `handleWebhook` runs and released when
 * anything after fails (a 5xx), so the source's retry is taken in.
 *
 * In the request: the signature, the claim, and `handleWebhook`, which maps
 * the payload to events and may call the source (deco.chat's allowlist
 * check, welcome and room title, each bounded by the source's own answer
 * timeout). The events it returns are then recorded as a durable
 * `channelEvent` workflow, as a worker's batch is (`channels-events.ts`,
 * `automations/channel-event-workflow.ts`), and the route answers: the
 * workflow stores, offers and tidies them. Once the run is recorded the
 * delivery stays claimed; the run retries its own failures. Before DBOS is
 * up (scripts, tests) the events are ingested in the request, as before.
 *
 * Instance-level (underscore namespace, before the `/api/:org` catch-all),
 * outside session auth: the organization comes from the connection, and
 * `handleWebhook` runs with no caller identity, whatever cookie or key the
 * request carried.
 */
import { Hono } from "hono";
import { bodyLimit } from "hono/body-limit";
import { isOrgArchived } from "@decocms/shared/organization/org-archived";
import { channelEventStarter } from "@/automations/channel-event-workflow";
import { AccessControl } from "@/core/access-control";
import { isOrgBlocked } from "@/core/org-notice-gate";
import type { StudioContext } from "@/core/studio-context";
import type { ChannelEvent } from "@/storage/channels";
import { resolveEventFiles } from "@/tools/channels/channel-uploads";
import {
  ChannelEventsBodySchema,
  ingestChannelEvents,
} from "@/tools/channels/ingest-events";
import { nativeProviderOf } from "@/tools/channels/native";
import { deliveryKey, isFreshDelivery } from "@/tools/channels/native/webhook";
import { ORG_BLOCKED_BODY } from "../middleware/enforce-org-block";
import { bindOrganization } from "../middleware/resolve-org-from-path";

const MAX_BODY_SIZE = 1_048_576; // 1MB

type Env = { Variables: { studioContext: StudioContext } };

type Issue = { path: PropertyKey[]; message: string };

/**
 * `events` as the body of a worker's batch, which is how the workflow takes
 * them, checked as its `store` step checks one (`ChannelEventsBodySchema`,
 * the file paths): a batch it would refuse is refused here, while the
 * delivery can still be released for the source's retry. The schema drops
 * `restore`, which no source on this route sends.
 */
async function asRecordedBatch(
  source: string,
  events: ChannelEvent[],
): Promise<{ ok: true; body: string } | { ok: false; issues: Issue[] }> {
  const body = JSON.stringify({ events });
  const parsed = ChannelEventsBodySchema.safeParse(JSON.parse(body));
  if (!parsed.success) {
    return {
      ok: false,
      issues: parsed.error.issues.map(({ path, message }) => ({
        path,
        message,
      })),
    };
  }
  // Only the paths: whether each file is there yet is the workflow's.
  const files = await resolveEventFiles(
    source,
    parsed.data.events,
    async () => new Set(),
  );
  return files.ok ? { ok: true, body } : { ok: false, issues: files.issues };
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
      const delivery = {
        rawBody: await c.req.text(),
        headers: c.req.raw.headers,
      };
      const credential = await ctx.storage.channelCredentials.get(
        target.organizationId,
        target.connectionId,
      );
      const verdict = await provider.verifyWebhook(delivery, credential);
      if (!verdict.ok) return c.json({ error: "Invalid signature" }, 401);
      if (!isFreshDelivery(verdict.timestamp)) {
        return c.json({ error: "Stale delivery" }, 401);
      }
      let payload: unknown;
      try {
        payload = JSON.parse(delivery.rawBody);
      } catch {
        return c.json({ error: "Body must be JSON" }, 400);
      }
      if (await isOrgBlocked(ctx.db, target.organizationId)) {
        return c.json(ORG_BLOCKED_BODY, 403);
      }

      const deliveryId = verdict.deliveryId?.trim()
        ? deliveryKey(verdict.deliveryId)
        : null;
      const { channelWebhooks } = ctx.storage;
      if (
        deliveryId !== null &&
        !(await channelWebhooks.claimDelivery(connection.id, deliveryId))
      ) {
        return c.json({ accepted: 0, duplicate: true });
      }
      let taken = false;
      try {
        // The delivery is the source's, not the caller's: drop whatever
        // session or API key the request carried before the connection's
        // org is bound, so nothing runs as that caller in this org.
        ctx.auth = {};
        ctx.access = new AccessControl();
        bindOrganization(ctx, connection.organization, undefined);
        const events = await provider.handleWebhook(payload, {
          ctx,
          target,
          credential,
          headers: delivery.headers,
        });
        const refused = (issues: Issue[]) => {
          console.error(
            JSON.stringify({
              event: "channels_native_webhook_refused",
              source,
              issues,
            }),
          );
          return c.json({ error: "The delivery could not be ingested" }, 500);
        };
        const start = channelEventStarter();
        if (events.length > 0 && start) {
          const batch = await asRecordedBatch(connection.source, events);
          if (!batch.ok) return refused(batch.issues);
          // Recorded once this resolves; a failure throws, so the route
          // answers 500 and releases the delivery.
          await start({
            connectionId: connection.id,
            body: batch.body,
            receivedAt,
          });
        } else if (events.length > 0) {
          // Before DBOS is up: in the request.
          const result = await ingestChannelEvents(
            { db: ctx.db, channels: ctx.storage.channels, orgFs: ctx.orgFs },
            connection,
            events,
          );
          if (!result.ok) {
            if (result.blocked) return c.json(ORG_BLOCKED_BODY, 403);
            return refused(result.issues);
          }
        }
        taken = true;
        return c.json({ accepted: events.length });
      } finally {
        if (!taken && deliveryId !== null) {
          await channelWebhooks.releaseDelivery(connection.id, deliveryId);
        }
      }
    },
  );
  return app;
}
