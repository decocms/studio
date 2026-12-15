/**
 * Events into one connection, the same way for every source: a worker posts
 * them (`POST …/events`, `channels-events.ts`) and a native source writes
 * them itself (Jira, `jira/channel-ingest.ts`). A blocked organization's
 * writes are refused; every file path an event names is checked against the
 * one Studio builds (`resolveEventFiles`); people's pictures are noted and
 * the folders of messages that keep no file removed, after the messages.
 * The messages a batch stores for the first time start the org's
 * `channel_message` automations (`automations/channel-message.ts`), through
 * a durable workflow recorded before the answer, and so does one handed
 * over, in place: only the number's own connection hands a founder's DM over
 * (`handed_over`, `agent_thread_id`; dropped from any other), and then hears
 * how many Dex's DM automation took (`handed`).
 */

import type { Kysely } from "kysely";
import { dispatchIngestedMessages } from "@/automations/channel-message";
import { isOrgBlocked } from "@/core/org-notice-gate";
import { dmSourceConnectionId } from "@/tools/channel-accounts/dm-channel";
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
  | {
      ok: true;
      copied: number;
      pending: number;
      /** Set when the batch hands a message over. */
      handed?: number;
    }
  | { ok: false; blocked: true }
  | { ok: false; blocked: false; issues: FileIssue[] };

export async function ingestChannelEvents(
  deps: ChannelIngestDeps,
  connection: { organizationId: string; id: string; source: string },
  received: ChannelEvent[],
): Promise<ChannelIngestResult> {
  if (await isOrgBlocked(deps.db, connection.organizationId)) {
    return { ok: false, blocked: true };
  }
  const dmSource = connection.id === dmSourceConnectionId();
  const events: ChannelEvent[] = dmSource
    ? received
    : received.map((e) => {
        if (e.type !== "message.upsert") return e;
        const { handed_over: _h, agent_thread_id: _t, ...message } = e.message;
        return { ...e, message };
      });
  const handsOver =
    dmSource &&
    received.some((e) => e.type === "message.upsert" && e.message.handed_over);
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
  // After the messages: a failure here throws, and a retry of the batch
  // removes what is left. Not for a hand-over: its answer (`handed`) says
  // who answers the message, so it must reach the source; what is left
  // waits for the next batch.
  try {
    await deps.channels.recordAvatarPaths(
      connection.id,
      files.avatars,
      new Date(Date.now() + AVATAR_RECHECK_MS),
    );
    if (orgFs) await removeMediaDirs(orgFs, files.removed);
  } catch (err) {
    if (!handsOver) throw err;
    console.error("[channels] after a hand-over, files not tidied", err);
  }
  // Not settled (its pump didn't start): an error, so the source asks
  // again, and the retry starts it.
  if (handsOver && handed === null) {
    throw new Error("A hand-over's outcome is not settled; send it again.");
  }
  return {
    ok: true,
    copied: files.copied,
    pending: files.pending,
    ...(handsOver ? { handed: handed ?? 0 } : {}),
  };
}
