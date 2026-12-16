/**
 * What a conversation is called and pictured as in the list and its header.
 * The server works it out (`display_title`, `display_avatar_*`): a DM without
 * a title is the other person, with their picture; a group without one, the
 * people in it.
 */
import type { Conversation } from "./sharing.tsx";
import { homeFileUrl } from "./to-chat.ts";

type Face = Pick<
  Conversation,
  | "id"
  | "title"
  | "display_title"
  | "display_avatar_path"
  | "display_avatar_url"
>;

/** Its name: what the server shows, else its title, else its id. */
export const conversationTitle = (
  conversation: Partial<Face> | undefined,
  fallback: string,
): string => conversation?.display_title || conversation?.title || fallback;

/** Its picture's address, when it has one (a DM's other person). */
export function conversationPhoto(
  conversation: Partial<Face> | undefined,
  orgSlug: string,
): string | undefined {
  if (conversation?.display_avatar_path) {
    return homeFileUrl(orgSlug, conversation.display_avatar_path);
  }
  return conversation?.display_avatar_url ?? undefined;
}
