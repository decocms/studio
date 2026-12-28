/**
 * Whether an organization may use the task board's AI — the single predicate
 * that gates the Plan page (it replaced the retired `plan_page_enabled` flag
 * and its manual per-site switch).
 *
 * It is the exact condition the board itself enforces before it dispatches a
 * Super Agent run (`enqueueAgentRunForTask` / `nudgeThread` in
 * `tools/task-board`): the `kanban` feature is in the plan AND the org's AI
 * budget is not spent. "Board enabled" is the `kanban` entitlement; "board AI
 * usable" is the shared AI-budget stop. Both fail open when the gateway has no
 * answer (self-hosted, plans off, a blip), like every other plan gate.
 */

import type { StudioContext } from "./studio-context";
import { orgAiBudgetAvailable, orgHasFeature } from "./plan-feature-gate";

/**
 * True when the org has the board (`kanban`) feature AND its AI budget is
 * available — i.e. a board AI run would be allowed right now.
 */
export async function orgCanUseBoardAi(
  ctx: StudioContext,
  organizationId: string,
): Promise<boolean> {
  if (!(await orgHasFeature(ctx, organizationId, "kanban"))) return false;
  return orgAiBudgetAvailable(ctx, organizationId);
}
