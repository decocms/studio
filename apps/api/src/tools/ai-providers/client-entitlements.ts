import type { PlanEntitlements } from "../../ai-providers/types";

/**
 * What an ORG may see of its own entitlements.
 *
 * `PlanEntitlements` carries the deco-admin model pin, and §6 of the pricing
 * doc withholds the model's *name* below Ultra — not just the picker. So this
 * is an explicit allowlist rather than a `delete`: a field added to the wire
 * later is omitted by default instead of leaking on the next gateway deploy.
 *
 * Pure and exported so the omission is a unit test rather than a code review.
 */
export type ClientEntitlements = Omit<
  PlanEntitlements,
  "modelPins" | "credits"
> & {
  credits: ClientCredits | null;
};

/**
 * The wallet as the org sees it. `remainingUsd` is null when the amount is
 * withheld; `available` still says whether there is credit to spend, because
 * the composer needs it to keep chat running on a full bar.
 */
export interface ClientCredits {
  remainingUsd: number | null;
  available: boolean;
}

/**
 * Plans whose credit is put there by deco under the contract (an AI Service's
 * monthly share), not bought by the org. The org is not shown how much is
 * left: that amount is deco's to manage, not a balance the client draws on.
 */
const CREDIT_AMOUNT_WITHHELD_PLAN_IDS: ReadonlySet<string> = new Set([
  "custom",
]);

function toClientCredits(ent: PlanEntitlements): ClientCredits | null {
  if (!ent.credits) return null;
  const remaining = ent.credits.remainingUsd;
  return {
    remainingUsd: CREDIT_AMOUNT_WITHHELD_PLAN_IDS.has(ent.plan.id)
      ? null
      : remaining,
    available: remaining > 0,
  };
}

export function toClientEntitlements(
  ent: PlanEntitlements,
): ClientEntitlements {
  return {
    plan: ent.plan,
    features: ent.features,
    usage: ent.usage,
    credits: toClientCredits(ent),
    tasks: ent.tasks,
    periodStart: ent.periodStart,
    periodEnd: ent.periodEnd,
  };
}
