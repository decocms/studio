/**
 * A founder approves Dex's permission request from WhatsApp with one tap.
 *
 * Dex sends the request's link in the founder's direct chat with the
 * deployment's number, ending with the choices `GRANT_APPROVE` and
 * `GRANT_DENY` (`[opção]` lines, which the number shows as reply buttons). A
 * tap comes back as a message whose text is the choice and which quotes
 * Dex's message (`reply_to`), and the number's copy of Dex's message holds
 * the link. When the batch holding the tap is offered to the triggers
 * (`offerIngestedMessages`), before any turn reads it, the request is
 * decided here, in code, only when all of this holds:
 *
 * - the message came in on the deployment's number's own connection
 *   (`dmSourceConnectionId`), never a virtual one: only the channels worker
 *   writes there, and it takes the sender from Meta's signed webhook;
 * - its conversation is a direct chat, `<phone>@s.whatsapp.net`, which the
 *   worker names after the sender: a group (`@g.us`) never decides;
 * - the worker marked it addressed to the number, which it never does for
 *   what the number itself sent (through a share key, Dex's own, or from
 *   the number's phone), and it has an author;
 * - its text is one of the two choices, and it quotes a message the number
 *   sent in that same chat that offered that choice. To approve, that
 *   message also has `TAP_CONSENT`, the fixed sentence that says what is
 *   granted, on a line of its own;
 * - the phone is a channel account (`channel_accounts`) whose org holds the
 *   number's direct chats as a virtual connection, and whose user is an
 *   owner or admin there (who may approve any role_grant: `mayApprove`);
 * - every permission-request link in the quoted message is the page of one
 *   same request, on this Studio (`baseUrl`) and in that org, with nothing
 *   added but the channel claim the worker may put on it (`?claim=`);
 * - the request is in that org, pending, a role_grant, and Dex asked for it;
 * - it asks only for Studio tools in `TAP_PERMISSIONS`. The founder reads
 *   Dex's words, not the permissions, and the grant is permanent, so any
 *   other request is approved or denied on its page, which lists them.
 *
 * The worker can send two copies of a tap, one without `reply_to`: what a
 * copy lacks is read from the stored message (see also `addressedBy` in
 * `storage/channels.ts`, which offers a tap again once its quote arrives).
 * Dex's message is stored when it is sent (`channels/sent-grant-message.ts`):
 * the hub's copy comes a minute or more later, after most taps.
 *
 * What the message says only picks a request; who may decide comes from the
 * verified phone and the org. Anything else decides nothing and the message
 * reaches Dex as any other. A request already decided stays as it is.
 */

import { hasAdminRole } from "@decocms/shared/auth/roles";
import type { Kysely } from "kysely";
import { dexUserId } from "@/auth/bot-role";
import { ChannelAccountStorage } from "@/storage/channel-accounts";
import type { InsertedMessage } from "@/storage/channels";
import { PermissionRequestStorage } from "@/storage/permission-requests";
import type { Database } from "@/storage/types";
import {
  dmSourceConnectionId,
  GRANT_APPROVE,
  GRANT_DENY,
  TAP_CONSENT,
  TAP_PERMISSIONS,
} from "@/tools/channel-accounts/dm-channel";
import { isOwnAuthor } from "@/tools/channels/virtual";
import { applyDecision, requestLink } from "./index";

const choice = (text: string) => text.normalize("NFC").trim().toLowerCase();

const spaced = (text: string) =>
  text.normalize("NFC").replace(/\s+/g, " ").trim();

const DECISIONS = new Map<string, "approve" | "deny">([
  [choice(GRANT_APPROVE), "approve"],
  [choice(GRANT_DENY), "deny"],
]);

/**
 * The one request the text links: null when it links none, several, or
 * anything that looks like a request's link but isn't exactly its page on
 * this Studio under one of the org's names (its slug or id), with at most
 * one `claim` parameter. The claim is not read: it decides nothing here.
 */
function linkedRequest(
  text: string,
  baseUrl: string,
  orgNames: string[],
): string | null {
  const ids = new Set<string>();
  for (const word of text.split(/\s+/)) {
    if (!/permission-request|prq_/i.test(word)) continue;
    // Punctuation around a link isn't part of it.
    const link = word.replace(/^[<("'*]+|[>)"'*.,;:!?]+$/g, "");
    if (!URL.canParse(link)) return null;
    const url = new URL(link);
    if (/^\?claim=[^&]+$/.test(url.search)) url.search = "";
    const id = url.pathname.split("/").pop() ?? "";
    if (
      !id.startsWith("prq_") ||
      !orgNames.some(
        (org) => new URL(requestLink(baseUrl, org, id)).href === url.href,
      )
    ) {
      return null;
    }
    ids.add(id);
  }
  const [id] = ids;
  return ids.size === 1 && id ? id : null;
}

/** Whether a tap may decide it: only `self` tools in `TAP_PERMISSIONS`. */
function tapMayDecide(permissions: Record<string, string[]>): boolean {
  const { self, ...others } = permissions;
  return (
    !!self?.length &&
    Object.keys(others).length === 0 &&
    self.every((tool) => TAP_PERMISSIONS.includes(tool))
  );
}

/** A direct chat with a phone, as the WhatsApp worker names it. */
const DIRECT_CHAT = /^(\d+)@s\.whatsapp\.net$/;

/** What a tap came to: `decided`, or why nothing was. */
export type GrantTapOutcome =
  | { decided: "approve" | "deny"; requestId: string }
  | { skipped: string };

/**
 * Decide the permission requests these messages tap (see above). Never
 * throws: a failure is logged, and the messages go on as any other.
 */
export async function decideGrantTaps(
  db: Kysely<Database>,
  messages: InsertedMessage[],
  /** Studio's own URL, which its links start with. Unset, nothing is
   *  decided. */
  baseUrl: string | undefined,
): Promise<GrantTapOutcome[]> {
  const source = dmSourceConnectionId();
  const outcomes: GrantTapOutcome[] = [];
  for (const m of messages) {
    const decision = m.text ? DECISIONS.get(choice(m.text)) : undefined;
    // Not a tap: nothing to say about it.
    if (!decision || !source || m.connectionId !== source) continue;
    let outcome: GrantTapOutcome;
    try {
      outcome = await decideOne(db, source, m, decision, baseUrl);
    } catch (err) {
      console.error("[permission-requests] a tap in WhatsApp failed", err);
      outcome = { skipped: "failed" };
    }
    console.info(
      JSON.stringify({
        event: "permission_request_tap",
        message_id: m.externalId,
        ...outcome,
      }),
    );
    outcomes.push(outcome);
  }
  return outcomes;
}

async function decideOne(
  db: Kysely<Database>,
  sourceId: string,
  m: InsertedMessage,
  decision: "approve" | "deny",
  baseUrl: string | undefined,
): Promise<GrantTapOutcome> {
  if (!baseUrl || !URL.canParse(baseUrl)) return { skipped: "no_base_url" };
  const phone = DIRECT_CHAT.exec(m.conversationId)?.[1];
  if (!phone) return { skipped: "not_direct" };
  // What this copy lacks, another may have stored; what it says stands.
  const stored =
    m.authorId && m.replyTo
      ? undefined
      : await db
          .selectFrom("channels.messages")
          .select(["author_id", "reply_to"])
          .where("connection_id", "=", sourceId)
          .where("conversation_id", "=", m.conversationId)
          .where("external_id", "=", m.externalId)
          .where("deleted_at", "is", null)
          .executeTakeFirst();
  const authorId = m.authorId ?? stored?.author_id;
  const replyTo = m.replyTo ?? stored?.reply_to;
  if (m.gone || !authorId || !replyTo) return { skipped: "not_a_tap" };
  if (m.addressedConnectionId !== sourceId) {
    return { skipped: "not_addressed" };
  }

  const source = await db
    .selectFrom("channels.connections")
    .select(["organization_id", "external_id"])
    .where("id", "=", sourceId)
    .where("virtual_origin_id", "is", null)
    .executeTakeFirst();
  if (!source) return { skipped: "no_source" };
  // The number's own send, through a share key or Dex: not the founder.
  if (isOwnAuthor("whatsapp", source.external_id, authorId)) {
    return { skipped: "own_message" };
  }

  // What the tap quotes: the number's message in this chat (no author).
  const quoted = await db
    .selectFrom("channels.messages")
    .select(["text", "author_id"])
    .where("connection_id", "=", sourceId)
    .where("organization_id", "=", source.organization_id)
    .where("conversation_id", "=", m.conversationId)
    .where("external_id", "=", replyTo)
    .where("deleted_at", "is", null)
    .executeTakeFirst();
  if (!quoted?.text || quoted.author_id !== null) {
    return { skipped: "quoted_not_found" };
  }
  // The number keeps a message's choices as numbered lines.
  const offered = quoted.text.split("\n").some((line) => {
    const option = /^\s*\d+\.\s+(.+)$/.exec(line)?.[1];
    return !!option && DECISIONS.get(choice(option)) === decision;
  });
  if (!offered) return { skipped: "choice_not_offered" };
  if (
    decision === "approve" &&
    !quoted.text.split("\n").some((line) => spaced(line) === TAP_CONSENT)
  ) {
    return { skipped: "consent_not_shown" };
  }

  const account = await new ChannelAccountStorage(db).get({
    channel: "whatsapp",
    accountId: phone,
  });
  if (!account) return { skipped: "no_account" };
  const organizationId = account.organizationId;
  // The org holds this number's direct chats as a channel.
  const shared = await db
    .selectFrom("channels.connections")
    .select("id")
    .where("organization_id", "=", organizationId)
    .where("virtual_origin_id", "=", sourceId)
    .executeTakeFirst();
  if (!shared) return { skipped: "not_shared" };

  const org = await db
    .selectFrom("organization")
    .select("slug")
    .where("id", "=", organizationId)
    .executeTakeFirst();
  const requestId = linkedRequest(quoted.text, baseUrl, [
    organizationId,
    ...(org?.slug ? [org.slug] : []),
  ]);
  if (!requestId) return { skipped: "no_single_request" };

  const storage = new PermissionRequestStorage(db);
  if (
    !hasAdminRole(
      (await storage.memberRole(organizationId, account.userId)) ?? undefined,
    )
  ) {
    return { skipped: "not_admin" };
  }
  const dexId = await dexUserId(db);
  const request = await storage.get(organizationId, requestId);
  if (!request || !dexId) return { skipped: "no_request" };
  if (request.status !== "pending") return { skipped: "not_pending" };
  if (
    request.kind !== "role_grant" ||
    request.requester.id !== dexId ||
    request.requester.id === account.userId
  ) {
    return { skipped: "not_dex_role_grant" };
  }
  if (!tapMayDecide(request.permissions as Record<string, string[]>)) {
    return { skipped: "needs_browser" };
  }
  await applyDecision(
    { storage },
    {
      organizationId,
      request,
      decision,
      decidedBy: account.userId,
      via: "whatsapp",
    },
  );
  return { decided: decision, requestId };
}
