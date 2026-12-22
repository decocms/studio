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
 *   sent in that same chat that offered that choice and links exactly one
 *   request;
 * - the phone is a channel account (`channel_accounts`) whose org holds the
 *   number's direct chats as a virtual connection, and whose user is an
 *   owner or admin there (who may approve any role_grant: `mayApprove`);
 * - the request is in that org, pending, a role_grant, and Dex asked for it;
 * - it names tools, not a whole connection (`whole_connections`).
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
} from "@/tools/channel-accounts/dm-channel";
import { isOwnAuthor } from "@/tools/channels/virtual";
import { applyDecision } from "./index";

const choice = (text: string) => text.normalize("NFC").trim().toLowerCase();

const DECISIONS = new Map<string, "approve" | "deny">([
  [choice(GRANT_APPROVE), "approve"],
  [choice(GRANT_DENY), "deny"],
]);

/** A request's page in Studio: `/permission-request/<org>/<id>`. */
const REQUEST_LINK = /\/permission-request\/[^/\s]+\/(prq_[\w-]+)/g;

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
): Promise<GrantTapOutcome[]> {
  const source = dmSourceConnectionId();
  const outcomes: GrantTapOutcome[] = [];
  for (const m of messages) {
    const decision = m.text ? DECISIONS.get(choice(m.text)) : undefined;
    // Not a tap: nothing to say about it.
    if (!decision || !source || m.connectionId !== source) continue;
    let outcome: GrantTapOutcome;
    try {
      outcome = await decideOne(db, source, m, decision);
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
): Promise<GrantTapOutcome> {
  const phone = DIRECT_CHAT.exec(m.conversationId)?.[1];
  if (!phone) return { skipped: "not_direct" };
  if (m.gone || !m.authorId || !m.replyTo) return { skipped: "not_a_tap" };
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
  if (isOwnAuthor("whatsapp", source.external_id, m.authorId)) {
    return { skipped: "own_message" };
  }

  // What the tap quotes: the number's message in this chat (no author).
  const quoted = await db
    .selectFrom("channels.messages")
    .select(["text", "author_id"])
    .where("connection_id", "=", sourceId)
    .where("organization_id", "=", source.organization_id)
    .where("conversation_id", "=", m.conversationId)
    .where("external_id", "=", m.replyTo)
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
  const ids = new Set(
    [...quoted.text.matchAll(REQUEST_LINK)].map((match) => match[1]),
  );
  const [requestId] = ids;
  if (ids.size !== 1 || !requestId) return { skipped: "no_single_request" };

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
  // A whole connection (`["*"]`, every tool, those added later too) is
  // approved only on the request page, where the approver sees it listed.
  if (
    Object.values(request.permissions as Record<string, string[]>).some(
      (tools) => tools.includes("*"),
    )
  ) {
    return { skipped: "whole_connection" };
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
