/**
 * The files of the messages a channel run answers: whether the run waits for
 * some still on their way, and what its text says of each. The same for a
 * conversation's turn (`channel-segment-turn.ts`) and for a plain run per
 * event (`dbos-workflow.ts`).
 *
 * A message comes before its files: its source's first event names each
 * attachment, a later one the `path` where Studio has the file, and a voice
 * note's words come as the message's `derived_text`. A run that finds one
 * still to come looks again, in Studio's own database, every `FILE_LOOK_MS`
 * until `FILE_WAIT_MS` after the message arrived. Then it runs anyway, and
 * its text says what is missing. The same for a message it replies to, until
 * `FILE_WAIT_MS` after that one was said.
 */

import {
  HOME_MOUNT_PATH,
  SANDBOX_ORG_ROOT,
} from "@decocms/shared/organization/home-mount";
import { retry } from "@decocms/shared/std";
import type { StudioContext } from "@/core/studio-context";
import type {
  ReadSource,
  UndeliveredMessage,
} from "@/storage/channel-segments";
import type {
  ChannelAttachment,
  ChannelsStorage,
  MessageWithFiles,
} from "@/storage/channels";
import { MEDIA_MAX_BYTES } from "@/tools/channels/hub-media";
import {
  copySharedMedia,
  MAX_COPIED_BYTES,
  type SharedCopy,
} from "@/tools/channels/shared-media";

/**
 * How long after a message arrived its files are waited for. A source sends
 * them right after the message, up to 25 MB each, and a voice note's words
 * take some seconds more. What isn't here by then comes with the source's
 * next try, minutes later: too late for whoever waits for the answer.
 */
export const FILE_WAIT_MS = 60_000;
export const FILE_LOOK_MS = 2_000;
/** Looks one run takes at most, however many messages keep arriving. */
export const MAX_FILE_LOOKS = FILE_WAIT_MS / FILE_LOOK_MS;

/** Files one run is told of at most. */
const MAX_FILES = 50;

const MB = 1024 * 1024;

/** Where an agent's sandbox has the files of its organization (volume
 *  `home`). */
const SANDBOX_HOME = `${SANDBOX_ORG_ROOT}/${HOME_MOUNT_PATH}/`;

const isAudio = (file: ChannelAttachment) =>
  !!file.type?.toLowerCase().startsWith("audio/");
const tooLarge = (file: ChannelAttachment) =>
  (file.size ?? 0) > MEDIA_MAX_BYTES;
/** The size of an attachment's file in Studio; undefined when it isn't. */
const storedSize = (m: MessageWithFiles, file: ChannelAttachment) =>
  file.path === undefined ? undefined : m.stored[file.path];
const typed = (m: MessageWithFiles) => !!m.text?.trim();

/**
 * Whether a message's text already says where its file is. A source that
 * hands a message over to Studio may have put the file (or that of the
 * message it replies to) in the answering organization itself, named after
 * the message: neither waited for nor told again.
 */
export function namesItsFile(id: string, text: string | null | undefined) {
  const file = `/${id.replace(/[^A-Za-z0-9_-]/g, "_")}.`;
  return !!text
    ?.split(/\s+/)
    .some((word) => word.includes(SANDBOX_HOME) && word.includes(file));
}

/** The same, of what a run is told of the message. */
const saysItsFile = (m: {
  id: string;
  text?: string | null;
  derivedText?: string | null;
}) => namesItsFile(m.id, m.text) || namesItsFile(m.id, m.derivedText);

/** Whether a file of the message, or a voice note's words, is on its way. */
export function filesExpected(m: MessageWithFiles): boolean {
  if (namesItsFile(m.id, m.derivedText)) return false;
  // The event that names a file's path names every file it will send.
  const sent = m.attachments.some((file) => file.path);
  return m.attachments.some((file) => {
    if (tooLarge(file)) return false;
    if (isAudio(file)) {
      // Its words are what the run needs: it doesn't wait for the sound.
      if (m.derivedText) return false;
      // Empty, not null: its source has none to send.
      if (m.live && !typed(m) && m.derivedText === null) return true;
    }
    if (file.media) {
      return (
        file.media.status === "pending" && storedSize(m, file) === undefined
      );
    }
    // A source that tells Studio of a message as it happens sends its files
    // next. A later copy that names none of this has none to send.
    return m.live && !sent && !file.url;
  });
}

/** Whether a file of one of these messages, or of one they reply to, is on
 *  its way. A look that fails is logged and holds nobody. */
export async function filesOnTheWay(
  channels: Pick<ChannelsStorage, "messagesWithFiles" | "repliedTo">,
  at: { connectionId: string; conversationId: string },
  ids: string[],
): Promise<boolean> {
  const { connectionId, conversationId } = at;
  try {
    const repliedTo = await channels.repliedTo(
      connectionId,
      conversationId,
      ids,
      new Date(Date.now() - FILE_WAIT_MS),
    );
    const messages = await channels.messagesWithFiles(
      connectionId,
      conversationId,
      [...ids, ...repliedTo],
    );
    return messages.some(filesExpected);
  } catch (err) {
    console.error(
      `[automations] the files of connection ${connectionId}'s messages were not looked for; the run doesn't wait`,
      err,
    );
    return false;
  }
}

/** A file as a run's text tells it: where the agent opens it, or why it
 *  can't. */
interface TurnFile {
  name?: string;
  type?: string;
  size?: number;
  /** In the agent's sandbox. */
  path?: string;
  error?: string;
  note?: string;
}

/** What a run's text says of a message with files. */
export interface MessageFiles {
  id: string;
  /** What its source read from them, when its author typed nothing. */
  derivedText: string | null;
  /** A voice note's words didn't come, or there are none. */
  error?: string;
  attachments: TurnFile[];
}

/** Why a file isn't there, as the agent is told; with the message's id, so
 *  it can say which. */
const REFUSED: Record<
  Extract<SharedCopy, { refused: string }>["refused"],
  (id: string) => string
> = {
  too_large: (id) =>
    `The file of message ${id} is over the ${MEDIA_MAX_BYTES / MB} MB limit.`,
  turn_full: (id) =>
    `The file of message ${id} was not copied: one turn takes at most ${MAX_COPIED_BYTES / MB} MB.`,
  no_space: (id) =>
    `There is no space left in the organization's files for the file of message ${id}.`,
  failed: (id) => `The file of message ${id} could not be copied.`,
};

/**
 * What a run's text says of the files of its messages and of those they
 * reply to, in that order. Through a shared connection the files are another
 * organization's, so they are copied into this one's first
 * (`copySharedMedia`), and only here: `from` is where this organization
 * reads the conversation now, which the caller checked (`eventReadSource`).
 */
export async function messageFiles(
  ctx: StudioContext,
  run: {
    organizationId: string;
    connectionId: string;
    conversationId: string;
    from: ReadSource;
  },
  /** `text` and `derivedText`: what the run is told of each. */
  messages: {
    id: string;
    replyTo: string | null;
    text?: string | null;
    derivedText?: string | null;
  }[],
): Promise<MessageFiles[]> {
  const told = messages.filter((m) => !saysItsFile(m));
  const own = new Set(messages.map((m) => m.id));
  const ids = [
    ...new Set([
      ...told.map((m) => m.id),
      ...told.flatMap((m) =>
        m.replyTo && !own.has(m.replyTo) ? m.replyTo : [],
      ),
    ]),
  ];
  const read = async () => {
    const found = await ctx.storage.channels.messagesWithFiles(
      run.from.connectionId,
      run.conversationId,
      ids,
    );
    return new Map(found.map((m) => [m.id, m]));
  };
  const found = await read();
  const withFiles = ids.flatMap((id) => found.get(id) ?? []);
  const listed = new Set(
    withFiles.flatMap((m) => m.attachments).slice(0, MAX_FILES),
  );

  let place = (path: string): SharedCopy => ({ path });
  let gone: ReadonlySet<string> = new Set();
  if (run.from.organizationId !== run.organizationId) {
    const shared = await copySharedMedia(
      ctx.db,
      { ...run, from: run.from.organizationId },
      ids.map((id) => {
        const m = found.get(id);
        return {
          id,
          files: (m?.attachments ?? []).flatMap((file) => {
            const size = m && storedSize(m, file);
            return listed.has(file) && file.path && size !== undefined
              ? [{ path: file.path, size }]
              : [];
          }),
        };
      }),
      async () => new Set((await read()).keys()),
    );
    gone = shared.gone;
    place = (path) => shared.copies.get(path) ?? { refused: "failed" };
  }

  const tell = (m: MessageWithFiles, file: ChannelAttachment): TurnFile => {
    const size = storedSize(m, file);
    const is = {
      name: file.name?.slice(0, 200),
      type: file.type?.slice(0, 200),
      size: size ?? file.size,
    };
    if (file.path && size !== undefined) {
      const at = place(file.path);
      return "path" in at
        ? { ...is, path: `${SANDBOX_HOME}${at.path}` }
        : { ...is, error: REFUSED[at.refused](m.id) };
    }
    if (tooLarge(file)) return { ...is, error: REFUSED.too_large(m.id) };
    if (isAudio(file) && m.derivedText) {
      return { ...is, note: "Only its transcript is here." };
    }
    return {
      ...is,
      error:
        file.media?.status === "at_source" || file.url
          ? `The file of message ${m.id} is only in the channel it came from.`
          : `The file of message ${m.id} did not arrive.`,
    };
  };
  return withFiles.flatMap((m) => {
    if (gone.has(m.id)) return [];
    const attachments = m.attachments
      .filter((file) => listed.has(file))
      .map((file) => tell(m, file));
    const more = m.attachments.length - attachments.length;
    if (more > 0) {
      attachments.push({
        error: `${more} more files of message ${m.id} are not listed: one turn lists at most ${MAX_FILES}.`,
      });
    }
    const wordless = !typed(m) && !m.derivedText && m.attachments.some(isAudio);
    return [
      {
        id: m.id,
        derivedText: typed(m) ? null : m.derivedText || null,
        ...(wordless
          ? {
              error:
                m.derivedText === null
                  ? `The transcript of message ${m.id} did not arrive.`
                  : `There is no transcript of message ${m.id}.`,
            }
          : {}),
        attachments,
      },
    ];
  });
}

/**
 * `messageFiles` for a conversation's turn. When they can't be read the turn
 * goes without them and says so: what was said is never dropped for a file.
 * Tried again here, so the turn's step keeps its attempts for the delivery.
 */
export async function turnFiles(
  ctx: StudioContext,
  run: Parameters<typeof messageFiles>[1],
  messages: UndeliveredMessage[],
): Promise<MessageFiles[]> {
  if (!messages.some((m) => m.hasFiles || m.replyTo)) return [];
  try {
    return await retry(() => messageFiles(ctx, run, messages), {
      maxAttempts: 3,
    });
  } catch (err) {
    console.error(
      `[automations] the files of connection ${run.connectionId}'s messages were not read; the turn goes without them`,
      err,
    );
    return messages
      .filter((m) => m.hasFiles && !saysItsFile(m))
      .map(({ id }) => ({
        id,
        derivedText: null,
        attachments: [
          { error: `The files of message ${id} could not be read.` },
        ],
      }));
  }
}
