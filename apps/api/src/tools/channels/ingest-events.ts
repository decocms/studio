/**
 * Events into one connection, the same way for every source: a worker posts
 * them (`POST …/events`, `channels-events.ts`) and a native source writes
 * them itself (Jira, `jira/channel-ingest.ts`). A blocked organization's
 * writes are refused; every file path an event names is checked against the
 * one Studio builds (`resolveEventFiles`); people's pictures are noted and
 * the folders of messages that keep no file removed, after the messages.
 * The messages a batch stores for the first time start the org's
 * `channel_message` automations (`automations/channel-message.ts`), and so
 * does one handed over (`handed`: how many a trigger took).
 */

import type { Kysely } from "kysely";
import { dispatchIngestedMessages } from "@/automations/channel-message";
import { isOrgBlocked } from "@/core/org-notice-gate";
import type { OrgFs } from "@/file-storage/org-fs";
import type { ChannelEvent, ChannelsStorage } from "@/storage/channels";
import type { Database } from "@/storage/types";
import {
  type FileIssue,
  removeMediaDirs,
  resolveEventFiles,
} from "./channel-uploads";
import { AVATAR_RECHECK_MS } from "./hub-avatars";

export interface ChannelIngestDeps {
  db: Kysely<Database>;
  channels: Pick<ChannelsStorage, "ingest" | "recordAvatarPaths">;
  /** The org's files; null without object storage: none is found or removed. */
  orgFs: Pick<OrgFs, "filesExist" | "delete"> | null;
}

export type ChannelIngestResult =
  | { ok: true; copied: number; pending: number; handed: number }
  | { ok: false; blocked: true }
  | { ok: false; blocked: false; issues: FileIssue[] };

export async function ingestChannelEvents(
  deps: ChannelIngestDeps,
  connection: { organizationId: string; id: string; source: string },
  events: ChannelEvent[],
): Promise<ChannelIngestResult> {
  if (await isOrgBlocked(deps.db, connection.organizationId)) {
    return { ok: false, blocked: true };
  }
  const { orgFs } = deps;
  const resolved = await resolveEventFiles(
    connection.source,
    events,
    async (volume, paths) =>
      orgFs ? orgFs.filesExist(volume, paths) : new Set<string>(),
  );
  if (!resolved.ok) {
    return { ok: false, blocked: false, issues: resolved.issues };
  }
  const { files } = resolved;
  const stored = await deps.channels.ingest(
    connection.organizationId,
    connection.id,
    files.events,
  );
  const handed = await dispatchIngestedMessages(
    connection.organizationId,
    connection.source,
    stored,
  );
  await deps.channels.recordAvatarPaths(
    connection.id,
    files.avatars,
    new Date(Date.now() + AVATAR_RECHECK_MS),
  );
  // After the messages: a failure here throws, and a retry of the batch
  // removes what is left.
  if (orgFs) await removeMediaDirs(orgFs, files.removed);
  return { ok: true, copied: files.copied, pending: files.pending, handed };
}
