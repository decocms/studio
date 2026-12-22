/**
 * The Jira `issue_transitioned` event of a `channel_trigger`: an issue of
 * the connection's site came to rest in a status (`settle.ts`). Its params
 * name the status (`to_status`, any when left out) and which moves into it
 * count, by where the issue came from (`from`, `rule-from.ts`). The
 * `jira_transition` trigger it replaces (migration 324) kept the same two
 * in `column_key` and `from_kind`/`from_statuses`.
 *
 * A move answers one trigger: a trigger on its status first, else one on
 * any status, each picked by origin (`pickRule`). Two runs on one issue
 * would each supersede the other.
 *
 * A leaf module (zod and `rule-from.ts`): the providers' event list reads
 * it, and `trigger.ts` imports much of the app.
 */

import { z } from "zod";
import {
  type Direction,
  JiraStatusNameSchema,
  normalizeFrom,
  pickRule,
  type RuleFrom,
  RuleFromSchema,
  ruleConflict,
} from "./rule-from";

export const ISSUE_TRANSITIONED_EVENT = "issue_transitioned";

export const IssueTransitionParamsSchema = z
  .object({
    /** The status an issue enters: a status name of the board
     *  (JIRA_BOARD_COLUMNS_LIST), not a column name. Any when left out. */
    to_status: JiraStatusNameSchema.optional(),
    from: RuleFromSchema.optional(),
  })
  .strict();

export type IssueTransitionParams = z.infer<typeof IssueTransitionParamsSchema>;

/** A trigger's rule: its status (null for any) and origin. */
interface TransitionRule {
  toStatus: string | null;
  from: RuleFrom;
}

/** The rule a trigger's stored params hold; null when they don't parse. */
export function transitionRuleOf(params: string | null): TransitionRule | null {
  let raw: unknown = {};
  if (params) {
    try {
      raw = JSON.parse(params);
    } catch {
      return null;
    }
  }
  const parsed = IssueTransitionParamsSchema.safeParse(raw);
  if (!parsed.success) return null;
  return {
    toStatus: parsed.data.to_status ?? null,
    from: normalizeFrom(parsed.data.from ?? { kind: "any" }),
  };
}

/** The params to store for a rule: `from` left out when any. */
export function transitionParams(rule: TransitionRule): IssueTransitionParams {
  const from = normalizeFrom(rule.from);
  return {
    ...(rule.toStatus ? { to_status: rule.toStatus } : {}),
    ...(from.kind === "any" ? {} : { from }),
  };
}

/**
 * The one trigger a move into `toStatus` answers: of those on that status,
 * by origin; else of those on any status, by origin.
 */
export function pickTransitionTrigger<R extends { rule: TransitionRule }>(
  triggers: readonly R[],
  toStatus: string,
  origin: string | null,
  direction: Direction,
): R | null {
  const on = (status: string | null) =>
    triggers
      .filter((t) => t.rule.toStatus === status)
      .map((t) => ({ trigger: t, from: t.rule.from }));
  return (
    pickRule(on(toStatus), origin, direction)?.trigger ??
    pickRule(on(null), origin, direction)?.trigger ??
    null
  );
}

/** Why `rule` can't join `others`, the rules already on the connection, or
 *  null when it can: two on the same status (or both on any) may not answer
 *  the same origin. */
export function transitionConflict(
  rule: TransitionRule,
  others: readonly TransitionRule[],
): string | null {
  return ruleConflict(
    rule.toStatus ?? "any status",
    rule.from,
    others.filter((o) => o.toStatus === rule.toStatus).map((o) => o.from),
  );
}
