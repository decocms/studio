/**
 * What a conversation-scoped run reaches in the org filesystem. The places
 * that hold one conversation's data (its channel media, its memory, a
 * thread's outputs and uploads) open only for the run's own conversations
 * and its own thread; a person's folder (`home/users/<id>/`), which spans
 * every chat of theirs, is closed. The rest of the filesystem is as the
 * key's permissions allow. A key with no `runScope` is not narrowed at all.
 */

import { conversationMemoryDir } from "@/channel-dispatch/conversation-card";
import { runScopeFromApiKey } from "@/core/run-scope";
import type { StudioContext } from "@/core/studio-context";
import { normalizeFsPath } from "@/file-storage/org-fs-path";
import {
  channelPathSegment,
  channelSourceSegment,
} from "@/tools/channels/channel-fs-path";

export interface RunFsScope {
  /** Folders of `home` the run reaches inside its per-conversation areas. */
  home: string[];
  /** The run's own thread: its folder in `outputs` and `uploads`. */
  threadId: string | null;
}

/** Folders of `home` that hold one conversation's or one person's data. */
const HOME_AREAS = ["users", "channels", "dex/conversations"];
/** Volumes whose top folders are thread ids. */
const THREAD_VOLUMES = new Set(["outputs", "uploads"]);

/**
 * One conversation's media folder, as `channelMediaDir` builds its messages'
 * folders. The path carries the connection's channel, not the connection, so
 * two connections of one channel that hold the same conversation share it.
 */
function mediaDir(source: string, conversationId: string): string | null {
  const channel = channelSourceSegment(source);
  const conversation = channelPathSegment(conversationId);
  return channel && conversation
    ? `channels/media/${channel}/${conversation}`
    : null;
}

/** The scope's folders, from its conversations and the channel of each one's connection. */
export function runFsScope(
  conversations: { connectionId: string; conversationId: string }[],
  sources: ReadonlyMap<string, string>,
  threadId: string | null,
): RunFsScope {
  const home = new Set<string>();
  for (const { connectionId, conversationId } of conversations) {
    const source = sources.get(connectionId);
    const media = source ? mediaDir(source, conversationId) : null;
    if (media) home.add(media);
    home.add(conversationMemoryDir(connectionId, conversationId));
  }
  return { home: [...home], threadId };
}

/**
 * The caller's scope, or null when its key carries none. A scope Studio did
 * not sign, or one of another org, still narrows: to no conversation.
 * Conversations a scope names only by label are not resolved here, so they
 * open no folder.
 */
export async function runFsScopeOf(
  ctx: StudioContext,
): Promise<RunFsScope | null> {
  const scope = runScopeFromApiKey(
    ctx.auth?.apiKey?.metadata,
    ctx.organization?.id,
  );
  if (!scope) return null;
  const threadId = ctx.auth?.boundThreadId ?? null;
  if (scope.conversations.length === 0 || !ctx.organization) {
    return { home: [], threadId };
  }
  const orgId = ctx.organization.id;
  const ids = [...new Set(scope.conversations.map((c) => c.connectionId))];
  const sources = await Promise.all(
    ids.map(async (id) => {
      const target = await ctx.storage.channels.actionTarget(orgId, id);
      return [id, target?.source] as const;
    }),
  );
  return runFsScope(
    scope.conversations,
    new Map(sources.filter((s): s is [string, string] => s[1] !== undefined)),
    threadId,
  );
}

/** `raw` as the filesystem may end up reading it: decoded until it stops changing. */
function fsPath(raw: string): string {
  let path = normalizeFsPath(raw);
  for (let i = 0; i < 4; i++) {
    const next = normalizeFsPath(path);
    if (next === path) break;
    path = next;
  }
  return path;
}

const within = (path: string, dir: string) =>
  dir === "" || path === dir || path.startsWith(`${dir}/`);

function rulesFor(
  scope: RunFsScope,
  volume: string,
): { areas: string[]; roots: string[] } | null {
  if (volume === "home") return { areas: HOME_AREAS, roots: scope.home };
  if (THREAD_VOLUMES.has(volume)) {
    return { areas: [""], roots: scope.threadId ? [scope.threadId] : [] };
  }
  return null;
}

/** Whether a scoped caller sees `path`: listed, stat'ed, read. */
export function runFsCanRead(
  scope: RunFsScope | null,
  volume: string,
  path: string,
): boolean {
  const rules = scope && rulesFor(scope, volume);
  if (!rules) return true;
  const p = fsPath(path);
  if (!rules.areas.some((area) => within(p, area))) return true;
  // A folder on the way to one of its own is seen; its other children are not.
  return rules.roots.some((root) => within(p, root) || within(root, p));
}

/**
 * Whether a scoped caller may write, delete or move `path`: inside one of its
 * own folders, or anywhere that holds no per-conversation folder at or below
 * it, so a delete or move of a parent can't take other conversations along.
 */
export function runFsCanWrite(
  scope: RunFsScope | null,
  volume: string,
  path: string,
): boolean {
  const rules = scope && rulesFor(scope, volume);
  if (!rules) return true;
  const p = fsPath(path);
  if (rules.roots.some((root) => within(p, root))) return true;
  return !rules.areas.some((area) => within(p, area) || within(area, p));
}
