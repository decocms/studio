/**
 * Whether an organization has the AI service enabled — the single gate that
 * replaced the `plan_page_enabled` org flag and its manual per-site switch.
 *
 * "AI service enabled" means the org holds at least one hosted AI-provider key
 * (see `HOSTED_PROVIDER_IDS`): the deco gateway key auto-provisioned when the
 * gateway is on, or any key an admin added. It is the same signal the web shell
 * reads through `useHostedAiProviderKeys` (the blog's `hasAi`), so a surface
 * gated here and its UI agree on who may use — and pay for — the feature.
 */

import { isHostedProviderId } from "@decocms/shared/sdk";
import type { StudioContext } from "./studio-context";

/**
 * True when `organizationId` has at least one hosted AI-provider key. Any
 * hosted key powers (and bills) the org's AI work, so its presence is what
 * "the AI service is on for this org" means.
 */
export async function orgHasAiService(
  ctx: StudioContext,
  organizationId: string,
): Promise<boolean> {
  const keys = await ctx.storage.aiProviderKeys.list({ organizationId });
  return keys.some((key) => isHostedProviderId(key.providerId));
}
