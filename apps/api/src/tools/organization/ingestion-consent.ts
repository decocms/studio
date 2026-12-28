/**
 * Consent to ingest the org's store data for the Monitor. Any member decides
 * for the org. Without it no ingest is installed, installed ones are refused
 * their credentials (`credential-vault.ts`) and the Monitor skips the org.
 */

import { z } from "zod";
import { IngestionConsentSchema } from "@decocms/shared/organization/schema";
import { defineTool } from "../../core/define-tool";
import {
  getUserId,
  requireAuth,
  requireOrganization,
  type StudioContext,
} from "../../core/studio-context";
import { installAllOrderIngests } from "../../monitoring/dbos-order-ingest-backfill";
import {
  STORE_APP,
  storePlatform,
} from "../../monitoring/order-ingest-install";
import { orderIngestUrls } from "../../monitoring/order-platforms";

const StateSchema = z.object({
  consent: IngestionConsentSchema.nullable(),
  decided_by: z.string().nullable().describe("Name of who decided."),
  store_connected: z
    .boolean()
    .describe("There is a store Studio can ingest on this deployment."),
});

async function consentState(
  ctx: StudioContext,
): Promise<z.infer<typeof StateSchema>> {
  const { id } = requireOrganization(ctx);
  const userId = getUserId(ctx);
  const apps = Object.values(STORE_APP);
  const [settings, stores] = await Promise.all([
    ctx.storage.organizationSettings.get(id),
    ctx.storage.connections.list(id, {
      where: {
        operator: "or",
        conditions: [
          {
            field: ["app_id"],
            operator: "in",
            value: apps.map((a) => a.appId),
          },
          {
            field: ["app_name"],
            operator: "in",
            value: apps.map((a) => a.appName),
          },
        ],
      },
    }),
  ]);
  const consent = settings?.ingestion_consent ?? null;
  const decider =
    consent?.by && userId
      ? await ctx.storage.users.findById(consent.by, userId)
      : null;
  return {
    consent,
    decided_by: decider?.name ?? null,
    store_connected:
      orderIngestUrls() !== null &&
      stores.items.some((c) => c.status === "active" && storePlatform(c)),
  };
}

export const ORGANIZATION_INGESTION_CONSENT_GET = defineTool({
  name: "ORGANIZATION_INGESTION_CONSENT_GET",
  description:
    "Whether the organization lets Studio ingest its store data for the Monitor, and who decided.",
  annotations: {
    title: "Get Ingestion Consent",
    readOnlyHint: true,
    destructiveHint: false,
    idempotentHint: true,
    openWorldHint: false,
  },
  inputSchema: z.object({}),
  outputSchema: StateSchema,
  handler: async (_input, ctx) => {
    requireAuth(ctx);
    await ctx.access.check();
    return consentState(ctx);
  },
});

export const ORGANIZATION_INGESTION_CONSENT_SET = defineTool({
  name: "ORGANIZATION_INGESTION_CONSENT_SET",
  description:
    "Allow or stop the ingestion of the organization's store data. Stopping pauses it and the Monitor's alerts and deletes nothing. Only on the person's explicit request.",
  annotations: {
    title: "Set Ingestion Consent",
    readOnlyHint: false,
    destructiveHint: true,
    idempotentHint: true,
    openWorldHint: false,
  },
  inputSchema: z.object({ granted: z.boolean() }),
  outputSchema: StateSchema,
  handler: async ({ granted }, ctx) => {
    requireAuth(ctx);
    await ctx.access.check();
    const org = requireOrganization(ctx);
    const userId = getUserId(ctx);
    if (!userId) throw new Error("A signed-in user is required");
    await ctx.storage.organizationSettings.setIngestionConsent(org.id, {
      granted,
      by: userId,
      at: new Date().toISOString(),
    });
    if (granted) await installAllOrderIngests(org.id);
    return consentState(ctx);
  },
});
