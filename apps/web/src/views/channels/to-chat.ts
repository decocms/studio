/**
 * CHANNELS_MESSAGE_LIST rows as the skins' `ChatMessage`. All the knowledge
 * of the row's fields lives here (skill `channel-skins`: an adapter per data
 * source); the skins never see a row.
 *
 * What Studio keeps of a message is what the ingestion route accepts: no
 * reactions, attachments as `{ name, type, size, url }` (or what a worker's
 * mirror wrote), whether it was withheld as sensitive, and nothing that says
 * which side is ours, so every message sits on the others' side. An author's
 * picture is a file of the org (`author_avatar_path`), when one is stored, and
 * so is an attachment that carries a `path` instead of a `url`. A
 * message that came with no content at all still says what it was: a group
 * event as the channel's own notice, anything else by its kind.
 */
import type { StudioToolIO } from "@decocms/shared/tools/tool-io";
import type {
  ChatIssue,
  ChatMedia,
  ChatMessage,
} from "@/components/channel-skins/index.tsx";
import type { TFunction, TranslationKey } from "@/i18n/use-t.ts";

export type MessageRow =
  StudioToolIO["CHANNELS_MESSAGE_LIST"]["output"]["messages"][number];

/** A WhatsApp id that is a phone: "5511…", "5511…@s.whatsapp.net", "5511…@c.us". */
const PHONE = /^\+?(\d{8,15})(@s\.whatsapp\.net|@c\.us)?$/;

const phoneOf = (id: string | null) => {
  const m = id ? PHONE.exec(id) : null;
  return m ? `+${m[1]}` : null;
};

/** A kind a worker names ("sticker", "image/webp", "ptt") → the media it is. */
const mediaKind = (type: string): ChatMedia["kind"] | null =>
  /sticker/.test(type)
    ? "sticker"
    : /image/.test(type)
      ? "image"
      : /video/.test(type)
        ? "video"
        : /audio|voice|ptt/.test(type)
          ? "audio"
          : /file|document/.test(type)
            ? "file"
            : null;

const MEDIA_LABEL: Record<ChatMedia["kind"], TranslationKey> = {
  image: "channelSkins.media.image",
  video: "channelSkins.media.video",
  audio: "channelSkins.media.audio",
  sticker: "channelSkins.media.sticker",
  file: "channelSkins.media.file",
};

/**
 * An attachment as a worker sent it → one media, told by its kind or mime
 * type. `fileUrl` turns the `path` of a file kept in the org's files into an
 * address the browser can load; without it such a file shows as its name.
 */
export function toMedia(
  value: unknown,
  fileUrl?: (path: string) => string,
): ChatMedia[] {
  const list = Array.isArray(value) ? value : value ? [value] : [];
  return list.map((a) => {
    const x = (a ?? {}) as Record<string, unknown>;
    const str = (...keys: string[]) =>
      keys.map((k) => x[k]).find((v) => typeof v === "string") as
        | string
        | undefined;
    const num = (...keys: string[]) =>
      keys.map((k) => x[k]).find((v) => typeof v === "number") as
        | number
        | undefined;
    const type = `${str("kind", "type") ?? ""} ${str("mimetype", "content_type", "mime") ?? ""}`;
    // Only what Studio stored; a `path` a source sent names no file here.
    const path = str("path")?.startsWith("channels/media/")
      ? str("path")
      : undefined;
    return {
      kind: mediaKind(type) ?? "file",
      url: str("url") ?? (path && fileUrl ? fileUrl(path) : null),
      name: str("name", "file_name", "filename") ?? null,
      bytes: num("size", "bytes") ?? null,
      durationS: num("duration_s") ?? null,
    };
  });
}

/** Jira's status categories → the card's badge colour. */
const STAGES: Record<string, NonNullable<ChatIssue["stage"]>> = {
  new: "todo",
  indeterminate: "doing",
  done: "done",
};

export const issueStage = (
  category: string | null | undefined,
): ChatIssue["stage"] =>
  category && Object.hasOwn(STAGES, category) ? STAGES[category] : null;

/**
 * An issue's root message → its card and its description. The text starts
 * with `**KEY** summary` (`jira/channel-mapper.ts`); the rest, after a blank
 * line, is the description. `photoOf` finds the assignee's picture among the
 * loaded authors: the card has no join of its own.
 */
function toIssue(
  issue: NonNullable<MessageRow["issue"]>,
  text: string | null,
  photoOf: (id: string) => string | undefined,
): { card: ChatIssue; description: string | null } {
  const [head = "", ...rest] = (text ?? "").split("\n\n");
  const prefix = `**${issue.key}**`;
  const summary = head.startsWith(prefix)
    ? head.slice(prefix.length).trim()
    : head.trim();
  const description = rest.join("\n\n").trim();
  const photo = issue.assignee ? photoOf(issue.assignee.id) : undefined;
  return {
    card: {
      key: issue.key,
      url: issue.url,
      summary,
      status: issue.status,
      stage: issueStage(issue.status_category),
      assignee: issue.assignee
        ? {
            id: issue.assignee.id,
            name: issue.assignee.name,
            ...(photo ? { photo } : {}),
          }
        : null,
      type: issue.issue_type,
      priority: issue.priority,
    },
    description: description || null,
  };
}

/** Where the browser loads a file of the org's `home` volume from. */
export const homeFileUrl = (orgSlug: string, path: string) =>
  `/api/${encodeURIComponent(orgSlug)}/fs/home/read?path=${encodeURIComponent(path)}`;

/**
 * `rows` newest first, as the tool returns them → oldest first, as a
 * conversation reads. `fileUrl` turns the path of a file of the org (an
 * author's picture, an attachment) into an address the browser can load;
 * without it nobody has a picture and such an attachment shows as its name.
 */
export function toChat(
  rows: MessageRow[],
  t: TFunction,
  fileUrl?: (path: string) => string,
): ChatMessage[] {
  const byId = new Map(rows.map((m) => [m.id, m] as const));
  const nameOf = (m: MessageRow) =>
    m.author_name ?? phoneOf(m.author_id) ?? m.author_id;
  const photoOf = (m: MessageRow) =>
    fileUrl && m.author_avatar_path
      ? fileUrl(m.author_avatar_path)
      : (m.author_avatar_url ?? undefined);
  const photos = new Map<string, string>();
  for (const m of rows) {
    const photo = photoOf(m);
    if (m.author_id && photo) photos.set(m.author_id, photo);
  }
  return [...rows].reverse().map((m) => {
    // The message a reply points to, when it is among the ones loaded.
    const quoted = m.reply_to ? byId.get(m.reply_to) : undefined;
    const who = m.author_id ?? m.author_name;
    const phone = phoneOf(m.author_id);
    const media = toMedia(m.attachments, fileUrl);
    const text = m.text ?? m.derived_text;
    // Nothing to draw: without a word in its place the skin shows an empty bubble.
    const empty = !text && media.length === 0 && !m.withheld && !m.deleted_at;
    if (empty && m.kind === "system") {
      // The source sends no more than who caused it; an id alone names no one.
      const name = m.author_name ?? phone;
      return {
        id: m.id,
        ts: m.ts,
        author: null,
        system: name
          ? t("channelSkins.groupEventBy", { name })
          : t("channelSkins.groupEvent"),
      };
    }
    const kind = mediaKind(m.kind ?? "");
    const issue =
      m.issue && !m.withheld && !m.deleted_at
        ? toIssue(m.issue, text, (id) => photos.get(id))
        : null;
    return {
      id: m.id,
      ts: m.ts,
      author: who
        ? {
            id: who,
            name: nameOf(m),
            // Only when stored: without one the skin draws the initials. A
            // connection added with a key sends the address itself.
            ...(photoOf(m) ? { photo: photoOf(m) } : {}),
            // Beside a name, the number it came from (WhatsApp shows it).
            handle: m.author_name && phone ? phone : null,
            // deco.chat says who posted a line: a bot, or a person's agent.
            ...(m.kind === "bot" ? { bot: true } : {}),
            ...(m.kind === "agent" ? { agent: true } : {}),
          }
        : null,
      // A voice note's transcript is its text; beside a caption it goes under it.
      text: issue ? issue.description : text,
      note: m.text ? m.derived_text : null,
      placeholder: empty
        ? t(kind ? MEDIA_LABEL[kind] : "channelSkins.unsupported")
        : null,
      // Sensitive at the source: the skin says so where the content would be.
      withheld: m.withheld,
      deleted: !!m.deleted_at,
      edited: !!m.edited_at,
      reply: quoted
        ? {
            author: nameOf(quoted),
            text: quoted.text ?? quoted.derived_text,
            ...(quoted.kind === "agent" ? { agent: true } : {}),
          }
        : null,
      media,
      offsetMs: m.offset_ms,
      issue: issue?.card ?? null,
      change: m.kind === "event",
    };
  });
}
