/**
 * POST /api/_jira/webhook/:secret — Jira's per-org webhook URL, kept as an
 * alias of the Jira channel's native webhook
 * (`/api/_channels/native/jira/:connectionId/webhook`), so no site has to
 * register its webhook again.
 *
 * The path's secret names the org's integration, and so its Jira channel
 * connection. Once the delivery is verified, it is handed to the same
 * recording as the native route's (`receiveNativeDelivery`): a
 * `channelEvent` run named by the body (`jiraDeliveryId`), whose steps start the
 * `jira_transition` settle wait for a status change, re-read the issue into
 * the channel and offer what is new to the connection's conversation
 * triggers. An org without `channels_enabled` gets the settle wait alone.
 *
 * An integration with no channel connection (it was removed and the
 * integration kept) has no run to hand the delivery to: here the status
 * change starts the settle wait in the request, as this route always did,
 * and nothing else is done.
 *
 * Authentication: the per-org secret in the path, and Jira's signature when
 * the webhook was given the integration's signing secret. Jira then sends
 * `X-Hub-Signature: sha256=<hex HMAC-SHA256 of the raw body>`. A delivery
 * with a signature that doesn't verify is refused (401). Once one validly
 * signed delivery has arrived, an unsigned one is refused too: the webhook is
 * known to sign, so a missing signature is someone else. Before that, the
 * path secret alone is accepted, as it was before webhooks could sign. The
 * native URL names no secret, so it takes signed deliveries only.
 *
 * The payload is trusted for ids only: what an issue holds is re-read from
 * Jira with the integration's own credential (a delete removes what the
 * ids name, as before).
 *
 * Instance-level (underscore namespace, mounted before the /api/:org
 * catch-all) and outside session auth, like the GitHub/Stripe intakes.
 */

import { isOrgArchived } from "@decocms/shared/organization/org-archived";
import { orgFlagEnabled } from "@decocms/shared/organization/schema";
import { Hono } from "hono";
import { bodyLimit } from "hono/body-limit";
import type { Kysely } from "kysely";
import { CredentialVault } from "@/encryption/credential-vault";
import { enqueueJiraSettle } from "@/jira/dbos-jira-trigger-sweep";
import { parseWebhookTransition } from "@/jira/webhook-transition";
import { createAutomationsStorage } from "@/storage/automations";
import { ChannelCredentialStorage } from "@/storage/channel-credentials";
import { ChannelWebhookStorage } from "@/storage/channel-webhooks";
import { ChannelsStorage } from "@/storage/channels";
import { JiraIntegrationStorage } from "@/storage/jira-integrations";
import { OrganizationSettingsStorage } from "@/storage/organization-settings";
import type { Database, OrgJiraIntegration } from "@/storage/types";
import {
  jiraDeliveryId,
  verifyJiraSignature,
} from "@/tools/channels/native/jira";
import { receiveNativeDelivery } from "./channels-native-webhook";

/** The route is unauthenticated until the secret lookup — cap the body. */
const MAX_BODY_SIZE = 1_048_576; // 1MB

export function createJiraWebhookRoutes(deps: {
  db: Kysely<Database>;
  encryptionKey: string;
  /** The settle wait, replaced in tests. */
  enqueueSettle?: typeof enqueueJiraSettle;
}): Hono {
  const vault = new CredentialVault(deps.encryptionKey);
  const storage = new JiraIntegrationStorage(deps.db, vault);
  const automations = createAutomationsStorage(deps.db);
  const webhooks = new ChannelWebhookStorage(deps.db);
  const settings = new OrganizationSettingsStorage(deps.db);
  const native = {
    db: deps.db,
    channels: new ChannelsStorage(deps.db),
    credentials: new ChannelCredentialStorage(deps.db, vault),
  };
  const enqueueSettle = deps.enqueueSettle ?? enqueueJiraSettle;

  /** The integration-only path: the settle wait, from the request. */
  async function trigger(
    integration: OrgJiraIntegration,
    payload: unknown,
  ): Promise<void> {
    const transition = parseWebhookTransition(payload);
    if (!transition || !integration.enabled) return;
    // Any status's trigger, not this one's: the card may settle somewhere else.
    const triggers = await automations.listJiraTransitionTriggers(
      integration.organizationId,
      { activeOnly: true },
    );
    if (triggers.length === 0) return;
    await enqueueSettle(integration.id, transition);
  }

  async function channelsOn(organizationId: string): Promise<boolean> {
    const row = await settings.get(organizationId);
    return orgFlagEnabled(row?.flags, "channels_enabled");
  }

  const app = new Hono();
  app.post(
    "/webhook/:secret",
    bodyLimit({ maxSize: MAX_BODY_SIZE }),
    async (c) => {
      const receivedAt = Date.now();
      const integration = await storage.getByWebhookSecret(
        c.req.param("secret"),
      );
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

      const connection = integration.connectionId
        ? await webhooks.connection(integration.connectionId)
        : null;
      if (connection?.source === "jira") {
        if (
          connection.organizationId !== integration.organizationId ||
          isOrgArchived(connection.organization)
        ) {
          return c.json({ error: "Unknown webhook" }, 404);
        }
        // An org without channels has a use only for a status change (its
        // settle wait): any other event starts no run.
        if (!(await channelsOn(integration.organizationId))) {
          let payload: unknown = null;
          try {
            payload = JSON.parse(rawBody);
          } catch {
            // Not JSON: the recording answers 400.
          }
          if (payload !== null && !parseWebhookTransition(payload)) {
            return c.json({ received: true, ignored: true });
          }
        }
        // Named by the body, as on the native route: a delivery sent to
        // both URLs is one run.
        return receiveNativeDelivery(c, native, {
          connection,
          rawBody,
          verdict: { deliveryId: jiraDeliveryId(rawBody) },
          receivedAt,
        });
      }

      let payload: unknown;
      try {
        payload = JSON.parse(rawBody);
      } catch {
        return c.json({ error: "Body must be JSON" }, 400);
      }
      void trigger(integration, payload).catch((err) => {
        console.error("[jira-webhook] trigger failed", err);
      });
      return c.body(null, 202);
    },
  );
  return app;
}
