/**
 * The Jira channel's durable half: one workflow per webhook delivery, which
 * re-reads the issue it names and ingests it (`channel-ingest.ts`).
 *
 * Keyed by the delivery (`jira-channel:<integrationId>:<delivery>`), so a
 * redelivery joins the run already going. Runs on a queue partitioned by
 * issue with one run at a time, so two deliveries for one issue never write
 * an older read over a newer one. A 429 or 5xx from Jira is retried after a
 * durable sleep of what its `Retry-After` asked for.
 */

import { DBOS } from "@dbos-inc/dbos-sdk";
import { deferDispatch } from "@/automations/channel-message";
import { dispatchStoredMessages } from "@/automations/channel-ingest-workflow";
import { orgFlagEnabled } from "@decocms/shared/organization/schema";
import type { Kysely } from "kysely";
import { CredentialVault } from "@/encryption/credential-vault";
import { ChannelsStorage } from "@/storage/channels";
import { JiraIntegrationStorage } from "@/storage/jira-integrations";
import { OrganizationSettingsStorage } from "@/storage/organization-settings";
import type { Database } from "@/storage/types";
import { syncNativeAvatars } from "@/tools/channels/hub-avatars";
import { channelOrgFs } from "@/tools/channels/channel-org-fs";
import { MEDIA_ACTOR, MEDIA_VOLUME } from "@/tools/channels/hub-media";
import {
  deleteJiraIssue,
  deleteJiraMessage,
  ingestJiraIssue,
  type JiraChannelDeps,
  type JiraChannelTarget,
} from "./channel-ingest";
import { copyJiraMedia, type JiraMediaDeps } from "./channel-media";
import { attachmentMessageId, commentMessageId } from "./channel-mapper";
import { JiraClient, jiraRetryDelayMs, normalizeSiteUrl } from "./client";

export const JIRA_CHANNEL_QUEUE = "jira-channel";

const MAX_ATTEMPTS = 5;
const MIN_RETRY_MS = 5_000;
const MAX_RETRY_MS = 15 * 60 * 1000;

/** What a webhook delivery asks the channel to do. */
export type JiraChannelEvent =
  | { kind: "issue"; issueId: string }
  | { kind: "issue_deleted"; issueId: string }
  | { kind: "message_deleted"; messageId: string; issueId: string | null };

const numericId = (value: unknown): string | null => {
  const id = typeof value === "number" ? String(value) : value;
  return typeof id === "string" && /^\d+$/.test(id) ? id : null;
};

/**
 * The channel's reading of a webhook payload; null for an event it doesn't
 * handle. Only ids are taken from it: the content is read from Jira.
 */
export function parseChannelWebhook(payload: unknown): JiraChannelEvent | null {
  if (!payload || typeof payload !== "object") return null;
  const body = payload as {
    webhookEvent?: unknown;
    issue?: { id?: unknown };
    comment?: { id?: unknown };
    attachment?: { id?: unknown; issueId?: unknown };
  };
  const issueId = numericId(body.issue?.id);
  switch (body.webhookEvent) {
    case "jira:issue_created":
    case "jira:issue_updated":
    case "comment_created":
    case "comment_updated":
      return issueId ? { kind: "issue", issueId } : null;
    case "attachment_created": {
      // Not every attachment payload names its issue; the `issue_updated`
      // Jira sends for the same upload does.
      const id = issueId ?? numericId(body.attachment?.issueId);
      return id ? { kind: "issue", issueId: id } : null;
    }
    case "jira:issue_deleted":
      return issueId ? { kind: "issue_deleted", issueId } : null;
    case "comment_deleted": {
      const id = numericId(body.comment?.id);
      return id
        ? { kind: "message_deleted", messageId: commentMessageId(id), issueId }
        : null;
    }
    case "attachment_deleted": {
      const id = numericId(body.attachment?.id);
      return id
        ? {
            kind: "message_deleted",
            messageId: attachmentMessageId(id),
            issueId: issueId ?? numericId(body.attachment?.issueId),
          }
        : null;
    }
    default:
      return null;
  }
}

export interface JiraChannelRuntime {
  db: Kysely<Database>;
  encryptionKey: string;
}

let runtime: JiraChannelRuntime | null = null;

export function setJiraChannelRuntime(rt: JiraChannelRuntime): void {
  runtime = rt;
}

export function requireJiraChannelRuntime(): JiraChannelRuntime {
  if (!runtime) {
    throw new Error(
      "[jira-channel] runtime not initialized — setJiraChannelRuntime() must run before the workflow fires",
    );
  }
  return runtime;
}

/** A step's recorded outcome: ids and counts only, never content. */
export type JiraChannelOutcome =
  | { status: "done"; on: number; removed: number; errors: string[] }
  | { status: "skipped"; reason: string }
  | { status: "retry"; delayMs: number; error: string }
  | { status: "error"; error: string };

/** What the channel's jobs run with: the connection, its reads and writes. */
export interface JiraChannelJob {
  target: JiraChannelTarget;
  channels: ChannelsStorage;
  client: JiraClient;
  deps: JiraChannelDeps;
}

/**
 * The integration's channel job, or why there is none: an org without
 * `channels_enabled` ingests nothing, the same gate as the hub forwarder's.
 * `media: false` leaves files `pending` (a test without object storage).
 */
export async function jiraChannelJob(
  rt: JiraChannelRuntime,
  integrationId: string,
  opts: { avatars?: boolean; media?: boolean } = {},
): Promise<JiraChannelJob | { skipped: string }> {
  const integration = await new JiraIntegrationStorage(
    rt.db,
    new CredentialVault(rt.encryptionKey),
  ).getById(integrationId);
  if (!integration?.connectionId) return { skipped: "no channel connection" };
  const settings = await new OrganizationSettingsStorage(rt.db).get(
    integration.organizationId,
  );
  if (!orgFlagEnabled(settings?.flags, "channels_enabled")) {
    return { skipped: "channels not enabled" };
  }
  const target = {
    organizationId: integration.organizationId,
    connectionId: integration.connectionId,
    siteUrl: normalizeSiteUrl(integration.siteUrl),
  };
  const connection = { id: integration.connectionId, source: "jira" };
  const channels = new ChannelsStorage(rt.db);
  const client = new JiraClient(
    integration.siteUrl,
    integration.email,
    integration.apiToken,
  );
  const fs =
    opts.media === false ? null : channelOrgFs(rt.db, target.organizationId);
  const media: JiraMediaDeps | null = fs && {
    channels,
    client,
    write: async (path, bytes, contentType) => {
      // Counted against the org's `home` quota, like any file there.
      await fs.write(MEDIA_VOLUME, path, bytes, {
        actor: MEDIA_ACTOR,
        contentType,
      });
    },
  };
  return {
    target,
    channels,
    client,
    deps: {
      channels,
      db: rt.db,
      orgFs: fs,
      client,
      afterPeople: opts.avatars
        ? () => syncNativeAvatars(rt.db, target.organizationId, connection)
        : undefined,
      copyMedia: media
        ? async (conversationId, ids) => {
            await copyJiraMedia(media, target, conversationId, ids);
          }
        : undefined,
    },
  };
}

/**
 * One delivery, folded to an outcome — the step body must never throw.
 */
export async function runJiraChannelEvent(
  rt: JiraChannelRuntime,
  integrationId: string,
  event: JiraChannelEvent,
  opts: { avatars?: boolean; media?: boolean } = {},
): Promise<JiraChannelOutcome> {
  try {
    const job = await jiraChannelJob(rt, integrationId, opts);
    if ("skipped" in job) return { status: "skipped", reason: job.skipped };
    const { deps, target } = job;
    if (event.kind === "issue") {
      const result = await ingestJiraIssue(deps, target, event.issueId);
      return {
        status: "done",
        on: result.on.length,
        removed: result.removed.length,
        errors: result.errors,
      };
    }
    const removed =
      event.kind === "issue_deleted"
        ? await deleteJiraIssue(deps, target, event.issueId)
        : await deleteJiraMessage(deps, target, event.messageId);
    return { status: "done", on: 0, removed: removed.length, errors: [] };
  } catch (err) {
    const error = err instanceof Error ? err.message : String(err);
    const delayMs = jiraRetryDelayMs(err);
    return delayMs === null
      ? { status: "error", error }
      : { status: "retry", delayMs, error };
  }
}

async function jiraChannelWorkflowFn(
  integrationId: string,
  event: JiraChannelEvent,
): Promise<void> {
  const rt = requireJiraChannelRuntime();
  for (let attempt = 1; ; attempt++) {
    // The messages it stores for the first time are offered to
    // `channel_message` triggers in steps of their own, which DBOS retries.
    const { result: outcome, stored } = await DBOS.runStep(
      () =>
        deferDispatch(() =>
          runJiraChannelEvent(rt, integrationId, event, { avatars: true }),
        ),
      { name: "ingestJiraChannelEvent" },
    );
    await dispatchStoredMessages(stored);
    if (outcome.status === "retry" && attempt < MAX_ATTEMPTS) {
      const backoff = MIN_RETRY_MS * 2 ** (attempt - 1);
      await DBOS.sleep(
        Math.min(Math.max(outcome.delayMs, backoff), MAX_RETRY_MS),
      );
      continue;
    }
    if (outcome.status === "retry" || outcome.status === "error") {
      console.warn(
        `[jira-channel] integration ${integrationId}: ${event.kind} failed: ${outcome.error}`,
      );
    } else if (outcome.status === "done" && outcome.errors.length) {
      console.warn(
        `[jira-channel] integration ${integrationId}: boards skipped: ${outcome.errors.join("; ")}`,
      );
    }
    return;
  }
}

let registered: typeof jiraChannelWorkflowFn | null = null;

/**
 * Start the delivery's workflow, or join the one a redelivery already
 * started. Called from the webhook route, never from a step.
 */
export async function enqueueJiraChannelEvent(
  integrationId: string,
  deliveryId: string,
  event: JiraChannelEvent,
): Promise<void> {
  if (!registered) {
    throw new Error("[jira-channel] workflow is not registered");
  }
  const { issueId } = event;
  await DBOS.startWorkflow(registered, {
    workflowID: `jira-channel:${integrationId}:${deliveryId}`,
    queueName: JIRA_CHANNEL_QUEUE,
    enqueueOptions: {
      queuePartitionKey: issueId
        ? `${integrationId}:${issueId}`
        : integrationId,
    },
  })(integrationId, event);
}

/**
 * Must run before DBOS.launch(). Guarded so HMR repeats don't re-register.
 *
 * ⚠️ Durable DBOS workflow. Changing its STEP SEQUENCE (add/remove/reorder a
 * step, or change a step's recorded I/O) requires bumping
 * DBOS_WORKFLOW_VERSION — see apps/api/src/dbos/workflow-version.ts.
 */
export function registerJiraChannelWorkflow(): void {
  if (registered) return;
  registered = DBOS.registerWorkflow(jiraChannelWorkflowFn, {
    name: "jiraChannelWorkflow",
  });
}
