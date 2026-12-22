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
 * `issue_transitioned` settle wait for a status change, re-read the issue
 * into the channel and offer what is new to the connection's triggers. An
 * org without `channels_enabled` gets the settle wait alone.
 *
 * An integration with no channel connection (it was removed and the
 * integration kept) has no run to hand the delivery to, and no trigger
 * either: a Jira trigger is on the connection. Its delivery is taken and
 * starts nothing.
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
import { parseWebhookTransition } from "@/jira/webhook-transition";
import { ChannelCredentialStorage } from "@/storage/channel-credentials";
import { ChannelWebhookStorage } from "@/storage/channel-webhooks";
import { ChannelsStorage } from "@/storage/channels";
import { JiraIntegrationStorage } from "@/storage/jira-integrations";
import { OrganizationSettingsStorage } from "@/storage/organization-settings";
import type { Database } from "@/storage/types";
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
}): Hono {
  const vault = new CredentialVault(deps.encryptionKey);
  const storage = new JiraIntegrationStorage(deps.db, vault);
  const webhooks = new ChannelWebhookStorage(deps.db);
  const settings = new OrganizationSettingsStorage(deps.db);
  const native = {
    db: deps.db,
    channels: new ChannelsStorage(deps.db),
    credentials: new ChannelCredentialStorage(deps.db, vault),
  };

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

      try {
        JSON.parse(rawBody);
      } catch {
        return c.json({ error: "Body must be JSON" }, 400);
      }
      return c.json({ received: true, ignored: true }, 202);
    },
  );
  return app;
}
