/**
 * AUTOMATION_TRIGGER_ADD Tool
 *
 * Adds a trigger (cron, event, webhook, or board column transition) to an
 * automation.
 * - Cron triggers: validated with croner, minimum interval enforced
 *   (`AUTOMATION_CRON_MIN_INTERVAL_MS`) to keep one tenant from flooding the
 *   DBOS scheduler and gate queues.
 * - Event triggers: fail-atomic — if TRIGGER_CONFIGURE call fails, trigger is not inserted
 * - Webhook triggers: mint a Better Auth API key scoped to the trigger and
 *   return the plaintext token + URL. Token is shown only here.
 * - Board column transition triggers: fire when a card settles in a column
 *   of this org's board (`automations/board-column-transition.ts`).
 * - `jira_transition` is taken as input, as the earlier type was written:
 *   it is stored as a `channel_trigger` on Jira's `issue_transitioned`, on
 *   the org's Jira channel connection (see below).
 * - GitHub pull request triggers: fire on a pull request event of one of the
 *   org's GitHub repositories, from the GitHub App webhook
 *   (`automations/github-pull-request.ts`). The repository must be among the
 *   org's `repositories`, linked through a GitHub account.
 * - Channel triggers: run it on an event of one channel connection.
 *   `event_type` must be one its provider declares (CHANNELS_EVENT_LIST),
 *   and `params` must parse under that event's schema; the caller must read
 *   the connection, and a share key narrowed to some conversations must name
 *   them. On a conversational event (a message, a Jira comment),
 *   `params.conversation` is stored on when left out: the automation runs
 *   one thread per segment of a conversation
 *   (`automations/channel-message.ts`). Off, where the event allows it,
 *   each event starts one plain run. `addressed: "any"` is refused until
 *   the dispatcher can tell the bot's own messages by author kind. Jira's
 *   `issue_transitioned` runs on the issue once it settles in a status
 *   (`jira/trigger.ts`); a move answers one trigger, so two on a status
 *   (or two on any status) may not claim the same origin.
 * - `channel_message` is taken as input, as the earlier type was written:
 *   its config, checked the same way, is stored as one `channel_trigger` on
 *   each named connection's conversational event, conversation on.
 */

import { ChannelMessageTriggerConfigSchema } from "@decocms/shared/automations/channel-message";
import { CHANNEL_TRIGGER } from "@decocms/shared/automations/channel-trigger";
import { orgFlagEnabled } from "@decocms/shared/organization/schema";
import { builtinOwningStarter } from "../../automations/builtin";
import { computeNextRunAt } from "../../automations/fire";
import { syncTriggerCreated } from "../../automations/dbos-sync";
import { Cron } from "croner";
import { z } from "zod";
import { defineTool } from "../../core/define-tool";
import {
  requireAuth,
  requireOrganization,
  type StudioContext,
} from "../../core/studio-context";
import type { AutomationTrigger } from "../../storage/types";
import { readScopeOf } from "../channels";
import { providerOf } from "../channels/provider";
import { conversationalEvent } from "../channels/trigger-events";
import { configureTriggerOnMcp } from "./configure-trigger";
import { webhookPermissionResource, webhookUrl } from "./webhook-trigger";
import {
  BoardColumnKeySchema,
  BoardTransitionFromSchema,
} from "../../automations/board-column-transition";
import {
  JiraStatusNameSchema,
  normalizeFrom,
  type RuleFrom,
  RuleFromSchema,
} from "../../jira/rule-from";
import {
  ISSUE_TRANSITIONED_EVENT,
  type IssueTransitionParams,
  IssueTransitionParamsSchema,
  transitionConflict,
  transitionParams,
  transitionRuleOf,
} from "../../jira/transition-trigger";
import { AutomationTriggerTypeSchema } from "./trigger-schema";
import { GithubPullRequestEventSchema } from "../../automations/github-pull-request";

// Cluster-wide floor on cron firing frequency. Tighter than the 60s floor
// the old NATS dispatcher allowed: each fire writes ~4 DBOS workflow rows
// plus org/automation gate slot acquisitions, so an every-minute trigger
// across N automations multiplies system-DB writes by 60·N per hour. 5 min
// keeps system-DB growth tractable across our 3–10 replica deploy and
// leaves headroom for legitimate every-5-min crons.
const AUTOMATION_CRON_MIN_INTERVAL_MS = 5 * 60 * 1000;

// Look at this many upcoming runs to find the smallest gap. A 2-run check
// misses irregular crons (e.g. "0,7,9 * * * *") where the tight pair isn't
// the first one.
const CRON_PROBE_RUNS = 10;

/** The channel connections a trigger names and what it narrows them to. */
interface ChannelReach {
  connection_ids?: string[];
  conversation_ids?: string[];
}

/**
 * The connections, refused unless the caller reads channels (their
 * permission, the product flag) and each is a connection of this org.
 */
async function readableConnections(
  ctx: StudioContext,
  organizationId: string,
  ids: readonly string[],
) {
  if (!(await ctx.access.can("CHANNELS_MESSAGE_LIST"))) {
    throw new Error("This caller can't read channel messages");
  }
  const settings = await ctx.storage.organizationSettings.get(organizationId);
  if (!orgFlagEnabled(settings?.flags, "channels_enabled")) {
    throw new Error("Channels are not enabled for this organization");
  }
  const connections = [];
  for (const id of ids) {
    const connection = await ctx.storage.channels.connectionById(id);
    if (!connection || connection.organizationId !== organizationId) {
      throw new Error(`Channel connection ${id} not found`);
    }
    connections.push(connection);
  }
  return connections;
}

/** Under a share key, refuse unless the trigger names conversations the key
 *  reads. */
async function assertKeyReads(
  ctx: StudioContext,
  organizationId: string,
  config: ChannelReach,
): Promise<void> {
  const scope = readScopeOf(ctx);
  if (!scope) return;
  if (!config.connection_ids || !config.conversation_ids) {
    throw new Error(
      "This key reads only some conversations: name them in connection_ids and conversation_ids",
    );
  }
  for (const conversationId of config.conversation_ids) {
    let reads = false;
    for (const connectionId of config.connection_ids) {
      if (
        await ctx.storage.channels.holdsConversation(
          organizationId,
          { connectionId, conversationId },
          scope,
        )
      ) {
        reads = true;
        break;
      }
    }
    if (!reads) {
      throw new Error(`Channel conversation ${conversationId} not found`);
    }
  }
}

const TextParamsSchema = z.record(z.string(), z.string());

const issuesOf = (error: z.ZodError, root = "params") =>
  error.issues
    .map((i) => `${i.path.join(".") || root}: ${i.message}`)
    .join("; ");

/** A `channel_trigger` row to add. */
interface ChannelTriggerRow {
  connection_id: string;
  event_type: string;
  /** As written, without the defaults (but `conversation`, stored on, which
   *  dispatch reads): a later default change reaches the triggers that
   *  didn't set it. */
  params: string;
}

interface ChannelTriggerInput {
  connection_id?: string;
  event_type?: string;
  params?: Record<string, unknown>;
  channel_message?: Record<string, unknown>;
}

const TOOL_CALL_REFUSAL =
  "A tool-call automation can't answer channel messages; they need an agent.";

/**
 * An `issue_transitioned` trigger's params, as stored: `from` normalized
 * (left out when any). Refused when another trigger on the connection
 * answers the same moves.
 */
async function transitionParamsChecked(
  ctx: StudioContext,
  organizationId: string,
  connectionId: string,
  params: IssueTransitionParams,
): Promise<string> {
  const rule = {
    toStatus: params.to_status ?? null,
    from: normalizeFrom(params.from ?? { kind: "any" }),
  };
  const others = (
    await ctx.storage.automations.listIssueTransitionTriggers(organizationId, {
      connectionId,
    })
  ).flatMap((t) => {
    const other = transitionRuleOf(t.params);
    return other ? [other] : [];
  });
  const conflict = transitionConflict(rule, others);
  if (conflict) throw new Error(conflict);
  return JSON.stringify(transitionParams(rule));
}

/**
 * A `jira_transition` input, the earlier type: the `issue_transitioned`
 * trigger it is stored as, on the org's Jira channel connection.
 */
async function jiraTransitionRow(
  ctx: StudioContext,
  organizationId: string,
  input: { jira_status?: string; from?: RuleFrom },
): Promise<ChannelTriggerRow> {
  if (!input.jira_status) {
    throw new Error("jira_status is required for jira_transition triggers");
  }
  const integration =
    await ctx.storage.jiraIntegrations.getByOrg(organizationId);
  if (!integration?.connectionId) {
    throw new Error(
      "This organization has no Jira channel connection: connect a Jira site first",
    );
  }
  return {
    connection_id: integration.connectionId,
    event_type: ISSUE_TRANSITIONED_EVENT,
    params: await transitionParamsChecked(
      ctx,
      organizationId,
      integration.connectionId,
      { to_status: input.jira_status, from: input.from },
    ),
  };
}

/**
 * A `channel_trigger`, checked: its connection is one of this org's that
 * the caller reads, its provider declares `event_type`, and `params` parse
 * under that event's schema. On a conversational event, the conversation is
 * on unless `params.conversation` turns it off, where the event allows it.
 * An event that is a message needs an agent to answer it.
 */
async function checkChannelTrigger(
  ctx: StudioContext,
  organizationId: string,
  input: ChannelTriggerInput,
  automation: { tool_call?: string | null },
): Promise<ChannelTriggerRow> {
  if (!input.connection_id || !input.event_type) {
    throw new Error("A channel_trigger needs connection_id and event_type");
  }
  const [connection] = await readableConnections(ctx, organizationId, [
    input.connection_id,
  ]);
  // Under a share key, its conversations first: a connection the key holds
  // none of reads as not found, as CHANNELS_EVENT_LIST answers.
  if (readScopeOf(ctx)) {
    const named = input.params?.conversation_ids;
    if (
      !Array.isArray(named) ||
      named.length === 0 ||
      named.length > 200 ||
      !named.every((c): c is string => typeof c === "string")
    ) {
      throw new Error(
        "This key reads only some conversations: name them in params.conversation_ids",
      );
    }
    await assertKeyReads(ctx, organizationId, {
      connection_ids: [input.connection_id],
      conversation_ids: named,
    });
  }
  const { events } = providerOf(connection!.source);
  const event = events.find((e) => e.type === input.event_type);
  if (!event) {
    throw new Error(
      `Channel connection ${input.connection_id} has no event '${input.event_type}': it has ${
        events.map((e) => e.type).join(", ") || "none"
      } (CHANNELS_EVENT_LIST)`,
    );
  }
  const written = input.params ?? {};
  if (event.messageKinds !== null && automation.tool_call) {
    throw new Error(TOOL_CALL_REFUSAL);
  }
  if (!event.conversational) {
    if ("conversation" in written) {
      throw new Error(
        `${input.event_type} carries no conversation: it takes no conversation param`,
      );
    }
    if (event.type === ISSUE_TRANSITIONED_EVENT) {
      // The transition path reads the integration's connection only.
      const integration =
        await ctx.storage.jiraIntegrations.getByOrg(organizationId);
      if (integration?.connectionId !== input.connection_id) {
        throw new Error(
          `Channel connection ${input.connection_id} is not this organization's Jira integration: its status changes start nothing`,
        );
      }
      const parsed = IssueTransitionParamsSchema.safeParse(written);
      if (!parsed.success) {
        throw new Error(
          `Invalid params for ${input.event_type}: ${issuesOf(parsed.error)}`,
        );
      }
      return {
        connection_id: input.connection_id,
        event_type: input.event_type,
        params: await transitionParamsChecked(
          ctx,
          organizationId,
          input.connection_id,
          parsed.data,
        ),
      };
    }
    const parsed = event.paramsSchema.safeParse(written);
    if (!parsed.success) {
      throw new Error(
        `Invalid params for ${input.event_type}: ${issuesOf(parsed.error)}`,
      );
    }
    return {
      connection_id: input.connection_id,
      event_type: input.event_type,
      params: JSON.stringify(written),
    };
  }
  const parsed = event.paramsSchema.safeParse(written);
  if (!parsed.success) {
    throw new Error(
      `Invalid params for ${input.event_type}: ${issuesOf(parsed.error)}`,
    );
  }
  if (parsed.data.conversation === false && !event.conversationOptional) {
    throw new Error(
      `${input.event_type} always runs as a conversation: leave conversation on`,
    );
  }
  assertAddressed(parsed.data.addressed);
  return {
    connection_id: input.connection_id,
    event_type: input.event_type,
    params: JSON.stringify({
      ...written,
      conversation: parsed.data.conversation ?? true,
    }),
  };
}

/** Refused until the dispatcher can tell the bot's own messages apart. */
function assertAddressed(addressed: string): void {
  if (addressed === "any") {
    throw new Error(
      "A channel trigger can't take every message yet (addressed any): use addressed or mention_or_reply",
    );
  }
}

/**
 * A `channel_message` input, the earlier trigger type, checked as before:
 * the `channel_trigger` rows it is stored as, one per connection its
 * `connection_ids` names, on that connection's conversational event, each
 * with the rest of its config and the conversation on.
 */
async function channelMessageRows(
  ctx: StudioContext,
  organizationId: string,
  input: ChannelTriggerInput,
): Promise<ChannelTriggerRow[]> {
  const written = input.channel_message ?? {};
  const parsed = ChannelMessageTriggerConfigSchema.safeParse(written);
  if (!parsed.success) {
    throw new Error(
      `Invalid channel_message config: ${issuesOf(parsed.error, "config")}`,
    );
  }
  if (input.params || input.event_type || input.connection_id) {
    throw new Error(
      "A channel_message trigger takes its config in `channel_message`",
    );
  }
  if (parsed.data.addressed === "any") {
    throw new Error(
      "A channel_message trigger can't take every message yet (addressed any): use addressed or mention_or_reply",
    );
  }
  const connectionIds = parsed.data.connection_ids;
  if (!connectionIds) {
    throw new Error(
      "A channel_message trigger names its connections in connection_ids: a message trigger is on one connection (channel_trigger)",
    );
  }
  const connections = await readableConnections(ctx, organizationId, [
    ...new Set(connectionIds),
  ]);
  await assertKeyReads(ctx, organizationId, parsed.data);
  const rest = { ...written };
  delete rest.connection_ids;
  const params = JSON.stringify({ ...rest, conversation: true });
  return connections.map((connection) => {
    const event = conversationalEvent(providerOf(connection.source).events);
    if (!event) {
      throw new Error(
        `Channel connection ${connection.id} has no conversational event: add a channel_trigger (CHANNELS_EVENT_LIST)`,
      );
    }
    return { connection_id: connection.id, event_type: event.type, params };
  });
}

export const AUTOMATION_TRIGGER_ADD = defineTool({
  name: "AUTOMATION_TRIGGER_ADD",
  description:
    "Add a cron, event, webhook, board column transition, channel event " +
    "or GitHub pull request trigger to an automation. For webhook triggers the response includes a " +
    "one-time URL + secret token. A board_column_transition trigger runs the " +
    "automation on each card that enters `column_key` (after it stays there " +
    "a few seconds), with the card as the run's task. A jira_transition " +
    "(`jira_status`, `from`) is added as a channel_trigger on the org's Jira " +
    "connection's issue_transitioned event with params {to_status, from}. A " +
    "github_pull_request trigger runs it on a pull request event " +
    "(`event_type`: github.pull_request.opened, .reopened, .synchronize, " +
    ".ready_for_review, .closed or .merged) of the repository in " +
    "`params.repo` (owner/name, one of the org's repositories), with the " +
    "event in the run's message; it needs no GitHub connection. An " +
    "alert_opened trigger runs it when one of the org's Monitor alerts " +
    "opens, with the alert (id, source, rule, subjectId, title, body, link, " +
    "createdAt) in the run's message; `params` optionally filters on those " +
    "fields, " +
    'e.g. {"rule":"cancel_spike"}. A channel_trigger runs it on an event ' +
    "of one channel connection (`connection_id`): `event_type` is one of " +
    "the events CHANNELS_EVENT_LIST shows for it, and `params` follow that " +
    "event's schema. An event CHANNELS_EVENT_LIST marks conversational " +
    "(a message, a Jira comment) takes `conversation` (default true): on, " +
    "it runs one chat per segment of a conversation " +
    "(a platform thread, a reply chain, or messages less than `idle_gap_s` " +
    "apart); a burst becomes one turn, and turns of a segment queue on its " +
    "chat, never in parallel. Off (where `conversation_optional`), each " +
    "event starts one run of its own, as an event that isn't " +
    "conversational does. Jira's issue_transitioned runs on the issue once " +
    "it settles in `to_status` (any when left out), counted by `from` " +
    "(where it came from); a move answers one trigger. A conversational " +
    "event's other " +
    "params (all optional): conversation_ids, label_value_ids, addressed " +
    '("addressed" default: a DM, mention or reply to the account; ' +
    '"mention_or_reply"; "any" is not accepted yet), author {ids}, text {contains}, ' +
    "message_kinds, max_age_s (300), segmentation {native_threads, " +
    "follow_replies, idle_gap_s (2700, null never splits), scope " +
    '("conversation"|"author")}, debounce {quiet_ms (2500), max_wait_ms ' +
    '(10000)}, delivery ("queue"|"live_or_queue"), ' +
    "per_conversation_per_minute (6). A channel_message trigger takes the " +
    "same config in `channel_message`, with connection_ids, and is added " +
    "as one channel_trigger per connection, on its conversational event " +
    "with conversation on.",
  annotations: {
    title: "Add Trigger",
    readOnlyHint: false,
    destructiveHint: false,
    idempotentHint: false,
    openWorldHint: false,
  },
  inputSchema: z.object({
    automation_id: z.string(),
    type: AutomationTriggerTypeSchema,
    cron_expression: z.string().optional(),
    connection_id: z.string().optional(),
    event_type: z.string().optional(),
    params: z
      .record(z.string(), z.unknown())
      .optional()
      .describe(
        "Text values, except on a channel_trigger: its event's params.",
      ),
    column_key: BoardColumnKeySchema.optional().describe(
      "For board_column_transition: the board column a card enters.",
    ),
    jira_status: JiraStatusNameSchema.optional().describe(
      "For jira_transition: the Jira status an issue enters — a status " +
        "name from JIRA_BOARD_COLUMNS_LIST, not a column name.",
    ),
    from: RuleFromSchema.optional().describe(
      "For board_column_transition and jira_transition: which moves count, " +
        "by where the card came from (board column keys, or Jira status " +
        "names). Defaults to any.",
    ),
    channel_message: z
      .record(z.string(), z.unknown())
      .optional()
      .describe(
        "For channel_message: its config (see the description), with " +
          "connection_ids.",
      ),
  }),
  outputSchema: z.object({
    id: z.string(),
    automation_id: z.string(),
    type: AutomationTriggerTypeSchema,
    created_at: z.string(),
    // Only set for `type: "webhook"`. The token is plaintext and is
    // shown only here — rotate via AUTOMATION_TRIGGER_ROTATE_TOKEN.
    webhook: z
      .object({
        url: z.string(),
        token: z.string(),
      })
      .nullable()
      .optional(),
    // A channel_message naming several connections adds one trigger each:
    // all of them, `id` the first.
    trigger_ids: z.array(z.string()).optional(),
  }),
  handler: async (input, ctx) => {
    requireAuth(ctx);
    const organization = requireOrganization(ctx);
    await ctx.access.check();

    // Validate automation exists and belongs to org
    const automation = await ctx.storage.automations.findById(
      input.automation_id,
      organization.id,
    );
    if (!automation) {
      throw new Error("Automation not found");
    }
    if (automation.system_key) {
      throw new Error("A built-in automation's starters can't be changed.");
    }

    const owner = builtinOwningStarter(input.type);
    if (owner) {
      throw new Error(`This starter belongs to the built-in ${owner} for now.`);
    }

    // A channel trigger's params are its event's (a channel_message input
    // has its config in `channel_message`), and it is stored as
    // `channel_trigger` rows; every other trigger's params are text.
    if (automation.tool_call && input.type === "channel_message") {
      throw new Error(TOOL_CALL_REFUSAL);
    }
    if (input.channel_message && input.type !== "channel_message") {
      throw new Error("channel_message is for channel_message triggers");
    }
    if (
      input.type === "channel_message" ||
      input.type === "jira_transition" ||
      input.type === CHANNEL_TRIGGER
    ) {
      const rows =
        input.type === "channel_message"
          ? await channelMessageRows(ctx, organization.id, input)
          : input.type === "jira_transition"
            ? [await jiraTransitionRow(ctx, organization.id, input)]
            : [
                await checkChannelTrigger(
                  ctx,
                  organization.id,
                  input,
                  automation,
                ),
              ];
      const added: AutomationTrigger[] = [];
      try {
        for (const row of rows) {
          added.push(
            await ctx.storage.automations.addTrigger({
              automation_id: input.automation_id,
              type: CHANNEL_TRIGGER,
              ...row,
            }),
          );
        }
      } catch (err) {
        // Best effort: the insert's error is the one reported.
        for (const trigger of added) {
          await ctx.storage.automations
            .removeTrigger(trigger.id, trigger.automation_id)
            .catch(() => {});
        }
        throw err;
      }
      const [first] = added;
      if (!first) throw new Error("No channel trigger added");
      return {
        id: first.id,
        automation_id: first.automation_id,
        type: first.type,
        created_at: first.created_at,
        webhook: null,
        ...(added.length > 1 ? { trigger_ids: added.map((t) => t.id) } : {}),
      };
    }
    let params: Record<string, string> | undefined;
    if (input.params) {
      const text = TextParamsSchema.safeParse(input.params);
      if (!text.success) {
        throw new Error(`${input.type} trigger params take text values`);
      }
      params = text.data;
    }

    if (input.type === "cron") {
      if (!input.cron_expression) {
        throw new Error("cron_expression is required for cron triggers");
      }

      // Validate cron expression
      const cron = new Cron(input.cron_expression, { timezone: "UTC" });
      const runs = cron.nextRuns(CRON_PROBE_RUNS);

      // Validate the expression has future runs
      if (runs.length === 0) {
        throw new Error("Cron expression has no future runs");
      }

      // Take the smallest gap across the probe window — `0,7,9 * * * *`
      // looks fine at runs[0..1] but has a 2-min gap at runs[1..2].
      let minGapMs = Infinity;
      for (let i = 1; i < runs.length; i++) {
        const gap = runs[i]!.getTime() - runs[i - 1]!.getTime();
        if (gap < minGapMs) minGapMs = gap;
      }
      if (
        runs.length >= 2 &&
        Number.isFinite(minGapMs) &&
        minGapMs < AUTOMATION_CRON_MIN_INTERVAL_MS
      ) {
        const minSeconds = AUTOMATION_CRON_MIN_INTERVAL_MS / 1000;
        throw new Error(
          `Cron fires too frequently — minimum interval is ${minSeconds}s between runs (observed ${minGapMs / 1000}s)`,
        );
      }
    }

    if (input.type === "event") {
      if (!input.connection_id) {
        throw new Error("connection_id is required for event triggers");
      }
      if (!input.event_type) {
        throw new Error("event_type is required for event triggers");
      }

      // Validate connection belongs to this organization
      const connection = await ctx.storage.connections.findById(
        input.connection_id,
        organization.id,
      );
      if (!connection) {
        throw new Error("Connection not found");
      }

      // Build a temporary trigger object for configureTriggerOnMcp
      const tempTrigger = {
        id: "",
        automation_id: input.automation_id,
        type: "event" as const,
        cron_expression: null,
        connection_id: input.connection_id,
        event_type: input.event_type,
        params: params ? JSON.stringify(params) : null,
        last_run_at: null,
        next_run_at: null,
        api_key_id: null,
        column_key: null,
        from_kind: null,
        from_statuses: [],
        created_at: "",
      };

      // Fail-atomic: if TRIGGER_CONFIGURE fails, do NOT insert trigger
      const result = await configureTriggerOnMcp(
        ctx,
        tempTrigger,
        true,
        ctx.storage.triggerCallbackTokens,
      );
      if (!result.success) {
        throw new Error(
          `Failed to configure trigger on connection: ${result.error}`,
        );
      }
    }

    if (input.type === "github_pull_request") {
      const parsed = GithubPullRequestEventSchema.safeParse(input.event_type);
      if (!parsed.success) {
        throw new Error(
          `event_type must be one of ${GithubPullRequestEventSchema.options.join(", ")} for github_pull_request triggers`,
        );
      }
      const repo = params?.repo?.trim();
      if (!repo) {
        throw new Error(
          "params.repo (owner/name) is required for github_pull_request triggers",
        );
      }
      const repository = await ctx.storage.repositories.findByRef(
        organization.id,
        { host: "github.com", path: repo },
      );
      if (!repository || repository.provider !== "github") {
        throw new Error(
          `${repo} is not one of this organization's GitHub repositories`,
        );
      }
      // The webhook only reaches repositories linked through a GitHub
      // account (see automations/github-pull-request.ts).
      if (!repository.externalId) {
        throw new Error(
          `${repo} was linked by URL only; link it through a GitHub account to receive its pull request events`,
        );
      }
      // The repository's own spelling; the other params mean nothing here.
      params = { repo: repository.path };
    }

    if (input.type === "board_column_transition" && !input.column_key) {
      throw new Error(
        "column_key is required for board_column_transition triggers",
      );
    }
    if (input.type === "board_column_transition" && input.from) {
      BoardTransitionFromSchema.parse(input.from);
    }
    const from =
      input.type === "board_column_transition"
        ? normalizeFrom(input.from ?? { kind: "any" })
        : null;

    const nextRunAt =
      input.type === "cron" && input.cron_expression
        ? computeNextRunAt(input.cron_expression, new Date())
        : null;

    const trigger = await ctx.storage.automations.addTrigger({
      automation_id: input.automation_id,
      type: input.type,
      cron_expression: input.type === "cron" ? input.cron_expression : null,
      connection_id: input.type === "event" ? input.connection_id : null,
      event_type:
        input.type === "event" || input.type === "github_pull_request"
          ? input.event_type
          : null,
      params: params ? JSON.stringify(params) : null,
      next_run_at: nextRunAt?.toISOString() ?? null,
      column_key:
        input.type === "board_column_transition" ? input.column_key : null,
      from_kind: from?.kind ?? null,
      from_statuses: from?.kind === "statuses" ? from.statuses : [],
    });

    // For webhook triggers, mint a Better Auth API key now that we know
    // the trigger id (so the permission can be scoped to it). If the key
    // creation fails, roll the trigger insert back so the user doesn't
    // end up with an unfireable webhook trigger.
    let webhook: { url: string; token: string } | null = null;
    if (input.type === "webhook") {
      try {
        const created = await ctx.boundAuth.apiKey.create({
          name: `webhook:${automation.name}:${trigger.id.slice(0, 8)}`,
          permissions: { [webhookPermissionResource(trigger.id)]: ["FIRE"] },
          metadata: {
            kind: "webhook_trigger",
            automation_id: automation.id,
            trigger_id: trigger.id,
          },
        });
        await ctx.storage.automations.setTriggerApiKeyId(
          trigger.id,
          created.id,
        );
        webhook = {
          url: webhookUrl(ctx.baseUrl, organization.slug, trigger.id),
          token: created.key,
        };
      } catch (err) {
        await ctx.storage.automations.removeTrigger(
          trigger.id,
          trigger.automation_id,
        );
        const msg = err instanceof Error ? err.message : String(err);
        throw new Error(`Failed to mint webhook token: ${msg}`);
      }
    }

    // Register the DBOS schedule for cron triggers so it fires without
    // waiting for the boot-time reconciler. Event triggers don't have
    // schedules (they fire on AutomationEventDispatcher.dispatchForEvents).
    // Webhook triggers also have no schedule — they fire on HTTP POST.
    try {
      await syncTriggerCreated(trigger, automation);
    } catch (err) {
      // Roll back: don't leave a scheduleless cron trigger behind a thrown error.
      await ctx.storage.automations.removeTrigger(
        trigger.id,
        trigger.automation_id,
      );
      const msg = err instanceof Error ? err.message : String(err);
      throw new Error(`Failed to schedule trigger: ${msg}`);
    }

    return {
      id: trigger.id,
      automation_id: trigger.automation_id,
      type: trigger.type,
      created_at: trigger.created_at,
      webhook,
    };
  },
});
