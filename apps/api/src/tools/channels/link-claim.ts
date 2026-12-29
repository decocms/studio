/**
 * A person Studio made a user and an organization for, from the WhatsApp
 * number they wrote from, has no login of their own. So a link to connect or
 * approve something of that organization, sent to their direct chat with the
 * deployment's number, carries a claim: one tap signs them in as that user
 * (`auth/channel-claim-sign-in.ts`).
 *
 * The claim is a login as the organization's owner, and the agent that
 * writes the message could approve its own request with one. It never sees
 * it: the claim goes to the worker beside the message (`WorkerActor.claim`),
 * and the worker adds it only to what the person gets, not to what it keeps
 * or answers.
 */

import type { StudioContext } from "@/core/studio-context";
import { dmSourceConnectionId } from "@/tools/channel-accounts/dm-channel";
import { takesClaim } from "./connect-links";
import type { WorkerActor } from "./worker";

/** The account of a direct chat: the digits of `<digits>@s.whatsapp.net`. */
const accountOf = (conversationId: string) =>
  /^(\d+)@s\.whatsapp\.net$/.exec(conversationId)?.[1];

/**
 * The claim for the links in `text`, about to go to a conversation of the
 * connection `connectionId`, sent by the organization of `ctx`. Undefined
 * unless that is the direct chat of a person of that same organization who
 * still has no login, with the deployment's number, and a link needs one.
 * Ask for it last: a new claim ends the links that had the one before. Never
 * throws: without a claim the link stops at the sign-in page.
 */
export async function linkClaimFor(
  ctx: StudioContext,
  to: { connectionId: string; conversationId: string },
  text: unknown,
): Promise<WorkerActor["claim"]> {
  const org = ctx.organization;
  const accountId = accountOf(to.conversationId);
  if (
    !org?.slug ||
    !accountId ||
    to.connectionId !== dmSourceConnectionId() ||
    typeof text !== "string"
  ) {
    return undefined;
  }
  try {
    if (!takesClaim(text, ctx.baseUrl, org.slug)) return undefined;
    const id = await ctx.storage.channelAccounts.linkClaim({
      channel: "whatsapp",
      accountId,
      organizationId: org.id,
      accountName: `+${accountId}`,
      // Where `/connect-channel/<org>/<claim>` ends; no link here goes there.
      returnUrl: new URL(`/${org.slug}`, ctx.baseUrl).href,
    });
    return id ? { org: org.slug, id } : undefined;
  } catch (err) {
    console.error(
      `[channels] a link sent to a person of organization ${org.id} doesn't sign them in`,
      err instanceof Error ? err.message : String(err),
    );
    return undefined;
  }
}
