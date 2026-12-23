/**
 * The Jira channel's per-delivery work. A webhook delivery is a native
 * `channelEvent` run (`automations/channel-event-workflow.ts`), which the
 * Jira provider (`tools/channels/native/jira.ts`) serves from here: its
 * `parse` step re-reads the issue the delivery names and works out the
 * events that bring the boards in line (`jiraDeliveryEvents`); the run
 * stores and offers them, and its `afterStore` step copies the files and
 * people's pictures they name (`afterJiraEventsStored`). Also the job the
 * backfill runs with (`dbos-jira-channel-sync.ts`).
 *
 * The workflow this file had (`jiraChannelWorkflow`, one run per delivery
 * on the `jira-channel` queue) is gone: the `channelEvent` run does its work.
 */

import { orgFlagEnabled } from "@decocms/shared/organization/schema";
import type { Kysely } from "kysely";
import { CredentialVault } from "@/encryption/credential-vault";
import { type ChannelEvent, ChannelsStorage } from "@/storage/channels";
import { JiraConnectionStorage } from "@/storage/jira-connections";
import { OrganizationSettingsStorage } from "@/storage/organization-settings";
import type { Database } from "@/storage/types";
import { syncNativeAvatars } from "@/tools/channels/hub-avatars";
import { channelOrgFs } from "@/tools/channels/channel-org-fs";
import { MEDIA_ACTOR, MEDIA_VOLUME } from "@/tools/channels/hub-media";
import { SourceUnavailableError } from "@/tools/channels/native/webhook";
import type { ChannelTarget } from "@/tools/channels/provider";
import {
  copyAttachedMedia,
  type JiraChannelDeps,
  type JiraChannelPlan,
  type JiraChannelTarget,
  planJiraIssue,
  planJiraIssueDelete,
  planJiraMessageDelete,
} from "./channel-ingest";
import { copyJiraMedia, type JiraMediaDeps } from "./channel-media";
import { attachmentMessageId, commentMessageId } from "./channel-mapper";
import {
  JiraClient,
  jiraRefusalOf,
  jiraRetryDelayMs,
  normalizeSiteUrl,
} from "./client";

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
      "[jira-channel] runtime not initialized — setJiraChannelRuntime() must run before a Jira delivery is parsed",
    );
  }
  return runtime;
}

export const jiraConnections = (rt: JiraChannelRuntime) =>
  new JiraConnectionStorage(rt.db, new CredentialVault(rt.encryptionKey));

/**
 * Why Jira refused a read. Any other failure is thrown, for its step to be
 * tried again: as `SourceUnavailableError` when it is Jira's.
 */
export function jiraRefusalOrThrow(err: unknown): string {
  const refusal = jiraRefusalOf(err);
  if (refusal !== null) return refusal;
  const retryAfterMs = jiraRetryDelayMs(err);
  if (retryAfterMs === null) throw err;
  throw new SourceUnavailableError(retryAfterMs, err);
}

/** What the channel's jobs run with: the connection, its reads and writes. */
export interface JiraChannelJob {
  target: JiraChannelTarget;
  channels: ChannelsStorage;
  client: JiraClient;
  deps: JiraChannelDeps;
}

/**
 * The connection's channel job, or why there is none: an org without
 * `channels_enabled` ingests nothing, the same gate as the hub forwarder's.
 * `media: false` leaves files `pending` (a test without object storage).
 */
export async function jiraChannelJob(
  rt: JiraChannelRuntime,
  { organizationId, connectionId }: ChannelTarget,
  opts: { avatars?: boolean; media?: boolean } = {},
): Promise<JiraChannelJob | { skipped: string }> {
  const site = await jiraConnections(rt).getByConnection(
    organizationId,
    connectionId,
  );
  if (!site) return { skipped: "no Jira connection" };
  const settings = await new OrganizationSettingsStorage(rt.db).get(
    site.organizationId,
  );
  if (!orgFlagEnabled(settings?.flags, "channels_enabled")) {
    return { skipped: "channels not enabled" };
  }
  const target = {
    organizationId: site.organizationId,
    connectionId: site.connectionId,
    siteUrl: normalizeSiteUrl(site.siteUrl),
  };
  const connection = { id: site.connectionId, source: "jira" };
  const channels = new ChannelsStorage(rt.db);
  const client = new JiraClient(site.siteUrl, site.email, site.apiToken);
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

/** What a delivery's event writes, worked out against the job's connection. */
async function planEvent(
  job: JiraChannelJob,
  event: JiraChannelEvent,
): Promise<JiraChannelPlan> {
  const { deps, target } = job;
  if (event.kind === "issue") return planJiraIssue(deps, target, event.issueId);
  const gone =
    event.kind === "issue_deleted"
      ? await planJiraIssueDelete(deps, target, event.issueId)
      : await planJiraMessageDelete(deps, target, event.messageId);
  return { ...gone, on: [], errors: [], people: false };
}

/**
 * A verified webhook delivery to a Jira channel connection, as the events
 * that bring its boards in line: the Jira provider's `handleWebhook`, in
 * the `channelEvent` run's `parse` step. None for an event the channel
 * doesn't handle, a connection with no credential, or an org without
 * `channels_enabled`. Only ids are taken from the payload: the content is
 * read from Jira with the connection's credential.
 *
 * What Jira refuses maps to nothing and shows on the connection until a
 * delivery reads well. A failure that may pass throws.
 */
export async function jiraDeliveryEvents(
  rt: JiraChannelRuntime,
  target: { organizationId: string; connectionId: string },
  payload: unknown,
): Promise<ChannelEvent[]> {
  const event = parseChannelWebhook(payload);
  if (!event) return [];
  const job = await jiraChannelJob(rt, target, { media: false });
  if ("skipped" in job) return [];
  let plan: Pick<JiraChannelPlan, "events" | "errors">;
  try {
    plan = await planEvent(job, event);
  } catch (err) {
    plan = { events: [], errors: [jiraRefusalOrThrow(err)] };
  }
  if (plan.errors.length) {
    console.warn(
      `[jira-channel] connection ${target.connectionId}: not read: ${plan.errors.join("; ")}`,
    );
  }
  // A delete reads nothing at Jira.
  if (event.kind === "issue") {
    const error = plan.errors.join("; ") || null;
    await job.channels.recordSourceError(target.connectionId, error);
  }
  return plan.events;
}

/**
 * After a delivery's events are stored (the `channelEvent` run's
 * `afterStore`):
 * the files of its attachment messages, and people's pictures when it
 * stored people. Never throws.
 */
export async function afterJiraEventsStored(
  target: { organizationId: string; connectionId: string },
  events: ChannelEvent[],
): Promise<void> {
  const failed = (what: string) => (err: unknown) => {
    console.warn(
      `[jira-channel] connection ${target.connectionId}: ${what} not copied: ${err instanceof Error ? err.message : String(err)}`,
    );
  };
  let job: Awaited<ReturnType<typeof jiraChannelJob>>;
  try {
    job = await jiraChannelJob(requireJiraChannelRuntime(), target, {
      avatars: true,
    });
  } catch (err) {
    failed("files and pictures")(err);
    return;
  }
  if ("skipped" in job) return;
  const { deps } = job;
  await copyAttachedMedia(deps, events).catch(failed("files"));
  if (events.some((e) => e.type === "person.upsert")) {
    await deps.afterPeople?.().catch(failed("pictures"));
  }
}
