import z from "zod";
import { defineTool } from "../../core/define-tool";
import {
  getUserId,
  requireAuth,
  requireOrganization,
} from "../../core/studio-context";
import { getProviders } from "../../ai-providers/registry";
import { mintGatewayJwt } from "../../auth/jwt";
import {
  GatewayAdminPermanentError,
  gatewayAdminConfigured,
  getGatewayPendingInvoiceCredit,
  getGatewayTopUpFeePercent,
  requestGatewayInvoiceCredits,
} from "../../billing/gateway-admin";
import { getSettings } from "../../settings";
import { captureOrgEvent } from "@/posthog";

/** US$ 20, 50, 100 and 250 — the gateway caps one purchase at US$ 250. */
export const INVOICE_CREDIT_PRESETS_CENTS = [2000, 5000, 10000, 25000] as const;

/**
 * Why AI credits on invoice must be refused, or null when they may go ahead.
 * It hands out credit with no payment, so every unknown refuses — the same
 * bias as the invoice plan upgrade.
 */
export function invoiceCreditsRefusal(input: {
  plansEnabled: boolean;
  entitlements: { features: Record<string, boolean> } | null;
  subscriptionBound: boolean;
  hasPending: boolean;
}): string | null {
  if (!input.plansEnabled) return "Plans are not enabled on this deployment.";
  if (!input.entitlements) return "Could not read this organization's plan.";
  if (input.entitlements.features.invoice_upgrade !== true) {
    return "This organization cannot add AI credits to its invoice.";
  }
  if (input.subscriptionBound) {
    return "This organization pays by card — top up with a card instead.";
  }
  if (input.hasPending) {
    return "A credit purchase is already waiting for the next invoice.";
  }
  return null;
}

async function feePercent(): Promise<number> {
  return (await getGatewayTopUpFeePercent()) ?? getSettings().topupFeePercent;
}

/** Fresh entitlements (past the feature gate's cache) and the card binding. */
async function readOrgState(
  ctx: Parameters<Parameters<typeof defineTool>[0]["handler"]>[1],
) {
  requireAuth(ctx);
  const org = requireOrganization(ctx);
  await ctx.access.check();
  const userId = getUserId(ctx);
  if (!userId) throw new Error("Unable to determine user ID");
  const plansEnabled = getSettings().plansEnabled && gatewayAdminConfigured();
  const billing = await ctx.storage.organizationBilling.getBilling(org.id);
  const adapter = getProviders().deco;
  let entitlements: { features: Record<string, boolean> } | null = null;
  if (plansEnabled && adapter?.getEntitlements) {
    const read = await adapter.getEntitlements(
      await mintGatewayJwt(userId),
      org.id,
    );
    if (read.features && typeof read.features === "object") {
      entitlements = { features: read.features };
    }
  }
  return {
    org,
    userId,
    plansEnabled,
    entitlements,
    subscriptionBound: !!billing?.stripeSubscriptionId,
  };
}

/**
 * Whether the org may put AI credits on its invoice, and what is already
 * waiting there. `available` is false for every org deco did not enable.
 */
export const AI_CREDITS_INVOICE_STATUS = defineTool({
  name: "AI_CREDITS_INVOICE_STATUS",
  description:
    "Whether this organization can add AI credits to its next deco invoice, the fee, and any purchase still waiting for that invoice.",
  inputSchema: z.object({}),
  outputSchema: z.object({
    available: z.boolean(),
    feePercent: z.number(),
    pending: z
      .object({ priceCents: z.number(), createdAt: z.string() })
      .nullable(),
  }),
  handler: async (_input, ctx) => {
    const state = await readOrgState(ctx);
    const base = invoiceCreditsRefusal({ ...state, hasPending: false });
    if (base) return { available: false, feePercent: 0, pending: null };
    return {
      available: true,
      feePercent: await feePercent(),
      pending: await getGatewayPendingInvoiceCredit(state.org.id),
    };
  },
});

/**
 * Give the org AI credits now and put the price (credit + fee) on its next
 * deco invoice. The gateway re-checks the flag, the cap and the one-pending
 * rule and records the charge finance bills from in the same call.
 */
export const AI_CREDITS_INVOICE_TOPUP = defineTool({
  name: "AI_CREDITS_INVOICE_TOPUP",
  description:
    "Add AI credits now and bill them on the organization's next deco invoice. Only for organizations deco enabled for invoice billing.",
  inputSchema: z.object({
    creditCents: z.union([
      z.literal(2000),
      z.literal(5000),
      z.literal(10000),
      z.literal(25000),
    ]),
  }),
  outputSchema: z.object({
    creditCents: z.number(),
    priceCents: z.number(),
    feePercent: z.number(),
  }),
  handler: async (input, ctx) => {
    const state = await readOrgState(ctx);
    const refusal = invoiceCreditsRefusal({
      ...state,
      hasPending: (await getGatewayPendingInvoiceCredit(state.org.id)) !== null,
    });
    if (refusal) throw new Error(refusal);

    const fee = await feePercent();
    let charged: { id: string; priceCents: number };
    try {
      charged = await requestGatewayInvoiceCredits({
        organizationId: state.org.id,
        creditCents: input.creditCents,
        feePercent: fee,
        requestedBy: ctx.auth.user?.email ?? state.userId,
      });
    } catch (err) {
      if (err instanceof GatewayAdminPermanentError && err.reason) {
        throw new Error(err.reason);
      }
      throw err;
    }
    captureOrgEvent({
      event: "credits_invoice_topup",
      organizationId: state.org.id,
      userId: state.userId,
      properties: {
        credit_cents: input.creditCents,
        price_cents: charged.priceCents,
      },
    });
    return {
      creditCents: input.creditCents,
      priceCents: charged.priceCents,
      feePercent: fee,
    };
  },
});
