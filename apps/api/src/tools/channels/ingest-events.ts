/**
 * Events into one connection, the same way for every source: a worker posts
 * them (`POST …/events`, `channels-events.ts`, through the `channelEvent`
 * workflow), a native source's webhook delivers them (the native webhook
 * route, through the same workflow; Jira's too), and Jira's sweeps, backfill
 * and write read-backs write them themselves (`jira/channel-ingest.ts`). A
 * blocked organization's writes are refused;
 * every file path an event names is checked against the one Studio builds
 * (`resolveEventFiles`); people's pictures are noted and the folders of
 * messages that keep no file removed, after the messages. The messages a
 * batch stores for the first time start the org's message
 * automations (`automations/channel-message.ts`), and so does one handed
 * over: only the number's own connection hands a founder's DM over
 * (`handed_over`, `agent_thread_id`; dropped from any other), and then hears
 * how many it must not answer (`handed`): the ones Dex's DM automation took
 * and the ones the connection's policy refused (`handOverAnswer`).
 */

import type { Kysely } from "kysely";
import { z } from "zod";
import {
  dispatchIngestedMessages,
  handOverAnswer,
} from "@/automations/channel-message";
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
  removeMediaDirs,
  resolveEventFiles,
} from "./channel-uploads";
import { AVATAR_RECHECK_MS } from "./hub-avatars";
import { MEDIA_VOLUME } from "./hub-media";
import { removeSharedMedia } from "./shared-media";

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

/** A worker's batch (`POST …/events`). */
export const ChannelEventsBodySchema = z.object({
  events: z.array(ChannelEventSchema.transform(withoutRestore)).min(1).max(500),
});

/** The events one native delivery may map to (`MAX_NATIVE_EVENTS`). */
const MAX_NATIVE_EVENTS = 20_000;

/**
 * A native source's delivery as its provider mapped it (`handleWebhook`, in
 * the `channelEvent` run's `parse`). Studio's own code wrote it, so it keeps
 * `restore` (a Jira issue back on a board shows again), and it may hold more
 * than a worker's batch: a Jira issue re-read whole, on every board that
 * shows it. The store writes it `STORE_CHUNK` events at a time.
 */
export const NativeChannelEventsSchema = z.object({
  events: z.array(ChannelEventSchema).min(1).max(MAX_NATIVE_EVENTS),
});

/** Events per `ingest` call: a worker's batch is one. */
const STORE_CHUNK = 500;

export interface ChannelIngestDeps {
  db: Kysely<Database>;
  channels: Pick<
    ChannelsStorage,
    "ingest" | "recordAvatarPaths" | "messageFiles"
  >;
  /** The org's files; null without object storage: none is found or removed. */
  orgFs: Pick<OrgFs, "filesExist" | "entryKinds" | "delete"> | null;
}

export type ChannelIngestResult =
  | {
      ok: true;
      copied: number;
      pending: number;
      /** Set when the batch hands a message over. */
      handed?: number;
      /** Of those, the ones the connection's policy refused. */
      policyRefused?: number;
    }
  | { ok: false; blocked: true }
  | { ok: false; blocked: false; issues: FileIssue[] };

/** What to tidy after a batch's messages are stored. */
export interface BatchFiles {
  /** People's pictures to note: [person id, path]. */
  avatars: [string, string][];
  /** Folders of messages deleted or withheld at the source. */
  removed: string[];
}

export type StoredBatch =
  | {
      ok: true;
      stored: IngestResult;
      files: BatchFiles;
      copied: number;
      pending: number;
      /** The number's own connection hands a message over. */
      handsOver: boolean;
    }
  | { ok: false; blocked: true }
  | { ok: false; blocked: false; issues: FileIssue[] };

/** Whether a batch hands a founder's DM over: only the number's own
 *  connection does. */
export function handsOver(
  connectionId: string,
  events: readonly unknown[],
): boolean {
  return (
    connectionId === dmSourceConnectionId() &&
    events.some((e) => HandedOverEvent.safeParse(e).success)
  );
}

const HandedOverEvent = z.object({
  type: z.literal("message.upsert"),
  message: z.object({ handed_over: z.literal(true) }),
});

/** Store a batch: the org's block and the files it names are checked first,
 *  and nothing else runs after the insert. */
export async function storeChannelEvents(
  deps: Pick<ChannelIngestDeps, "db" | "channels" | "orgFs">,
  connection: { organizationId: string; id: string; source: string },
  received: ChannelEvent[],
): Promise<StoredBatch> {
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
    connection,
    events,
    async (volume, paths) =>
      orgFs ? orgFs.filesExist(volume, paths) : new Set<string>(),
    (messages) => deps.channels.messageFiles(connection, messages),
  );
  if (!resolved.ok) {
    return { ok: false, blocked: false, issues: resolved.issues };
  }
  const { files } = resolved;
  const stored: IngestResult = { addressed: [], inserted: [] };
  for (let at = 0; at < files.events.length; at += STORE_CHUNK) {
    const chunk = await deps.channels.ingest(
      connection.organizationId,
      connection.id,
      files.events.slice(at, at + STORE_CHUNK),
    );
    stored.addressed.push(...chunk.addressed);
    stored.inserted.push(...chunk.inserted);
  }
  return {
    ok: true,
    stored,
    files: { avatars: [...files.avatars], removed: files.removed },
    copied: files.copied,
    pending: files.pending,
    handsOver: handsOver(connection.id, received),
  };
}

/** Note people's pictures and remove the folders of messages that keep no
 *  file, with the copies other organizations have: after the messages, so a
 *  failure leaves them stored. */
export async function tidyChannelFiles(
  deps: Pick<ChannelIngestDeps, "db" | "channels" | "orgFs">,
  connectionId: string,
  files: BatchFiles,
): Promise<void> {
  await deps.channels.recordAvatarPaths(
    connectionId,
    new Map(files.avatars),
    new Date(Date.now() + AVATAR_RECHECK_MS),
  );
  await removeSharedMedia(deps.db, connectionId, files.removed);
  if (!deps.orgFs) return;
  // Only the ones there: most messages have no file, and none has one in
  // every folder it could.
  const there = await deps.orgFs.entryKinds(MEDIA_VOLUME, files.removed);
  await removeMediaDirs(
    deps.orgFs,
    files.removed.filter((dir) => there.has(dir)),
  );
}

/** Store a batch, offer what it stored first and tidy its files, all in
 *  place: Jira, and the worker's and native webhook routes before DBOS is
 *  up. */
export async function ingestChannelEvents(
  deps: ChannelIngestDeps,
  connection: { organizationId: string; id: string; source: string },
  received: ChannelEvent[],
): Promise<ChannelIngestResult> {
  const batch = await storeChannelEvents(deps, connection, received);
  if (!batch.ok) return batch;
  const { handed: taken, refused } = await dispatchIngestedMessages(
    connection.organizationId,
    connection.source,
    batch.stored,
  );
  // After the messages: a failure here throws, and a retry of the batch
  // removes what is left. Not for a hand-over: its answer (`handed`) says
  // who answers the message, so it must reach the source; what is left
  // waits for the next batch.
  try {
    await tidyChannelFiles(deps, connection.id, batch.files);
  } catch (err) {
    if (!batch.handsOver) throw err;
    console.error("[channels] after a hand-over, files not tidied", err);
  }
  // Not settled (its turn wasn't debounced): an error, so the source asks
  // again, and the retry debounces it.
  const { handed, policyRefused } = handOverAnswer(taken, refused);
  if (batch.handsOver && handed === null) {
    throw new Error("A hand-over's outcome is not settled; send it again.");
  }
  return {
    ok: true,
    copied: batch.copied,
    pending: batch.pending,
    ...(batch.handsOver
      ? { handed: handed ?? 0, ...(policyRefused ? { policyRefused } : {}) }
      : {}),
  };
}
