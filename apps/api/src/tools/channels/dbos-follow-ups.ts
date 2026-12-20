/**
 * DBOS scheduled workflow that runs the follow-ups agents scheduled with
 * `CHANNELS_FOLLOW_UP_SCHEDULE`. Each minute, one pod reads those due (in a
 * step, so a replay iterates the recorded list) and fires each one's
 * automation: a new thread whose first turn holds the conversation's latest
 * messages, read as whoever scheduled it. A one-off one fires once; a
 * recurring one moves to its next run, and skips this one when nobody but
 * the agent wrote in the conversation for INACTIVE_DAYS (it comes back once
 * they write). Its automation paused (`active` false) skips it too.
 *
 * A row, not a workflow sleeping until the time: a follow-up can be weeks
 * away, and a `DBOS_WORKFLOW_VERSION` bump strands a sleeping workflow.
 *
 * Runtime deps come from `setChannelFollowUpsRuntime`, wired by app boot
 * BEFORE `DBOS.launch()`.
 */

import { DBOS, SchedulerMode } from "@dbos-inc/dbos-sdk";
import { Cron } from "croner";
import type { Kysely } from "kysely";
import { triggerEventContext } from "@/automations/automation-event-dispatcher";
import type { ContextMessage } from "@/automations/dbos-workflow";
import { enqueueAutomationFire } from "@/automations/dbos-sync";
import type { StudioContextFactory } from "@/automations/fire";
import { ChannelsStorage, type DueFollowUp } from "@/storage/channels";
import type { Database } from "@/storage/types";
import { CHANNELS_MESSAGE_LIST } from "./index";

const FOLLOW_UPS_CRONTAB = "* * * * *";
const MAX_PER_TICK = 50;
/** How long a fired follow-up's automation is kept. */
const FIRED_KEPT_MS = 24 * 60 * 60 * 1000;
/** The conversation's latest messages the turn starts with. */
const RECENT_MESSAGES = 20;
/** A recurring follow-up waits while the person has been silent this long. */
const INACTIVE_DAYS = 7;

export interface ChannelFollowUpsRuntime {
  db: Kysely<Database>;
  contextFactory: StudioContextFactory;
}

let runtime: ChannelFollowUpsRuntime | null = null;

export function setChannelFollowUpsRuntime(rt: ChannelFollowUpsRuntime): void {
  runtime = rt;
}

function requireRuntime(): ChannelFollowUpsRuntime {
  if (!runtime) {
    throw new Error(
      "[channel-follow-ups] runtime not initialized — setChannelFollowUpsRuntime() must run before the workflow fires",
    );
  }
  return runtime;
}

interface RecentMessage {
  id: string;
  ts: string;
  author: string | null;
  text: string | null;
}

/** The turn's event: the conversation, where a reply goes, and its latest
 *  messages, oldest first. */
export function followUpContext(
  followUp: Pick<DueFollowUp, "connectionId" | "conversationId">,
  messages: RecentMessage[],
): ContextMessage[] {
  const last = messages.at(-1);
  return triggerEventContext({
    source: "channels",
    type: "channel.follow_up",
    data: {
      connection_id: followUp.connectionId,
      conversation_id: followUp.conversationId,
      reply: last
        ? {
            connection_id: followUp.connectionId,
            conversation_id: followUp.conversationId,
            message_id: last.id,
          }
        : null,
      messages,
    },
  });
}

/** The latest messages, and when a person (not the agent: a message with an
 *  author) last wrote among them. */
async function recentMessages(
  followUp: DueFollowUp,
): Promise<{ messages: RecentMessage[]; lastFromPerson: number | null }> {
  const ctx = await requireRuntime().contextFactory(
    followUp.organizationId,
    followUp.createdBy,
  );
  // Gone from the org: the fire skips it too (`creator_invalid`).
  if (!ctx) return { messages: [], lastFromPerson: null };
  const { messages } = await CHANNELS_MESSAGE_LIST.execute(
    {
      connection_id: followUp.connectionId,
      conversation_id: followUp.conversationId,
      limit: RECENT_MESSAGES,
    },
    ctx,
  );
  const fromPerson = messages
    .filter((m) => m.author_id)
    .map((m) => Date.parse(m.ts));
  return {
    messages: messages.reverse().map((m) => ({
      id: m.id,
      ts: m.ts,
      author: m.author_name ?? m.author_id,
      text: m.text ?? m.derived_text,
    })),
    lastFromPerson: fromPerson.length ? Math.max(...fromPerson) : null,
  };
}

/**
 * What a due follow-up does now: whether its run starts (a recurring one
 * waits while nobody but the agent wrote for INACTIVE_DAYS; unread, it
 * isn't known silent), keyed so a repeated tick starts it once, and when it
 * runs next (null: fired for good).
 */
export function planFire(
  followUp: Pick<DueFollowUp, "id" | "fireAt" | "cron">,
  lastFromPerson: number | null | undefined,
  now: Date,
): { fire: boolean; key: string; next: Date | null } {
  if (!followUp.cron) return { fire: true, key: followUp.id, next: null };
  const silent =
    lastFromPerson !== undefined &&
    (lastFromPerson === null ||
      now.getTime() - lastFromPerson > INACTIVE_DAYS * 86_400_000);
  return {
    fire: !silent,
    key: `${followUp.id}:${followUp.fireAt}`,
    next: new Cron(followUp.cron, { timezone: "UTC" }).nextRun(now),
  };
}

/**
 * What a tick fires of those due: every one-off one, and one recurring one.
 * The recurring ones share an hour (every morning at 9:00), and past about
 * ten sandboxes working at once theirs lose the network mid-run, so the run
 * ends with nothing sent. The rest stay due for the next ticks; the minute
 * picks which, so one that keeps failing doesn't hold the others back.
 * ponytail: N mornings take N minutes; fire more per tick once the sandbox
 * provider takes more at a time.
 */
export function pace<T extends Pick<DueFollowUp, "cron">>(
  due: T[],
  tick: Date,
): T[] {
  const recurring = due.filter((f) => f.cron);
  const turn = Math.floor(tick.getTime() / 60_000) % (recurring.length || 1);
  return [...due.filter((f) => !f.cron), ...recurring.slice(turn, turn + 1)];
}

/** Fires one follow-up; never throws, so one can't hold the others back. */
async function fireOne(followUp: DueFollowUp): Promise<string | null> {
  try {
    const read = await recentMessages(followUp).catch((err) => {
      // Still due: the run can read the conversation itself.
      console.warn(
        `[channel-follow-ups] ${followUp.id}: messages unread: ${err instanceof Error ? err.message : String(err)}`,
      );
      return null;
    });
    const { fire, key, next } = planFire(
      followUp,
      read?.lastFromPerson,
      new Date(),
    );
    if (fire) {
      // A tick that dies before moving it on enqueues the same run again,
      // which DBOS keeps once.
      await enqueueAutomationFire(
        {
          automationId: followUp.automationId,
          organizationId: followUp.organizationId,
          triggerId: null,
          contextMessages: followUpContext(followUp, read?.messages ?? []),
        },
        { idempotencyKey: key },
      );
    }
    const storage = new ChannelsStorage(requireRuntime().db);
    if (next) {
      await storage.rescheduleFollowUp(
        followUp.id,
        new Date(followUp.fireAt),
        next,
      );
    } else {
      await storage.markFollowUpFired(followUp.id);
    }
    return null;
  } catch (err) {
    return err instanceof Error ? err.message : String(err);
  }
}

async function followUpsWorkflowFn(
  scheduledTime: Date,
  _currentTime: Date,
): Promise<void> {
  const due = await DBOS.runStep(
    async () =>
      pace(
        await new ChannelsStorage(requireRuntime().db).dueFollowUps(
          scheduledTime,
          MAX_PER_TICK,
        ),
        scheduledTime,
      ),
    { name: "loadDueFollowUps" },
  );
  for (const followUp of due) {
    const error = await DBOS.runStep(() => fireOne(followUp), {
      name: `fireFollowUp:${followUp.id}`,
    });
    if (error) {
      console.warn(`[channel-follow-ups] ${followUp.id} failed: ${error}`);
    }
  }
  // A day after: a run queued behind a busy org still finds its automation.
  await DBOS.runStep(
    () =>
      new ChannelsStorage(requireRuntime().db).dropFiredFollowUps(
        new Date(scheduledTime.getTime() - FIRED_KEPT_MS),
        MAX_PER_TICK,
      ),
    { name: "dropFiredFollowUps" },
  );
}

let registeredWorkflow: typeof followUpsWorkflowFn | null = null;

/**
 * Must run before DBOS.launch(). Guarded so HMR repeats don't re-register.
 *
 * ⚠️ Durable DBOS workflow. Changing its STEP SEQUENCE (add/remove/reorder a
 * step, or change a step's recorded I/O) requires bumping
 * DBOS_WORKFLOW_VERSION — see apps/api/src/dbos/workflow-version.ts.
 */
export function registerChannelFollowUpsWorkflow(): void {
  if (registeredWorkflow) return;
  registeredWorkflow = DBOS.registerWorkflow(followUpsWorkflowFn, {
    name: "channelFollowUpsWorkflow",
  });
  DBOS.registerScheduled(registeredWorkflow, {
    name: "channelFollowUpsWorkflow",
    crontab: FOLLOW_UPS_CRONTAB,
    mode: SchedulerMode.ExactlyOncePerIntervalWhenActive,
  });
}
