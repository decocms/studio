/**
 * What a conversation is called and pictured as when its source gave it no
 * title. A 1:1 conversation (a Google Chat DM, a WhatsApp direct, a Slack IM,
 * a Discord DM, a Teams 1:1) is named after the other person in it and takes
 * their picture; any other untitled conversation joins the names of the
 * people in it. The stored title is never changed: this is computed at read.
 *
 * The people come from the conversation's own messages (their authors and
 * person rows), since that is what Studio holds. The connection's own account
 * is left out of them, found by, in order:
 * - its id at the source (`users/<id>` on gchat is the account `<id>`), its
 *   email, or its name as the connection carries it;
 * - failing those, the one author found in more of the connection's 1:1
 *   conversations than anyone else (an account is in all of its own).
 */

import type { ChannelParticipant, ChannelsStorage } from "@/storage/channels";

/** Conversation kinds that are one person talking to the account. */
const DIRECT_KINDS: ReadonlySet<string> = new Set([
  "direct_message", // gchat
  "direct", // whatsapp
  "im", // slack
  "oneOnOne", // teams
  "channel:1", // discord DM
  "dm",
]);

/** How many group members a joined title names before it counts the rest. */
const JOINED_NAMES = 3;

/** Someone who wrote in a conversation, as Studio holds them. */
export type Participant = ChannelParticipant;

/** The account a connection ingests as. */
export interface ConnectionAccount {
  externalId: string;
  name: string | null;
}

export interface ConversationDisplay {
  title: string;
  /** The other person's picture, for a 1:1 conversation that has one. */
  avatar: { path: string; messageId: string } | null;
}

export const isDirect = (kind: string | null) =>
  kind !== null && DIRECT_KINDS.has(kind);

/** A title the source really gave: not empty, and not just the id again. */
function storedTitle(conversation: {
  id: string;
  title: string | null;
}): string | null {
  const title = conversation.title?.trim();
  return title && title !== conversation.id ? title : null;
}

/** Whether Studio computes anything for this conversation. */
export const needsDisplay = (conversation: {
  id: string;
  kind: string;
  title: string | null;
}) => isDirect(conversation.kind) || storedTitle(conversation) === null;

const norm = (s: string | null | undefined) =>
  s?.trim().toLocaleLowerCase() ?? "";

const digits = (s: string | null | undefined) => s?.replace(/\D/g, "") ?? "";

/** The phone a WhatsApp direct is with, from its id (`<number>@s.whatsapp.net`). */
export function phoneOf(conversationId: string): string | null {
  const match = /^(\d{6,})@s\.whatsapp\.net$/.exec(conversationId);
  return match?.[1] ?? null;
}

/** Whether this author is the connection's own account, by what it names. */
export function isOwnAccount(
  account: ConnectionAccount,
  person: Pick<Participant, "id" | "name" | "email">,
): boolean {
  const ext = account.externalId.trim();
  if (ext) {
    if (
      person.id === ext ||
      person.id.endsWith(`/${ext}`) ||
      person.id.endsWith(`:${ext}`) ||
      norm(person.email) === norm(ext)
    ) {
      return true;
    }
  }
  return !!norm(account.name) && norm(person.name) === norm(account.name);
}

/**
 * The connection's own account among the authors of its 1:1 conversations:
 * the ones its id, email or name names; failing those, the one author in
 * more of them than anyone else, when that is at least two.
 */
export function ownAuthors(
  account: ConnectionAccount,
  directs: Participant[][],
): Set<string> {
  const named = new Set(
    directs.flat().flatMap((p) => (isOwnAccount(account, p) ? [p.id] : [])),
  );
  if (named.size > 0) return named;
  const seenIn = new Map<string, number>();
  for (const people of directs) {
    for (const id of new Set(people.map((p) => p.id))) {
      seenIn.set(id, (seenIn.get(id) ?? 0) + 1);
    }
  }
  const [first, second] = [...seenIn].sort((a, b) => b[1] - a[1]);
  return first && first[1] >= 2 && (!second || second[1] < first[1])
    ? new Set([first[0]])
    : new Set();
}

/** What a person is called: their name, else their email, else their phone. */
function nameOf(person: Participant): string | null {
  const phone = digits(person.phone);
  return (
    person.name?.trim() || person.email?.trim() || (phone ? `+${phone}` : null)
  );
}

/** "Ana, Bruno, Carla +2": the most active first. */
export function joinNames(people: Participant[]): string | null {
  const names = [
    ...new Set(
      [...people]
        .sort((a, b) => b.messages - a.messages || a.id.localeCompare(b.id))
        .flatMap((p) => nameOf(p) ?? []),
    ),
  ];
  if (names.length === 0) return null;
  const shown = names.slice(0, JOINED_NAMES).join(", ");
  const rest = names.length - JOINED_NAMES;
  return rest > 0 ? `${shown} +${rest}` : shown;
}

/**
 * The title and picture to show for a conversation. `participants` are its
 * authors; `own` the ones that are the connection's account.
 */
export function conversationDisplay(
  conversation: { id: string; kind: string; title: string | null },
  participants: Participant[],
  own: ReadonlySet<string>,
): ConversationDisplay {
  const title = storedTitle(conversation);
  const others = participants.filter((p) => !own.has(p.id));
  const phone = phoneOf(conversation.id);
  if (isDirect(conversation.kind)) {
    const other =
      (phone && others.find((p) => digits(p.phone) === phone)) ||
      (others.length === 1 ? others[0] : undefined);
    if (other) {
      return {
        title: title ?? nameOf(other) ?? phoneTitle(phone, conversation.id),
        avatar: other.avatarPath
          ? { path: other.avatarPath, messageId: other.lastMessageId }
          : null,
      };
    }
  }
  return {
    title: title ?? joinNames(others) ?? phoneTitle(phone, conversation.id),
    avatar: null,
  };
}

const phoneTitle = (phone: string | null, id: string) =>
  phone ? `+${phone}` : id;

/** A conversation to display, under the connection its rows are stored in. */
export interface DisplayTarget {
  connectionId: string;
  id: string;
  kind: string;
  title: string | null;
}

/**
 * How each of a page of conversations displays, in the page's order. The
 * people come from `organizationId`'s rows (two queries for the page, none
 * when every conversation on it is a titled group or space).
 */
export async function displaysOf(
  storage: Pick<
    ChannelsStorage,
    "conversationParticipants" | "connectionAccounts"
  >,
  organizationId: string,
  conversations: DisplayTarget[],
): Promise<ConversationDisplay[]> {
  const key = (c: DisplayTarget) => `${c.connectionId}\u0000${c.id}`;
  const targets = conversations.filter(needsDisplay);
  if (targets.length === 0) {
    return conversations.map((c) => ({
      title: storedTitle(c) ?? c.id,
      avatar: null,
    }));
  }
  const directs = targets.filter((c) => isDirect(c.kind));
  const [participants, accounts] = await Promise.all([
    storage.conversationParticipants(
      organizationId,
      targets.map((c) => ({
        connectionId: c.connectionId,
        conversationId: c.id,
      })),
    ),
    storage.connectionAccounts(organizationId, [
      ...new Set(directs.map((c) => c.connectionId)),
    ]),
  ]);
  const peopleOf = (c: DisplayTarget) => participants.get(key(c)) ?? [];
  const own = new Map<string, Set<string>>();
  for (const connectionId of new Set(targets.map((c) => c.connectionId))) {
    const account = accounts.get(connectionId);
    own.set(
      connectionId,
      ownAuthors(
        account ?? { externalId: "", name: null },
        directs.filter((c) => c.connectionId === connectionId).map(peopleOf),
      ),
    );
  }
  return conversations.map((c) =>
    needsDisplay(c)
      ? conversationDisplay(
          c,
          peopleOf(c),
          own.get(c.connectionId) ?? new Set(),
        )
      : { title: storedTitle(c) ?? c.id, avatar: null },
  );
}
