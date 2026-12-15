/**
 * Events into one connection, the same way for every source: a worker posts
 * them (`POST …/events`, `channels-events.ts`) and a native source writes
 * them itself (Jira, `jira/channel-ingest.ts`). A blocked organization's
 * writes are refused; every file path an event names is checked against the
 * one Studio builds (`resolveEventFiles`); people's pictures are noted and
 * the folders of messages that keep no file removed, after the messages.
 * The messages a batch stores for the first time start the org's
 * `channel_message` automations (`automations/channel-message.ts`), and so
 * does one handed over: only the number's own connection hands a founder's
 * DM over (`handed_over`, `agent_thread_id`; dropped from any other), and
 * then hears how many Dex's DM automation took (`handed`).
 *
 * The workers' route checks a batch without a hand-over here and leaves the
 * rest to a durable workflow (`automations/channel-ingest-workflow.ts`),
 * which stores it with `storeCheckedEvents` and tidies its files with
 * `tidyChannelFiles`; a batch with a hand-over is ingested in the request,
 * since its answer carries `handed`.
 */

import type { Kysely } from "kysely";
import { z } from "zod";
import { dispatchIngestedMessages } from "@/automations/channel-message";
import { isOrgBlocked } from "@/core/org-notice-gate";
import { dmSourceConnectionId } from "@/tools/channel-accounts/dm-channel";
import type { OrgFs } from "@/file-storage/org-fs";
import {
  type ChannelEvent,
  ChannelEventSchema,
  type ChannelsStorage,
  type IngestResult,
} from "@/storage/channels";
import type { Database } from "@/storage/types";
import {
  type FileIssue,
  type ResolvedFiles,
  removeMediaDirs,
  resolveEventFiles,
} from "./channel-uploads";
import { AVATAR_RECHECK_MS } from "./hub-avatars";

/** `restore` is for Studio's own sources only: a worker's copies of a
 *  message can arrive after its delete. */
function withoutRestore(event: ChannelEvent): ChannelEvent {
  if (event.type !== "message.upsert" || event.message.restore === undefined) {
    return event;
  }
  const message = { ...event.message };
  delete message.restore;
  return { ...event, message };
}

/** The body a worker posts (`POST …/events`). */
export const ChannelEventsBodySchema = z.object({
  events: z.array(ChannelEventSchema.transform(withoutRestore)).min(1).max(500),
});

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

type Connection = { organizationId: string; id: string; source: string };

/** Whether the batch hands a founder's DM over: only the number's own
 *  connection can. */
export function handsOver(
  connection: Pick<Connection, "id">,
  received: ChannelEvent[],
): boolean {
  return (
    connection.id === dmSourceConnectionId() &&
    received.some((e) => e.type === "message.upsert" && e.message.handed_over)
  );
}

export type CheckedEvents =
  | { ok: true; files: ResolvedFiles; handsOver: boolean }
  | { ok: false; blocked: true }
  | { ok: false; blocked: false; issues: FileIssue[] };

/**
 * What a batch is refused for before anything is stored (a blocked org, a
 * path that isn't Studio's), and its events as they are stored: a hand-over
 * dropped from any connection but the number's, each attachment marked by
 * whether its file is there.
 */
export async function checkChannelEvents(
  deps: ChannelIngestDeps,
  connection: Connection,
  received: ChannelEvent[],
): Promise<CheckedEvents> {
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
  return {
    ok: true,
    files: resolved.files,
    handsOver: handsOver(connection, received),
  };
}

/** Store a checked batch, in one transaction. */
export function storeCheckedEvents(
  deps: ChannelIngestDeps,
  connection: Connection,
  files: Pick<ResolvedFiles, "events">,
): Promise<IngestResult> {
  return deps.channels.ingest(
    connection.organizationId,
    connection.id,
    files.events,
  );
}

/** After the messages: note people's pictures and remove the folders of
 *  messages deleted or withheld. */
export async function tidyChannelFiles(
  deps: ChannelIngestDeps,
  connectionId: string,
  files: Pick<ResolvedFiles, "avatars" | "removed">,
): Promise<void> {
  await deps.channels.recordAvatarPaths(
    connectionId,
    files.avatars,
    new Date(Date.now() + AVATAR_RECHECK_MS),
  );
  if (deps.orgFs) await removeMediaDirs(deps.orgFs, files.removed);
}

export async function ingestChannelEvents(
  deps: ChannelIngestDeps,
  connection: Connection,
  received: ChannelEvent[],
): Promise<ChannelIngestResult> {
  const checked = await checkChannelEvents(deps, connection, received);
  if (!checked.ok) return checked;
  const { files } = checked;
  const stored = await storeCheckedEvents(deps, connection, files);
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
    await tidyChannelFiles(deps, connection.id, files);
  } catch (err) {
    if (!checked.handsOver) throw err;
    console.error("[channels] after a hand-over, files not tidied", err);
  }
  // Not settled (its pump didn't start): an error, so the source asks
  // again, and the retry starts it.
  if (checked.handsOver && handed === null) {
    throw new Error("A hand-over's outcome is not settled; send it again.");
  }
  return {
    ok: true,
    copied: files.copied,
    pending: files.pending,
    ...(checked.handsOver ? { handed: handed ?? 0 } : {}),
  };
}
