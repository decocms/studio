/**
 * POST /api/_jira/webhook/:secret — Jira issue-event intake, per org.
 *
 * Two consumers:
 *  - The trigger: an `issue_updated` event whose changelog carries a status
 *    change starts a durable wait for the card to settle; once it has, the
 *    status it rests in is checked against the `jira_transition` triggers
 *    of the boards the issue is on and, when one matches, its automation
 *    fires on the issue (`jira/trigger.ts`).
 *  - The channel: issue, comment and attachment events re-read the issue and
 *    ingest it into the site's channel connection (`jira/dbos-jira-channel.ts`),
 *    when the org has channels on. One workflow per delivery, keyed by
 *    `X-Atlassian-Webhook-Identifier` (a hash of the body without it), so a
 *    redelivery joins the first run.
 * Everything else is acknowledged and dropped.
 *
 * Authentication: the per-org secret in the path, and Jira's signature when
 * the webhook was given the integration's signing secret. Jira then sends
 * `X-Hub-Signature: sha256=<hex HMAC-SHA256 of the raw body>`. A delivery
 * with a signature that doesn't verify is refused (401). Once one validly
 * signed delivery has arrived, an unsigned one is refused too: the webhook is
 * known to sign, so a missing signature is someone else. Before that, the
 * path secret alone is accepted, as it was before webhooks could sign.
 *
 * The payload is never trusted for anything either consumer does not re-read
 * from Jira with the integration's own credential. Answers 202 before doing
 * the work: Jira times a hook out in seconds.
 *
 * Instance-level (underscore namespace, mounted before the /api/:org
 * catch-all) and outside session auth, like the GitHub/Stripe intakes.
 */

import { createHash, createHmac, timingSafeEqual } from "node:crypto";
import { orgFlagEnabled } from "@decocms/shared/organization/schema";
import { Hono } from "hono";
import { bodyLimit } from "hono/body-limit";
import type { Kysely } from "kysely";
import { CredentialVault } from "@/encryption/credential-vault";
import {
  enqueueJiraChannelEvent,
  parseChannelWebhook,
} from "@/jira/dbos-jira-channel";
import { enqueueJiraSettle } from "@/jira/dbos-jira-trigger-sweep";
import { parseWebhookTransition } from "@/jira/trigger";
import { triggerReads } from "@/jira/trigger-board";
import { createAutomationsStorage } from "@/storage/automations";
import { JiraIntegrationStorage } from "@/storage/jira-integrations";
import { OrganizationSettingsStorage } from "@/storage/organization-settings";
import type { Database } from "@/storage/types";

/** The route is unauthenticated until the secret lookup — cap the body. */
const MAX_BODY_SIZE = 1_048_576; // 1MB

/** `X-Hub-Signature` over the exact bytes, compared in constant time. */
export function verifyJiraSignature(
  rawBody: string,
  header: string,
  secret: string,
): boolean {
  if (!header.startsWith("sha256=")) return false;
  const expected = createHmac("sha256", secret).update(rawBody).digest("hex");
  const received = header.slice("sha256=".length).toLowerCase();
  if (received.length !== expected.length) return false;
  return timingSafeEqual(Buffer.from(received), Buffer.from(expected));
}

/**
 * The delivery's id: Jira's own, the same on each redelivery, or a hash of
 * the body. Hashed too when it isn't a short plain token, since it becomes
 * part of a workflow id.
 */
function deliveryIdOf(header: string | undefined, rawBody: string): string {
  const id = header?.trim();
  if (id && /^[\w.:-]{1,128}$/.test(id)) return id;
  return createHash("sha256")
    .update(id || rawBody)
    .digest("hex");
}

export function createJiraWebhookRoutes(deps: {
  db: Kysely<Database>;
  encryptionKey: string;
  /** The durable workflows, replaced in tests. */
  enqueueSettle?: typeof enqueueJiraSettle;
  enqueueChannelEvent?: typeof enqueueJiraChannelEvent;
}): Hono {
  const storage = new JiraIntegrationStorage(
    deps.db,
    new CredentialVault(deps.encryptionKey),
  );
  const automations = createAutomationsStorage(deps.db);
  const settings = new OrganizationSettingsStorage(deps.db);
  const enqueueSettle = deps.enqueueSettle ?? enqueueJiraSettle;
  const enqueueChannel = deps.enqueueChannelEvent ?? enqueueJiraChannelEvent;

  async function trigger(secret: string, payload: unknown): Promise<void> {
    const transition = parseWebhookTransition(payload);
    if (!transition) return;
    // Re-fetched here rather than trusted from the ack: config may have changed.
    const integration = await storage.getByWebhookSecret(secret);
    if (!integration?.enabled) return;
    // Any status's trigger, not this one's: the card may settle somewhere else.
    // Which board it moved on is checked once it settles.
    const triggers = await automations.listJiraTransitionTriggers(
      integration.organizationId,
      { activeOnly: true },
    );
    if (!triggers.some((trigger) => triggerReads(trigger, integration))) return;
    await enqueueSettle(integration.id, transition);
  }

  async function channel(
    integration: { id: string; organizationId: string },
    deliveryId: string,
    payload: unknown,
  ): Promise<void> {
    const event = parseChannelWebhook(payload);
    if (!event) return;
    // The workflow checks again; this keeps an org without channels from
    // starting one per Jira event.
    const flags = (await settings.get(integration.organizationId))?.flags;
    if (!orgFlagEnabled(flags, "channels_enabled")) return;
    await enqueueChannel(integration.id, deliveryId, event);
  }

  const app = new Hono();
  app.post(
    "/webhook/:secret",
    bodyLimit({ maxSize: MAX_BODY_SIZE }),
    async (c) => {
      const secret = c.req.param("secret");
      const integration = await storage.getByWebhookSecret(secret);
      if (!integration) return c.json({ error: "Unknown webhook" }, 404);
      // Raw body first: the signature covers the exact bytes.
      const rawBody = await c.req.text();
      const signature = c.req.header("x-hub-signature");
      const signing = await storage.getWebhookSigning(integration.id);
      if (signature) {
        if (
          !signing.secret ||
          !verifyJiraSignature(rawBody, signature, signing.secret)
        ) {
          return c.json({ error: "Invalid signature" }, 401);
        }
        if (!signing.signedAt) await storage.markWebhookSigned(integration.id);
      } else if (signing.signedAt) {
        return c.json({ error: "Signature required" }, 401);
      }
      let payload: unknown;
      try {
        payload = JSON.parse(rawBody);
      } catch {
        return c.json({ error: "Body must be JSON" }, 400);
      }
      const deliveryId = deliveryIdOf(
        c.req.header("x-atlassian-webhook-identifier"),
        rawBody,
      );
      void trigger(secret, payload).catch((err) => {
        console.error("[jira-webhook] trigger failed", err);
      });
      void channel(integration, deliveryId, payload).catch((err) => {
        console.error("[jira-webhook] channel ingest failed to start", err);
      });
      return c.body(null, 202);
    },
  );
  return app;
}
