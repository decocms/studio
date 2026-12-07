/**
 * Shared helpers for webhook automation triggers.
 *
 * Webhook triggers authenticate inbound POSTs with a Better Auth API key
 * scoped to the trigger id via `{ webhook_<trigger_id>: ["FIRE"] }`.
 *
 * Defined here (rather than inline in the route or tools) so the permission
 * key shape stays consistent across trigger creation, rotation, and the
 * webhook callback route.
 */

import type { StudioContext } from "../../core/studio-context";
import type { AutomationTrigger } from "../../storage/types";

export function webhookPermissionResource(triggerId: string): string {
  return `webhook_${triggerId}`;
}

export function webhookUrl(
  baseUrl: string,
  orgSlug: string | undefined,
  triggerId: string,
): string {
  if (!orgSlug) {
    throw new Error(
      "Cannot build webhook URL: organization slug missing from request context",
    );
  }
  return `${baseUrl}/api/${orgSlug}/webhooks/${triggerId}`;
}

/**
 * Revoke the Better Auth API key a webhook trigger owns, so a leaked token
 * can't outlive the trigger. Best-effort: callers delete the trigger row
 * first, which already kills the URL, so a key that is gone (or can't be
 * deleted by this caller) only logs.
 */
export async function revokeWebhookTriggerKey(
  ctx: StudioContext,
  trigger: Pick<AutomationTrigger, "id" | "type" | "api_key_id">,
  logTag: string,
): Promise<void> {
  if (trigger.type !== "webhook" || !trigger.api_key_id) return;
  try {
    await ctx.boundAuth.apiKey.delete(trigger.api_key_id);
  } catch (err) {
    console.warn(
      `[${logTag}] failed to delete api key ${trigger.api_key_id} for trigger ${trigger.id}:`,
      err instanceof Error ? err.message : err,
    );
  }
}
