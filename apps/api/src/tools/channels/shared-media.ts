/**
 * Copies of a shared channel's files, in the organization that added it (a
 * virtual connection, `virtual.ts`). The files are in the organization that
 * issued the key, where the other's agents can't open them, so a turn there
 * copies those of the messages it answers (`automations/channel-files.ts`)
 * to `sharedMediaDir`: the same path every time, so a file is copied once.
 *
 * A message's copies go when it is deleted or withheld at the source, like
 * the files they came from, and all of a connection's when its organization
 * deletes it.
 */

import type { Kysely } from "kysely";
import {
  type OrgFs,
  OrgFsConflictError,
  OrgFsQuotaError,
} from "@/file-storage/org-fs";
import { notifyOrgFsChangeFromServer } from "@/file-storage/org-fs-notify";
import { ChannelFilePathSchema, ChannelsStorage } from "@/storage/channels";
import type { Database } from "@/storage/types";
import { channelOrgFs } from "./channel-org-fs";
import { removeMediaDirs } from "./channel-uploads";
import {
  MEDIA_ACTOR,
  MEDIA_MAX_BYTES,
  MEDIA_VOLUME,
  sharedMediaDir,
} from "./hub-media";

/** What one turn copies at most. */
export const MAX_COPIED_BYTES = 100 * 1024 * 1024;

/** Where a file was copied to, or why it wasn't. */
export type SharedCopy =
  | { path: string }
  | { refused: "too_large" | "turn_full" | "no_space" | "failed" };

/**
 * Where a message's file goes in `dir`, the message's folder for copies.
 * Null when `path` isn't one Studio gives a file of that message: whatever
 * is stored, another message's file is never copied as this one's.
 */
function copyPath(dir: string, path: string): string | null {
  const [, , , conversation, message, file] = path.split("/");
  return file &&
    ChannelFilePathSchema.safeParse(path).success &&
    dir.endsWith(`/${conversation}/${message}`)
    ? `${dir}/${file}`
    : null;
}

/** Running sandboxes list the folder again now, not when their listing of
 *  it expires. */
const notifyChange = (organizationId: string) =>
  notifyOrgFsChangeFromServer(organizationId, MEDIA_VOLUME).catch(() => {});

/**
 * Copies the files of `messages`, and answers each one's copy by the path it
 * came from. The caller checked that the organization reads the conversation.
 *
 * `readable`: which of the messages are neither deleted nor withheld now. One
 * that no longer is keeps no copy (`gone`), also when that happened while its
 * files were being copied: `removeSharedMedia` may have looked before they
 * were here.
 */
export async function copySharedMedia(
  db: Kysely<Database>,
  share: {
    /** The organization that holds the files. */
    from: string;
    /** The one that added the channel, and its connection. */
    organizationId: string;
    connectionId: string;
    conversationId: string;
  },
  messages: { id: string; files: { path: string; size: number }[] }[],
  readable: () => Promise<ReadonlySet<string>>,
): Promise<{ copies: Map<string, SharedCopy>; gone: ReadonlySet<string> }> {
  const source = channelOrgFs(db, share.from);
  const target = channelOrgFs(db, share.organizationId);
  const plan = messages.flatMap(({ id, files }) => {
    const dir = sharedMediaDir(share.connectionId, share.conversationId, id);
    return dir
      ? [
          {
            id,
            dir,
            files: files.map((f) => ({ ...f, to: copyPath(dir, f.path) })),
          },
        ]
      : [];
  });
  const there = await target.entryKinds(
    MEDIA_VOLUME,
    plan.flatMap((m) => [m.dir, ...m.files.flatMap((f) => f.to ?? [])]),
  );

  const written = new Set<string>();
  let bytes = 0;
  const copy = async (
    file: (typeof plan)[number]["files"][number],
  ): Promise<SharedCopy> => {
    const { path, size, to } = file;
    if (!to) return { refused: "failed" };
    if (there.get(to) === "file") return { path: to };
    if (size > MEDIA_MAX_BYTES) return { refused: "too_large" };
    if (bytes + size > MAX_COPIED_BYTES) return { refused: "turn_full" };
    bytes += size;
    try {
      await target.write(
        MEDIA_VOLUME,
        to,
        await source.read(MEDIA_VOLUME, path),
        { actor: MEDIA_ACTOR, expect: { absent: true } },
      );
    } catch (err) {
      if (err instanceof OrgFsQuotaError) return { refused: "no_space" };
      // On a conflict another turn copied it since the look above.
      if (!(err instanceof OrgFsConflictError)) {
        console.error(
          `[channels] a file for connection ${share.connectionId} was not copied`,
          err,
        );
        return { refused: "failed" };
      }
    }
    written.add(to);
    return { path: to };
  };
  const copies = new Map<string, SharedCopy>();
  // One at a time: a file is whole in memory while it is copied.
  for (const { files } of plan) {
    for (const file of files) copies.set(file.path, await copy(file));
  }

  const gone = new Set<string>();
  const held = plan.filter(
    (m) =>
      there.get(m.dir) === "dir" ||
      m.files.some((f) => f.to && written.has(f.to)),
  );
  if (held.length > 0) {
    const still = await readable();
    for (const { id, dir, files } of held) {
      if (still.has(id)) continue;
      // Each file by its path too: one written as its folder was removed is
      // there without it.
      await removeMediaDirs(target, [...files.flatMap((f) => f.to ?? []), dir]);
      gone.add(id);
    }
  }
  if (written.size > 0 || gone.size > 0) {
    await notifyChange(share.organizationId);
  }
  return { copies, gone };
}

/**
 * Removes the copies of messages deleted or withheld at the source from every
 * organization that has them. `dirs`: the folders of the files they came from
 * (`channelMediaDir`).
 */
export async function removeSharedMedia(
  db: Kysely<Database>,
  connectionId: string,
  dirs: string[],
): Promise<void> {
  const copies = await new ChannelsStorage(db).sharedMediaDirs(
    connectionId,
    // One message's folders end the same way.
    [...new Set(dirs.map((dir) => dir.split("/").slice(3).join("/")))],
  );
  for (const { organizationId, path } of copies) {
    await removeMediaDirs(channelOrgFs(db, organizationId), [path]);
    await notifyChange(organizationId);
  }
}

/** Removes every copy a connection's turns made: its organization deleted
 *  it, and nothing else knows them. */
export async function removeConnectionMedia(
  fs: OrgFs,
  organizationId: string,
  connectionId: string,
): Promise<void> {
  await removeMediaDirs(fs, [`channels/shared/${connectionId}`]);
  await notifyChange(organizationId);
}
