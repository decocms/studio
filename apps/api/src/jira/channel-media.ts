/**
 * The files of the Jira channel's attachment messages, into the org's `home`
 * volume at `channels/media/jira/<conversation>/<message>/<file>` (the path
 * `hub-media.ts` builds for every channel). The mapper sends each attachment
 * `pending`; this downloads it from Jira and marks it `copied` with its
 * `path`, or `at_source` (its Jira `url` stays) when it is over
 * `MEDIA_MAX_BYTES`, a page or a script, or failed in `MAX_TRIES` runs.
 */

import { retry, RetryError } from "@decocms/shared/std";
import type { ChannelAttachment, ChannelsStorage } from "@/storage/channels";
import { detectContentType } from "@/object-storage/key-utils";
import {
  activeContent,
  channelMediaDir,
  MEDIA_MAX_BYTES,
  mediaFileNames,
} from "@/tools/channels/hub-media";
import { type JiraClient, JiraRequestError, jiraRefusalOf } from "./client";

/** Downloads of a file tried in place, and runs that failed them all before
 *  it is left at the source. */
const MAX_TRIES = 3;

const ATTACHMENT_ID = /^attachment:(\d+)$/;

export interface JiraMediaDeps {
  channels: Pick<
    ChannelsStorage,
    "listMessageAttachments" | "setMessageAttachments"
  >;
  client: Pick<JiraClient, "downloadAttachment">;
  /** Writes one file in the org's `home` volume. */
  write(path: string, bytes: Uint8Array, contentType: string): Promise<void>;
}

export interface JiraMediaResult {
  copied: number;
  atSource: number;
  /** Downloads that failed and will be tried again. */
  failed: number;
}

/** The body, or null past `max` bytes (the rest is never read). */
async function readCapped(
  res: Response,
  max: number,
): Promise<Uint8Array | null> {
  const declared = Number(res.headers.get("content-length"));
  if (Number.isFinite(declared) && declared > max) {
    await res.body?.cancel();
    return null;
  }
  if (!res.body) return new Uint8Array(await res.arrayBuffer());
  const chunks: Uint8Array[] = [];
  let size = 0;
  const reader = res.body.getReader();
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    size += value.byteLength;
    if (size > max) {
      await reader.cancel();
      return null;
    }
    chunks.push(value);
  }
  const bytes = new Uint8Array(size);
  let at = 0;
  for (const chunk of chunks) {
    bytes.set(chunk, at);
    at += chunk.byteLength;
  }
  return bytes;
}

/**
 * Copies the `pending` files of attachment messages of one conversation.
 * One whose downloads all fail stays `pending` with one more `tries`, to be
 * tried when the message is written again. Never throws.
 */
export async function copyJiraMedia(
  deps: JiraMediaDeps,
  target: { organizationId: string; connectionId: string },
  conversationId: string,
  messageIds: string[],
): Promise<JiraMediaResult> {
  const result: JiraMediaResult = { copied: 0, atSource: 0, failed: 0 };
  let stored: { id: string; attachments: ChannelAttachment[] }[];
  try {
    stored = await deps.channels.listMessageAttachments(
      target.organizationId,
      target.connectionId,
      conversationId,
      messageIds.filter((id) => ATTACHMENT_ID.test(id)),
    );
  } catch (err) {
    console.warn(
      `[jira-channel] media of connection ${target.connectionId} not read: ${err instanceof Error ? err.message : String(err)}`,
    );
    return result;
  }
  for (const message of stored) {
    const jiraId = ATTACHMENT_ID.exec(message.id)?.[1];
    const pending = message.attachments.some(
      (a) => a.media?.status === "pending",
    );
    if (!jiraId || !pending) continue;
    const media = (status: "copied" | "pending" | "at_source") => ({
      status,
      conversation_id: conversationId,
      message_id: message.id,
    });
    const names = mediaFileNames(message.attachments);
    const dir = channelMediaDir("jira", conversationId, message.id);
    const settled: ChannelAttachment[] = [];
    for (const [position, attachment] of message.attachments.entries()) {
      if (attachment.media?.status !== "pending") {
        settled.push(attachment);
        continue;
      }
      const { path: _path, media: _media, ...rest } = attachment;
      const atSource = () => {
        result.atSource++;
        return { ...rest, media: media("at_source") };
      };
      const name = names[position];
      if (
        !dir ||
        !name ||
        (attachment.size ?? 0) > MEDIA_MAX_BYTES ||
        activeContent(attachment)
      ) {
        settled.push(atSource());
        continue;
      }
      try {
        const bytes = await retry(
          async () => {
            const res = await deps.client.downloadAttachment(jiraId);
            if (!res.ok) {
              await res.body?.cancel();
              throw new JiraRequestError(
                `Jira answered ${res.status}`,
                res.status,
              );
            }
            return readCapped(res, MEDIA_MAX_BYTES);
          },
          {
            maxAttempts: MAX_TRIES,
            isRetriable: (err) => jiraRefusalOf(err) === null,
          },
        );
        if (!bytes) {
          settled.push(atSource());
          continue;
        }
        const path = `${dir}/${name}`;
        await deps.write(path, bytes, detectContentType(name));
        result.copied++;
        settled.push({ ...rest, path, media: media("copied") });
      } catch (err) {
        const tries = (attachment.media.tries ?? 0) + 1;
        if (tries >= MAX_TRIES) {
          settled.push(atSource());
        } else {
          result.failed++;
          settled.push({ ...rest, media: { ...media("pending"), tries } });
        }
        const cause = err instanceof RetryError ? err.cause : err;
        console.warn(
          `[jira-channel] attachment ${jiraId} of connection ${target.connectionId} not copied (run ${tries}): ${cause instanceof Error ? cause.message : String(cause)}`,
        );
      }
    }
    try {
      await deps.channels.setMessageAttachments(
        target.organizationId,
        target.connectionId,
        conversationId,
        message.id,
        settled,
      );
    } catch (err) {
      console.warn(
        `[jira-channel] attachment ${jiraId} of connection ${target.connectionId} not recorded: ${err instanceof Error ? err.message : String(err)}`,
      );
    }
  }
  return result;
}
