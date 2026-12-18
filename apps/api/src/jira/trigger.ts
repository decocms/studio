/**
 * "An issue entered a Jira status that a `jira_transition` trigger watches —
 * fire its automation on the issue."
 *
 * The one act behind both the webhook and the safety-net poll. This half only
 * decides that a move counts and which trigger it answers; the automation
 * fire workflow runs it on the issue (`automations/jira-run.ts`).
 *
 * A trigger reacts to where an issue RESTS, not to each drop (`settle.ts`): a
 * card dragged through a column, or into the wrong one and straight back,
 * fires nothing there and does not supersede the run it was waiting on.
 *
 * Idempotency is per TRANSITION, not per issue: `jira_trigger_claims` holds
 * one row per changelog entry and board, so a redelivered webhook or the poll
 * finding the same entry fires nothing, while the issue entering the column
 * again later is a new fire.
 *
 * A trigger watches one board (`trigger-board.ts`): a move counts for the
 * triggers of the boards the issue is on.
 */

import { enqueueAutomationFire } from "@/automations/dbos-sync";
import type { StudioContext } from "@/core/studio-context";
import type { AutomationTrigger, OrgJiraIntegration } from "@/storage/types";
import { JiraClient } from "./client";
import {
  directionOf,
  needsDirection,
  pickRule,
  ruleFromColumns,
} from "./rule-from";
import { type Settled, settle, settleWindowMs } from "./settle";
import { isBound, triggersByBoard } from "./trigger-board";

type ChannelColumns = Pick<
  AutomationTrigger,
  "channel_connection_id" | "channel_conversation_id"
>;

/** A status change the webhook reported. Only its identity: what the change
 *  amounts to is read back from the issue's history once it has settled. */
export interface IssueTransition {
  issueId: string;
  issueKey: string;
  /** The status NAME the issue landed in, for logs; a rule reacts to where
   *  the issue rests, which a later drop may change. */
  toStatus: string;
  /** Jira's id for this changelog entry: the transition's identity. */
  changelogId: string;
}

/**
 * The status change a Jira webhook payload reports, or null when the event is
 * not one (a comment, a field edit, an unrelated event type).
 */
export function parseWebhookTransition(
  payload: unknown,
): IssueTransition | null {
  if (typeof payload !== "object" || payload === null) return null;
  const p = payload as {
    webhookEvent?: unknown;
    issue?: { id?: unknown; key?: unknown };
    changelog?: {
      id?: unknown;
      items?: Array<{ field?: unknown; toString?: unknown }>;
    };
  };
  if (p.webhookEvent !== "jira:issue_updated") return null;
  const issueId = p.issue?.id;
  const issueKey = p.issue?.key;
  const changelogId = p.changelog?.id;
  if (
    (typeof issueId !== "string" && typeof issueId !== "number") ||
    typeof issueKey !== "string" ||
    (typeof changelogId !== "string" && typeof changelogId !== "number")
  ) {
    return null;
  }
  const status = p.changelog?.items?.find((item) => item.field === "status");
  if (!status || typeof status.toString !== "string") return null;
  return {
    issueId: String(issueId),
    issueKey,
    toStatus: status.toString,
    changelogId: String(changelogId),
  };
}

export type TriggerOutcome =
  | "fired"
  | "no_rule"
  | "duplicate"
  | "disabled"
  /** Not settled yet, or a later move decides instead — see `settle.ts`. */
  | Exclude<Settled["kind"], "moved">;

/**
 * The boards a settled move is checked on, each with the triggers watching
 * it. `onlyBoard` is the board the caller found the issue on (the poll);
 * without it (the webhook) every board is a candidate, and one a bound
 * trigger watches is checked for the issue first. A trigger bound to nothing
 * is never checked: it fires the way it did before boards were per trigger.
 */
export function boardsForMove<T extends ChannelColumns>(
  triggers: readonly T[],
  integration: Pick<OrgJiraIntegration, "connectionId" | "boardId">,
  onlyBoard?: string,
): Array<{ board: string | null; triggers: T[]; checkIssue: boolean }> {
  return [...triggersByBoard(triggers, integration)]
    .filter(([board]) => onlyBoard === undefined || board === onlyBoard)
    .map(([board, onBoard]) => ({
      board,
      triggers: onBoard,
      checkIssue:
        onlyBoard === undefined && board !== null && onBoard.some(isBound),
    }));
}

/**
 * Fire the automation for where an issue came to rest, if a trigger on that
 * status answers where it came from and nothing fired for this move already.
 *
 * `changelogId` is the move the webhook reported, and the caller has waited
 * the settle window since; the poll omits it and passes `now`, asking about the
 * issue's latest move, and `boardId`, the board it found the issue on. Either
 * way the claim is on the move that settled, so the two never both fire it.
 * Each watched board holding the issue fires its own trigger once.
 */
export async function triggerRunForSettledMove(
  ctx: StudioContext,
  integration: OrgJiraIntegration,
  target: {
    issueId: string;
    issueKey: string;
    changelogId?: string;
    now?: number;
    boardId?: string;
  },
): Promise<TriggerOutcome> {
  if (!integration.enabled) return "disabled";
  const orgId = integration.organizationId;
  const client = new JiraClient(
    integration.siteUrl,
    integration.email,
    integration.apiToken,
  );
  const settled = settle(await client.listStatusChanges(target.issueId), {
    changeId: target.changelogId,
    now: target.now,
    windowMs: settleWindowMs(),
  });
  if (!settled) return "no_rule";
  if (settled.kind !== "moved") return settled.kind;
  const { change, from } = settled;
  const triggers = (
    await ctx.storage.automations.listJiraTransitionTriggers(orgId, {
      jiraStatus: change.to,
      activeOnly: true,
    })
  ).map((trigger) => ({ ...trigger, from: ruleFromColumns(trigger) }));

  const picked: Array<{
    trigger: (typeof triggers)[number];
    board: string | null;
  }> = [];
  for (const candidate of boardsForMove(
    triggers,
    integration,
    target.boardId,
  )) {
    const { board } = candidate;
    let watching = candidate.triggers;
    if (candidate.checkIssue && board) {
      // A board whose scope can't be read fires nothing; the others still do.
      const onBoard = await client
        .isOnBoard(board, target.issueKey)
        .catch((err: unknown) => {
          console.warn(
            `[jira-trigger] could not check board ${board} for ${target.issueKey}:`,
            err instanceof Error ? err.message : err,
          );
          return false;
        });
      if (!onBoard) watching = watching.filter((t) => !isBound(t));
    }
    const direction =
      needsDirection(watching) && board
        ? directionOf(
            await client.getBoardColumnStatusIds(board),
            from.id,
            change.toId,
          )
        : null;
    const trigger = pickRule(watching, from.name, direction);
    if (trigger) picked.push({ trigger, board });
  }
  if (picked.length === 0) return "no_rule";

  let fired = false;
  for (const { trigger, board } of picked) {
    // Per board, so two boards holding the issue each fire once. The bare
    // changelog id is what the release before boards claimed.
    const claimed = await ctx.storage.jiraIntegrations.claimTrigger(
      orgId,
      target.issueId,
      board ? `${change.id}:board:${board}` : change.id,
    );
    if (!claimed) continue;
    await enqueueAutomationFire(
      {
        automationId: trigger.automation_id,
        organizationId: orgId,
        triggerId: trigger.id,
        target: {
          kind: "jira",
          issues: [target.issueId],
          move: {
            toStatus: change.to,
            fromStatus: from.name,
            movedBy: change.by,
            movedAt: new Date(change.at).toISOString(),
          },
          eventKey: change.id,
        },
      },
      { idempotencyKey: `jira:${trigger.id}:${change.id}` },
    );
    fired = true;
  }
  return fired ? "fired" : "duplicate";
}
