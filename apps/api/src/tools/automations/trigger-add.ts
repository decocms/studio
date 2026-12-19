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
 * - Jira transition triggers: fire when an issue of the org's Jira board
 *   settles in a status (`jira/trigger.ts`). A move answers one of them, so
 *   two on a status may not claim the same origin.
 * - GitHub pull request triggers: fire on a pull request event of one of the
 *   org's GitHub repositories, from the GitHub App webhook
 *   (`automations/github-pull-request.ts`). The repository must be among the
 *   org's `repositories`, linked through a GitHub account.
 * - Channel message triggers: run the automation on channel messages, one
 *   thread per segment of a conversation (`automations/channel-message.ts`).
 *   The config is validated and stored in `params`; the caller must read
 *   the channel connections it names, and a share key narrowed to some
 *   conversations must name them. `addressed: "any"` is refused until the
 *   dispatcher can tell the bot's own messages by author kind.
 * - Channel event triggers: run it on an event of one channel connection.
 *   `event_type` must be one its provider declares (CHANNELS_EVENT_LIST),
 *   and `params` must parse under that event's schema. A `message` trigger
 *   is a channel message trigger on that connection, checked the same way.
 */

import { CHANNEL_MESSAGE_EVENT } from "@decocms/shared/automations/channel-event";
import { ChannelMessageTriggerConfigSchema } from "@decocms/shared/automations/channel-message";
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
import { readScopeOf } from "../channels";
import { connectionEvents } from "../channels/provider";
import { configureTriggerOnMcp } from "./configure-trigger";
import { webhookPermissionResource, webhookUrl } from "./webhook-trigger";
import {
  BoardColumnKeySchema,
  BoardTransitionFromSchema,
} from "../../automations/board-column-transition";
import {
  JiraStatusNameSchema,
  normalizeFrom,
  RuleFromSchema,
  ruleConflict,
  ruleFromColumns,
} from "../../jira/rule-from";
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

/**
 * Refuse channels the caller doesn't read, as the channels read tools decide
 * it: their permission, the product flag, connections of this org, and,
 * under a share key, the conversations it reads.
 */
async function assertReadsChannels(
  ctx: StudioContext,
  organizationId: string,
  config: ChannelReach,
): Promise<void> {
  await readableConnections(ctx, organizationId, config.connection_ids ?? []);
  await assertKeyReads(ctx, organizationId, config);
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

const issuesOf = (error: z.ZodError) =>
  error.issues
    .map((i) => `${i.path.join(".") || "params"}: ${i.message}`)
    .join("; ");

/**
 * A channel_event trigger's params, checked: its connection is one of this
 * org's that the caller reads, its provider declares `event_type`, and
 * `params` parse under that event's schema. Returned as written, without
 * the defaults, as a channel_message config is stored.
 */
async function checkChannelEvent(
  ctx: StudioContext,
  organizationId: string,
  input: {
    connection_id?: string;
    event_type?: string;
    params?: Record<string, unknown>;
    channel_message?: unknown;
  },
): Promise<Record<string, unknown>> {
  if (!input.connection_id || !input.event_type) {
    throw new Error(
      "A channel_event trigger needs connection_id and event_type",
    );
  }
  if (input.channel_message) {
    throw new Error(
      "A channel_event trigger takes its event's params in `params`",
    );
  }
  const [connection] = await readableConnections(ctx, organizationId, [
    input.connection_id,
  ]);
  if (!connection) {
    throw new Error(`Channel connection ${input.connection_id} not found`);
  }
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
  const events = connectionEvents(connection);
  const event = events.find((e) => e.type === input.event_type);
  if (!event) {
    throw new Error(
      `Channel connection ${input.connection_id} has no event '${input.event_type}': it has ${
        events.map((e) => e.type).join(", ") || "none"
      } (CHANNELS_EVENT_LIST)`,
    );
  }
  if (event.emitted === false) {
    throw new Error(
      `Channel connection ${input.connection_id} doesn't emit '${input.event_type}' yet`,
    );
  }
  const written = input.params ?? {};
  const parsed = event.paramsSchema.safeParse(written);
  if (!parsed.success) {
    throw new Error(
      `Invalid params for ${input.event_type}: ${issuesOf(parsed.error)}`,
    );
  }
  if (
    input.event_type === CHANNEL_MESSAGE_EVENT &&
    parsed.data.addressed === "any"
  ) {
    throw new Error(
      "A message trigger can't take every message yet (addressed any): use addressed or mention_or_reply",
    );
  }
  return written;
}

export const AUTOMATION_TRIGGER_ADD = defineTool({
  name: "AUTOMATION_TRIGGER_ADD",
  description:
    "Add a cron, event, webhook, board column transition, Jira transition " +
    "or GitHub pull request trigger to an automation. For webhook triggers the response includes a " +
    "one-time URL + secret token. A board_column_transition trigger runs the " +
    "automation on each card that enters `column_key` (after it stays there " +
    "a few seconds), with the card as the run's task. A jira_transition " +
    "trigger runs it on each issue of the org's Jira board that enters " +
    "`jira_status`, with the issue in the run's message. A " +
    "github_pull_request trigger runs it on a pull request event " +
    "(`event_type`: github.pull_request.opened, .reopened, .synchronize, " +
    ".ready_for_review, .closed or .merged) of the repository in " +
    "`params.repo` (owner/name, one of the org's repositories), with the " +
    "event in the run's message; it needs no GitHub connection. An " +
    "alert_opened trigger runs it when one of the org's Monitor alerts " +
    "opens, with the alert (id, source, rule, subjectId, title, body, link, " +
    "createdAt) in the run's message; `params` optionally filters on those " +
    "fields, " +
    'e.g. {"rule":"cancel_spike"}. A channel_message trigger runs it on ' +
    "channel messages, one chat per segment of a conversation (a platform " +
    "thread, a reply chain, or messages less than `idle_gap_s` apart); a " +
    "burst becomes one turn, and turns of a segment queue on its chat, " +
    "never in parallel. Its `channel_message` config (all optional): " +
    "connection_ids, conversation_ids, label_value_ids, addressed " +
    '("addressed" default: a DM, mention or reply to the account; ' +
    '"mention_or_reply"; "any" is not accepted yet), author {ids}, text {contains}, ' +
    "message_kinds, max_age_s (300), segmentation {native_threads, " +
    "follow_replies, idle_gap_s (2700, null never splits), scope " +
    '("conversation"|"author")}, debounce {quiet_ms (2500), max_wait_ms ' +
    '(10000)}, delivery ("queue"|"live_or_queue"), ' +
    "per_conversation_per_minute (6). A channel_event trigger runs it on an " +
    "event of one channel connection (`connection_id`): `event_type` is one " +
    "of the events CHANNELS_EVENT_LIST shows for it, and `params` follow " +
    "that event's schema. A `message` event takes the channel_message " +
    "config above without connection_ids, and runs the same way.",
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
        "Text values, except on a channel_event trigger: its event's params.",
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
        "For channel_message: its config (see the description); omitted " +
          "uses every default.",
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

    // A channel_event trigger's params are its event's; a channel_message
    // trigger takes none (its config is `channel_message`); every other
    // trigger's are text.
    if (
      automation.tool_call &&
      input.type === "channel_event" &&
      input.event_type === CHANNEL_MESSAGE_EVENT
    ) {
      throw new Error(
        "A tool-call automation can't answer channel messages; they need an agent.",
      );
    }
    const channelEventParams =
      input.type === "channel_event"
        ? await checkChannelEvent(ctx, organization.id, input)
        : null;
    let params: Record<string, string> | undefined;
    if (
      input.params &&
      input.type !== "channel_event" &&
      input.type !== "channel_message"
    ) {
      const text = TextParamsSchema.safeParse(input.params);
      if (!text.success) {
        throw new Error(`${input.type} trigger params take text values`);
      }
      params = text.data;
    }

    if (input.type === "channel_message") {
      if (automation.tool_call) {
        throw new Error(
          "A tool-call automation can't answer channel messages; they need an agent.",
        );
      }
      const parsed = ChannelMessageTriggerConfigSchema.safeParse(
        input.channel_message ?? {},
      );
      if (!parsed.success) {
        throw new Error(
          `Invalid channel_message config: ${parsed.error.issues
            .map((i) => `${i.path.join(".") || "config"}: ${i.message}`)
            .join("; ")}`,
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
      await assertReadsChannels(ctx, organization.id, parsed.data);
    } else if (input.channel_message) {
      throw new Error("channel_message is for channel_message triggers");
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
    if (input.type === "jira_transition" && !input.jira_status) {
      throw new Error("jira_status is required for jira_transition triggers");
    }
    const from =
      input.type === "board_column_transition" ||
      input.type === "jira_transition"
        ? normalizeFrom(input.from ?? { kind: "any" })
        : null;
    if (input.type === "jira_transition" && input.jira_status && from) {
      const conflict = ruleConflict(
        input.jira_status,
        from,
        (
          await ctx.storage.automations.listJiraTransitionTriggers(
            organization.id,
            { jiraStatus: input.jira_status },
          )
        ).map(ruleFromColumns),
      );
      if (conflict) throw new Error(conflict);
    }

    const nextRunAt =
      input.type === "cron" && input.cron_expression
        ? computeNextRunAt(input.cron_expression, new Date())
        : null;

    const trigger = await ctx.storage.automations.addTrigger({
      automation_id: input.automation_id,
      type: input.type,
      cron_expression: input.type === "cron" ? input.cron_expression : null,
      connection_id:
        input.type === "event" || input.type === "channel_event"
          ? input.connection_id
          : null,
      event_type:
        input.type === "event" ||
        input.type === "github_pull_request" ||
        input.type === "channel_event"
          ? input.event_type
          : null,
      // What was written, not the defaults: a later default change reaches
      // the triggers that didn't set it.
      params:
        input.type === "channel_message"
          ? JSON.stringify(input.channel_message ?? {})
          : channelEventParams
            ? JSON.stringify(channelEventParams)
            : params
              ? JSON.stringify(params)
              : null,
      next_run_at: nextRunAt?.toISOString() ?? null,
      column_key:
        input.type === "board_column_transition"
          ? input.column_key
          : input.type === "jira_transition"
            ? input.jira_status
            : null,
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
