import { getProviders } from "@/ai-providers/registry";
import { mintGatewayJwt } from "@/auth/jwt";
import { setGatewayOrgPlan } from "@/billing/gateway-admin";
import { invalidateOrgFeaturesEverywhere } from "@/billing/plan-cache-broadcast";
import { getSettings } from "@/settings";

/** The plan a provisioned account's org is put on. */
export const PROVISIONED_ORG_PLAN_ID = "channel";

/** What the gateway answers for an org with no plan row. */
const NO_PLAN_ID = "free";

export type ProvisionedOrgPlanResult =
  | { status: "placed" }
  | { status: "skipped"; reason: "plans_disabled" | "has_plan" }
  | { status: "failed"; error: string };

/**
 * Puts a provisioned account's org on the gateway's internal `channel` plan:
 * chat and Kanban, with a small allowance. There is no free tier: an org with no
 * plan row reads as `free`, which grants no features, so chat with Dex is
 * refused until someone subscribes. Nobody can sign in to a provisioned org to
 * subscribe, so provisioning places the plan.
 *
 * Only an org still on `free` is moved. The gateway's admin route upserts, and
 * placing the plan on an org that already has one would overwrite it. The
 * read and the write are two calls; the gap is one request long, on an org
 * nobody can sign in to yet.
 *
 * Never throws. The org is already made, and failing the provision call would
 * not undo it; a later call for the same account tries again.
 */
export async function placeProvisionedOrgPlan(
  organizationId: string,
  asUserId: string,
): Promise<ProvisionedOrgPlanResult> {
  // With plans off the gate lets every org through: nothing to place.
  if (!getSettings().plansEnabled) {
    return { status: "skipped", reason: "plans_disabled" };
  }
  try {
    const adapter = getProviders().deco;
    if (!adapter?.getEntitlements) {
      throw new Error("the deco AI gateway adapter is not registered");
    }
    const current = await adapter.getEntitlements(
      await mintGatewayJwt(asUserId),
      organizationId,
    );
    const planId = current?.plan?.id;
    if (!planId) throw new Error("the gateway answered with no plan");
    if (planId !== NO_PLAN_ID) return { status: "skipped", reason: "has_plan" };

    await setGatewayOrgPlan({
      organizationId,
      planId: PROVISIONED_ORG_PLAN_ID,
      note: "channel account provision",
    });
    invalidateOrgFeaturesEverywhere(organizationId);
    console.info(
      JSON.stringify({
        event: "channel_account_plan_placed",
        organizationId,
        planId: PROVISIONED_ORG_PLAN_ID,
      }),
    );
    return { status: "placed" };
  } catch (err) {
    const error = String(err).slice(0, 300);
    console.error(
      JSON.stringify({
        event: "channel_account_plan_failed",
        organizationId,
        planId: PROVISIONED_ORG_PLAN_ID,
        error,
      }),
    );
    return { status: "failed", error };
  }
}
