/**
 * AI-gateway admin client for top-up credits. Idempotent at the gateway per
 * referenceId (unique ledger index), so callers may retry freely.
 */

import z from "zod";
import { getSettings } from "../settings";

/** Whether this deployment can reach the gateway admin API at all
 *  (self-hosted deployments can't). */
export function gatewayAdminConfigured(): boolean {
  const settings = getSettings();
  return settings.aiGatewayEnabled && !!settings.aiGatewayAdminToken;
}

/** A gateway refusal that retrying cannot fix. Carried as a type rather than a
 *  status check at each call site, because only the webhook's THROW/ACK choice
 *  depends on it. */
export class GatewayAdminPermanentError extends Error {
  constructor(
    readonly status: number,
    message: string,
    /** The gateway's own `error` text, when it sent one — fit to show a user. */
    readonly reason: string | null = null,
  ) {
    super(message);
    this.name = "GatewayAdminPermanentError";
  }
}

function errorReason(text: string): string | null {
  try {
    const parsed: unknown = JSON.parse(text);
    if (
      parsed &&
      typeof parsed === "object" &&
      "error" in parsed &&
      typeof parsed.error === "string"
    ) {
      return parsed.error;
    }
  } catch {
    // Not JSON: no reason to surface.
  }
  return null;
}

async function postGatewayAdmin(
  path: string,
  body: Record<string, unknown>,
  label: string,
): Promise<string> {
  const settings = getSettings();
  const res = await fetch(`${settings.aiGatewayUrl}${path}`, {
    method: "POST",
    headers: {
      Authorization: `Bearer ${settings.aiGatewayAdminToken}`,
      "Content-Type": "application/json",
    },
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(15_000),
  });
  // Drain the body on every path — otherwise the connection isn't released back to the pool.
  const text = await res.text().catch(() => "");
  if (!res.ok) {
    // A 4xx from a gateway that ANSWERED is a decision, not an outage: an
    // unknown plan id, a malformed body, a rejected token. The gateway's plans
    // route returns 400 for every one of them. Retrying a decision changes
    // nothing, and the caller here is a Stripe webhook — so throwing would
    // 500 the route and have Stripe redeliver a deterministic failure on its
    // full schedule, which ends with Stripe DISABLING the endpoint and every
    // org's billing events going with it. Distinguish it so the webhook can
    // acknowledge loudly instead. 408/429 are excluded: those do pass.
    const permanent =
      res.status >= 400 &&
      res.status < 500 &&
      res.status !== 408 &&
      res.status !== 429;
    const message = `${label} failed (${res.status}): ${text}`;
    throw permanent
      ? new GatewayAdminPermanentError(res.status, message, errorReason(text))
      : new Error(message);
  }
  return text;
}

/**
 * Place the org on a gateway plan.
 *
 * Through the gateway's ADMIN route, not the user-facing
 * `PUT /api/teams/:orgId/plan`: that one requires a user JWT and there is no
 * user in a webhook. The admin token is the right authority here anyway — the
 * caller is Stripe telling us what was paid for.
 *
 * `free` is a real plan id at the gateway; the gateway's admin route routes it
 * through `removeOrgPlan`, so a cancellation also clears any per-org override.
 * THROWS on failure: the webhook lets Stripe redeliver, and placing a plan is
 * idempotent.
 *
 * The two unconfigured cases are NOT the same, and collapsing them into one
 * silent `return` is what made a paid upgrade grant nothing and a cancellation
 * revoke nothing, with no log, no throw and no boot check — against this
 * docblock, the caller's own comment and the rollout doc, all three of which
 * say it throws. Stripe saw a 200 and never redelivered, and `AI_PLAN_SET`
 * cannot repair it because it accepts nothing but `free`.
 */
export async function setGatewayOrgPlan(input: {
  organizationId: string;
  planId: string;
  note: string;
}): Promise<void> {
  const settings = getSettings();
  if (!settings.aiGatewayEnabled) {
    // No gateway in this deployment (self-hosted), so there are no
    // entitlements to place. Not an error: the subscription itself is still
    // valid and the billing row is still written.
    return;
  }
  if (!settings.aiGatewayAdminToken) {
    // There IS a gateway and we cannot write to it. That is a payment taken
    // for an entitlement never granted, so it throws and Stripe retries until
    // the token is restored — exactly what `creditGatewayTopUp` does, for a
    // liability that is no larger.
    throw new Error(
      "DECO_AI_GATEWAY_ADMIN_TOKEN is not set — cannot place the gateway plan",
    );
  }
  await postGatewayAdmin(
    "/api/admin/plans",
    {
      orgId: input.organizationId,
      planId: input.planId,
      note: input.note,
    },
    "gateway plan change",
  );
}

/** What the buyer paid for a top-up: the price before tax, in the payment
 *  currency's cents, and Studio's fee inside it. */
export interface TopUpPayment {
  paidCents: number;
  currency: string;
  feeCents: number;
  feePercent: number | null;
}

/**
 * Credit purchased AI credits to the org's gateway ledger. The top-up webhook
 * THROWS on failure and lets Stripe's redelivery be the retry queue — the
 * gateway referenceId dedupe makes every replay a no-op.
 */
export async function creditGatewayTopUp(input: {
  organizationId: string;
  amountCents: number;
  referenceId: string;
  /** Kept beside the credit so the admin shows the fee. Absent for sessions
   *  that cannot say what was paid. */
  payment?: TopUpPayment | null;
}): Promise<void> {
  if (!gatewayAdminConfigured()) {
    // The top-up tool only offers the mesh checkout when the gateway admin is
    // configured, so reaching here means config was REMOVED mid-flight.
    // Throwing keeps the webhook redelivering until it's restored.
    throw new Error("gateway admin not configured — cannot credit top-up");
  }
  await postGatewayAdmin(
    "/api/admin/credits",
    {
      orgId: input.organizationId,
      amountCents: input.amountCents,
      description: "Studio credit top-up (Stripe)",
      referenceId: input.referenceId,
      ...(input.payment ? { payment: input.payment } : {}),
    },
    "gateway top-up credit",
  );
}

const invoiceUpgradeResponseSchema = z.object({
  replayed: z.boolean(),
  upgrade: z.object({ id: z.string(), fromPlanId: z.string() }),
});

/**
 * "Add to my invoice": the gateway moves the org and records the upgrade for
 * finance in one call, and re-checks the rule itself. A refusal comes back as
 * a GatewayAdminPermanentError whose `reason` is the gateway's own sentence.
 * `replayed` means this upgrade was already placed — a retry, not a new one.
 */
export async function requestGatewayInvoiceUpgrade(input: {
  organizationId: string;
  planId: string;
  requestedBy: string;
}): Promise<z.infer<typeof invoiceUpgradeResponseSchema>> {
  if (!gatewayAdminConfigured()) {
    throw new Error("gateway admin not configured — cannot place the plan");
  }
  const text = await postGatewayAdmin(
    "/api/admin/plans/invoice-upgrade",
    {
      orgId: input.organizationId,
      planId: input.planId,
      requestedBy: input.requestedBy,
    },
    "gateway invoice upgrade",
  );
  let body: unknown = null;
  try {
    body = JSON.parse(text);
  } catch {}
  const parsed = invoiceUpgradeResponseSchema.safeParse(body);
  if (!parsed.success) {
    // A gateway without this route answers 200 with its HTML app shell.
    // Nothing was placed or recorded there.
    throw new Error(
      "Adding a plan to your invoice is unavailable right now. Nothing was changed.",
    );
  }
  return parsed.data;
}

const invoiceCreditsResponseSchema = z.object({
  credit: z.object({ id: z.string(), priceCents: z.number().int() }),
});

/**
 * AI credits "on my invoice": the gateway credits the org now and records the
 * price (credit + fee) for finance to bill on the next monthly invoice. It
 * re-checks the flag, the cap and the one-pending rule itself; a refusal comes
 * back as a GatewayAdminPermanentError whose `reason` is its sentence.
 */
export async function requestGatewayInvoiceCredits(input: {
  organizationId: string;
  creditCents: number;
  feePercent: number;
  requestedBy: string;
}): Promise<{ id: string; priceCents: number }> {
  if (!gatewayAdminConfigured()) {
    throw new Error("gateway admin not configured — cannot add credits");
  }
  const text = await postGatewayAdmin(
    "/api/admin/credits/invoice",
    {
      orgId: input.organizationId,
      creditUsd: input.creditCents / 100,
      feePercent: input.feePercent,
      requestedBy: input.requestedBy,
    },
    "gateway invoice credits",
  );
  let body: unknown = null;
  try {
    body = JSON.parse(text);
  } catch {}
  const parsed = invoiceCreditsResponseSchema.safeParse(body);
  if (!parsed.success) {
    throw new Error(
      "Adding credits to your invoice is unavailable right now. Nothing was charged.",
    );
  }
  return {
    id: parsed.data.credit.id,
    priceCents: parsed.data.credit.priceCents,
  };
}

const pendingChargesSchema = z.object({
  charges: z.array(
    z.object({
      kind: z.string(),
      usdCents: z.number(),
      creditCents: z.number().optional(),
      createdAt: z.string().optional(),
    }),
  ),
});

/**
 * The org's credit purchases still waiting for its invoice, summed, or null. Throws
 * when the gateway cannot answer: the caller must not offer the option on a
 * guess.
 */
export async function getGatewayPendingInvoiceCredit(
  organizationId: string,
  now = new Date(),
): Promise<{
  priceCents: number;
  creditCents: number;
  createdAt: string;
} | null> {
  if (!gatewayAdminConfigured()) {
    throw new Error("gateway admin not configured");
  }
  const settings = getSettings();
  const month = now.toISOString().slice(0, 7);
  const res = await fetch(
    `${settings.aiGatewayUrl}/api/admin/invoice-charges?month=${month}&orgIds=${encodeURIComponent(organizationId)}`,
    {
      headers: { Authorization: `Bearer ${settings.aiGatewayAdminToken}` },
      signal: AbortSignal.timeout(5_000),
    },
  );
  const text = await res.text().catch(() => "");
  if (!res.ok) throw new Error(`gateway invoice charges → ${res.status}`);
  let body: unknown = null;
  try {
    body = JSON.parse(text);
  } catch {}
  const parsed = pendingChargesSchema.safeParse(body);
  if (!parsed.success)
    throw new Error("gateway invoice charges: unexpected answer");
  // Purchases stack until finance bills them, so the org may have several.
  const credits = parsed.data.charges.filter((c) => c.kind === "credits");
  if (credits.length === 0) return null;
  return {
    priceCents: credits.reduce((sum, c) => sum + c.usdCents, 0),
    creditCents: credits.reduce((sum, c) => sum + (c.creditCents ?? 0), 0),
    createdAt: credits
      .map((c) => c.createdAt ?? "")
      .reduce((a, b) => (b > a ? b : a), ""),
  };
}

const TOPUP_FEE_TTL_MS = 60_000;
let topUpFeeCache: { value: number | null; at: number } | null = null;

/**
 * The top-up fee finance set in the gateway admin, in percent. Null when it
 * was never set there or the gateway cannot answer — the caller keeps its
 * STUDIO_TOPUP_FEE_PERCENT default, so a gateway blip never blocks a
 * checkout. Read on every checkout, so cached for a minute; a failed read
 * keeps the last good value.
 */
export async function getGatewayTopUpFeePercent(
  now = Date.now(),
): Promise<number | null> {
  if (!gatewayAdminConfigured()) return null;
  if (topUpFeeCache && now - topUpFeeCache.at < TOPUP_FEE_TTL_MS) {
    return topUpFeeCache.value;
  }
  const settings = getSettings();
  try {
    const res = await fetch(
      `${settings.aiGatewayUrl}/api/admin/settings/topup-fee`,
      {
        headers: { Authorization: `Bearer ${settings.aiGatewayAdminToken}` },
        signal: AbortSignal.timeout(3_000),
      },
    );
    const text = await res.text().catch(() => "");
    if (!res.ok) return topUpFeeCache?.value ?? null;
    let body: unknown = null;
    try {
      body = JSON.parse(text);
    } catch {}
    const parsed = z
      .object({ feePercent: z.number().min(0).max(100).nullable() })
      .safeParse(body);
    if (!parsed.success) return topUpFeeCache?.value ?? null;
    topUpFeeCache = { value: parsed.data.feePercent, at: now };
    return parsed.data.feePercent;
  } catch {
    return topUpFeeCache?.value ?? null;
  }
}

/** Tests only: forget the cached fee. */
export function forgetGatewayTopUpFee(): void {
  topUpFeeCache = null;
}
