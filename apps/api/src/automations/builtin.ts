/**
 * Built-in automations: the ones Studio seeds in every org, told apart from
 * the ones people create by `automations.system_key`.
 *
 * A built-in fires like any automation: its starter is an ordinary trigger
 * row, its fires go through `fireAutomationWorkflow`, and nothing calls a
 * built-in directly. What still treats a built-in differently, all of it:
 *
 * - Every built-in:
 *   - runs with the org's context, not its creator's, and is never
 *     deactivated for a creator who left (`fireContext`, `dbos-workflow.ts`);
 *   - claims the card for whoever moved it, not for the member standing in
 *     as its creator (`card-run.ts`);
 *   - can only be turned on or off; the automation tools refuse edits,
 *     deletes, starter changes and manual runs (`tools/automations/*`).
 * - The implementer:
 *   - its starter skips a card already delegated to the Super Agent, whose
 *     run started when it was delegated (`card-run.ts`);
 *   - it is also fired by hand: Run, Re-run, a delegation, a card created or
 *     imported for the agent, a retry, a conflict fix (`fire-implementer.ts`).
 *     A manual fire runs when it is off and skips the column gates
 *     (`card-run.ts`, `dbos-workflow.ts`).
 * - The reviewer:
 *   - its on/off is still the org's `reviewer_enabled` flag, which the review
 *     gate's other readers (auto-merge, conflicts, admin flags) read; the tools
 *     read and write it through `withBuiltinActive` / `setFlagBackedActive`
 *     (this file), and its row stays active;
 *   - its starter, "pull request ready for review", is fired by the review
 *     sweep (`tools/task-board/enqueue-reviewer.ts`), which keeps the cycle,
 *     attempt, preview and verdict-nudge decisions; people can't use it yet
 *     (`tools/automations/trigger-add.ts`);
 *   - its card step starts the review run, not the board's run
 *     (`card-run.ts` → `tools/task-board/reviewer-run.ts`).
 * - Move cards from linked chats runs no agent: its starter is the board's run reactions, gated in `TaskBoardStorage.runMovesLinkedCards`.
 * - Ship merged pull requests and Track chat pull requests run no agent: their starter is code gated on `builtinActive`.
 * - Super Agent mentions: its starter is a comment (`tools/task-board/mention-runs.ts`), and its card step starts the run without claiming the card and ties it to the comment (`card-run.ts`).
 * - Dex: alerts runs as Dex, not with the org's context, and only in an org
 *   Dex is a member of; elsewhere its fires skip (`withRunner`,
 *   `fireContext`). It is the one built-in with its own prompt, and its
 *   starter, `alert_opened`, stays open to people.
 * - Dex: channels runs as Dex too (`runsAsDex`). It is seeded off, and only
 *   in an org with `channels_enabled` and a bot connection; on, it still
 *   answers only in a conversation whose dispatcher switch is on
 *   (`CHANNELS_CONVERSATION_DISPATCHER_SET`). Its starter, `channel_message`,
 *   stays open to people. Its segment pump runs the channel dispatcher instead
 *   of delivering a turn to a thread (`channel-segment-pump.ts` →
 *   `channel-dispatch/dex-channels.ts`).
 *
 * A new built-in adds its special case to this list. Its board run takes its
 * instructions from the board's column prompts, which is where an org
 * customizes it.
 *
 * Seeding is idempotent: an org gets each built-in once, and seeding again
 * never turns one on or off.
 */

import { DEX_EMAIL } from "@decocms/shared/auth/bot-account";
import { getDecopilotId } from "@decocms/shared/sdk";
import { LANES, reviewerEnabled } from "@decocms/shared/task-board";
import { sql, type Kysely } from "kysely";
import type { StudioContext } from "@/core/studio-context";
import type { AutomationsStorage } from "@/storage/automations";
import type { Database } from "@/storage/types";

/** The board's implementer: picks up an unassigned card that lands in In
 *  Progress. */
export const IMPLEMENTER_SYSTEM_KEY = "implementer";

/** The board's reviewer: reviews a card's pull request once it is ready. */
export const REVIEWER_SYSTEM_KEY = "reviewer";

/** Lets a run on a thread linked to a card move it like the Implementer's
 *  does (back from In Review, on to review or QA, retry or Backlog on a
 *  failure). Off, only the Implementer's run moves a card. */
export const LINKED_CHATS_SYSTEM_KEY = "linked_chats";

/** Moves a card under review to Post-deploy Validation once its pull
 *  request merged, wherever it was merged. */
export const PR_MERGED_SYSTEM_KEY = "pr_merged";

/** Puts a pull request a chat with no card opened on the board. */
export const CHAT_PR_SYSTEM_KEY = "chat_pr";

/** Runs the Super Agent on a card when a comment mentions it, and carries
 *  replies in a run's comment thread to that run. */
export const MENTIONS_SYSTEM_KEY = "agent_mentions";

/** Dex looks into each Monitor alert; what it does lives in the `dex`
 *  skill's Alerts section. */
const DEX_ALERTS_SYSTEM_KEY = "dex_alerts";

/** Dex answers messages addressed to a channel's bot, in the conversations
 *  whose dispatcher is on. */
export const DEX_CHANNELS_SYSTEM_KEY = "dex_channels";

/** The built-ins that run as Dex rather than with the org's context. */
const DEX_RUNS: readonly string[] = [
  DEX_ALERTS_SYSTEM_KEY,
  DEX_CHANNELS_SYSTEM_KEY,
];

/** Whether a built-in runs as Dex, in an org Dex is a member of. */
export function runsAsDex(systemKey: string | null): boolean {
  return systemKey !== null && DEX_RUNS.includes(systemKey);
}

/** The member a Dex built-in runs as; null where Dex isn't a member. */
export function dexMemberId(
  storage: Pick<AutomationsStorage, "memberIdByEmail">,
  organizationId: string,
): Promise<string | null> {
  return storage.memberIdByEmail(organizationId, DEX_EMAIL);
}

const DEX_ALERTS_PROMPT =
  "A Monitor alert opened; it is in the event below. " +
  "Follow the Alerts section of the `dex` skill.";

const BUILTINS = [
  {
    key: IMPLEMENTER_SYSTEM_KEY,
    name: "Implementer",
    triggerType: "board_column_transition",
    columnKey: LANES.progress,
    fromKind: "any",
  },
  {
    key: REVIEWER_SYSTEM_KEY,
    name: "Reviewer",
    triggerType: "board_pr_ready",
    columnKey: LANES.review,
    fromKind: null,
  },
  {
    key: LINKED_CHATS_SYSTEM_KEY,
    name: "Move cards from linked chats",
    triggerType: "linked_chat_run",
    columnKey: null,
    fromKind: null,
  },
  {
    key: PR_MERGED_SYSTEM_KEY,
    name: "Ship merged pull requests",
    triggerType: "board_pr_merged",
    columnKey: LANES.review,
    fromKind: null,
  },
  {
    key: CHAT_PR_SYSTEM_KEY,
    name: "Track chat pull requests",
    triggerType: "chat_pr_opened",
    columnKey: null,
    fromKind: null,
  },
  {
    key: MENTIONS_SYSTEM_KEY,
    name: "Super Agent mentions",
    triggerType: "card_mention",
    columnKey: null,
    fromKind: null,
  },
  {
    key: DEX_ALERTS_SYSTEM_KEY,
    name: "Dex: alerts",
    triggerType: "alert_opened",
    columnKey: null,
    fromKind: null,
    prompt: DEX_ALERTS_PROMPT,
  },
  {
    key: DEX_CHANNELS_SYSTEM_KEY,
    name: "Dex: channels",
    triggerType: "channel_message",
    columnKey: null,
    fromKind: null,
    // The trigger's defaults fill the rest (segments, debounce, limits).
    params: JSON.stringify({ addressed: "addressed" }),
    active: false,
    channelsOnly: true,
  },
] as const;

/** Built-ins whose starter people's automations can use too. */
const SHARED_STARTERS: string[] = [
  IMPLEMENTER_SYSTEM_KEY,
  DEX_ALERTS_SYSTEM_KEY,
  DEX_CHANNELS_SYSTEM_KEY,
];

/** The agent every built-in runs as: the org's Super Agent. */
const SUPER_AGENT_PREFIX = getDecopilotId("");

/**
 * Seed the built-ins an org lacks: `org`'s, with its creator, or every org's
 * when omitted. A row needs a creator; across orgs the earliest member
 * stands in, and an org with no member yet is seeded on the next boot.
 */
export async function ensureBuiltinAutomations(
  db: Kysely<Database>,
  org?: { id: string; createdBy: string },
): Promise<void> {
  const owners = org
    ? sql`select ${org.id}::text as org_id, ${org.createdBy}::text as user_id`
    : sql`
        select distinct on (m."organizationId")
               m."organizationId" as org_id, m."userId" as user_id
          from member m
         order by m."organizationId", m."createdAt" asc`;
  for (const builtin of BUILTINS) {
    const messages =
      "prompt" in builtin
        ? JSON.stringify([
            { role: "user", parts: [{ type: "text", text: builtin.prompt }] },
          ])
        : "[]";
    const active = "active" in builtin ? builtin.active : true;
    const params = "params" in builtin ? builtin.params : null;
    // A channels built-in only where there is a bot to answer as: channels
    // on, and a connection of a shared account (`personalAccount` is false
    // for `bot` and `cloud`), not one added with a key.
    const eligible =
      "channelsOnly" in builtin
        ? sql`select o.org_id, o.user_id from owners o
               where exists (
                 select 1 from organization_settings s
                  where s."organizationId" = o.org_id
                    and (s.flags::jsonb ->> 'channels_enabled') = 'true')
                 and exists (
                 select 1 from channels.connections k
                  where k.organization_id = o.org_id
                    and k.kind in ('bot', 'cloud')
                    and k.virtual_origin_id is null)`
        : sql`select o.org_id, o.user_id from owners o`;
    await sql`
      with owners as (${owners}), eligible as (${eligible}), seeded as (
        insert into automations
          (id, organization_id, name, active, created_by, messages, models,
           virtual_mcp_id, system_key)
        select 'auto_' || ${builtin.key} || '_' || org_id, org_id,
               ${builtin.name}, ${active}::boolean, user_id, ${messages}, '{"tier":"smart"}',
               ${SUPER_AGENT_PREFIX} || org_id, ${builtin.key}
          from eligible
        on conflict (organization_id, system_key)
          where system_key is not null do nothing
        returning id
      )
      insert into automation_triggers
        (id, automation_id, type, column_key, from_kind, params)
      select 'trg_' || id, id, ${builtin.triggerType}, ${builtin.columnKey},
             ${builtin.fromKind}, ${params}::text
        from seeded
    `.execute(db);
  }
}

/** The built-in a starter type belongs to, by name; people's automations
 *  can't use it. */
export function builtinOwningStarter(type: string): string | undefined {
  return BUILTINS.find(
    (b) => b.triggerType === type && !SHARED_STARTERS.includes(b.key),
  )?.name;
}

/** Whether a built-in that runs in code is on. An org not seeded with it
 *  yet keeps the behavior it had before the built-in existed. */
export async function builtinActive(
  ctx: StudioContext,
  organizationId: string,
  systemKey:
    | typeof PR_MERGED_SYSTEM_KEY
    | typeof CHAT_PR_SYSTEM_KEY
    | typeof MENTIONS_SYSTEM_KEY,
): Promise<boolean> {
  return (
    (await ctx.storage.automations.builtinActive(organizationId, systemKey)) ??
    true
  );
}

/** True for a built-in whose on/off is still the org's `reviewer_enabled`
 *  flag, not its own row: every reader of the review gate (auto-merge,
 *  conflicts, the admin flags) reads the flag. Its row stays active. */
function flagBacked(systemKey: string | null): boolean {
  return systemKey === REVIEWER_SYSTEM_KEY;
}

/** `automations` with a flag-backed built-in's `active` read from the flag. */
export async function withBuiltinActive<
  T extends { system_key: string | null; active: boolean },
>(ctx: StudioContext, organizationId: string, automations: T[]): Promise<T[]> {
  if (!automations.some((a) => flagBacked(a.system_key))) return automations;
  const settings = await ctx.storage.organizationSettings.get(organizationId);
  const on = reviewerEnabled(settings?.flags);
  return automations.map((a) =>
    flagBacked(a.system_key) ? { ...a, active: on } : a,
  );
}

/** Turn a flag-backed built-in on or off; false for any other automation. */
export async function setFlagBackedActive(
  ctx: StudioContext,
  automation: { system_key: string | null; organization_id: string },
  active: boolean,
): Promise<boolean> {
  if (!flagBacked(automation.system_key)) return false;
  await ctx.storage.organizationSettings.upsert(automation.organization_id, {
    flags: { reviewer_enabled: active },
  });
  return true;
}
