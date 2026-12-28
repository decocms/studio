import { orgFlagEnabled } from "@decocms/shared/organization/schema";
import { z } from "zod";
import type { StudioContext } from "../../core/studio-context";
import { getSettings } from "../../settings";

/**
 * Why the diagnosis can't be used, as the Plan page reads it. `flag_off` is a
 * retired reason kept for contract stability — the Plan page no longer sits
 * behind a feature flag, so this module never returns it anymore. `service_unset`
 * (no external engine and the built-in one off) is the only "off" it produces.
 */
export type PlanDiagnosisUnavailable = "flag_off" | "service_unset";

const EngineUrlSchema = z.url({ protocol: /^https?$/ });

/** The engine's MCP endpoint from PLAN_DIAGNOSIS_MCP_URL; a malformed value counts as unset. */
function resolvePlanDiagnosisMcpUrl(): string | undefined {
  const parsed = EngineUrlSchema.safeParse(getSettings().planDiagnosisMcpUrl);
  return parsed.success ? parsed.data : undefined;
}

/**
 * Which diagnosis engine serves this org's Plan page, if any. With
 * `plan_engine_native` it runs inside Studio; otherwise only where this
 * deployment knows the external engine. No longer gated by the retired
 * `plan_page_enabled` flag — the Plan page is open to every org with the AI
 * service, gated in the UI — so this never returns `flag_off`.
 */
export async function planDiagnosisAvailability(
  ctx: StudioContext,
  organizationId: string,
): Promise<
  | { ok: true; engine: "native" }
  | { ok: true; engine: "connection"; url: string }
  | { ok: false; reason: PlanDiagnosisUnavailable }
> {
  const settings = await ctx.storage.organizationSettings.get(organizationId);
  if (orgFlagEnabled(settings?.flags, "plan_engine_native")) {
    return { ok: true, engine: "native" };
  }
  const url = resolvePlanDiagnosisMcpUrl();
  return url
    ? { ok: true, engine: "connection", url }
    : { ok: false, reason: "service_unset" };
}
