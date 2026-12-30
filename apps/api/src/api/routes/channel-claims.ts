/**
 * A connect link's claim that hands over the org Studio provisioned for a
 * channel account (`/api/_me/channel-claims/:id`), for the signed-in person
 * who opened it, member of that org or not. On a connect-app or
 * connect-repo link this is the second choice: the first signs in as the
 * account's provisional user (`/:id/sign-in` says whether the link can;
 * `auth/channel-claim-sign-in.ts` does it).
 *
 * The person sees what the link does, asks for a code, and types the code
 * Studio sent to the account's direct chat. Only then is the claim spent and
 * the org handed over, in one transaction with the code's use. The link
 * alone moves nothing: a person who opens someone else's link has no code,
 * and a person tricked into opening an attacker's link must still type a
 * code that reached the attacker's phone.
 */

import { Hono, type Context } from "hono";
import { z } from "zod";
import { isOrgArchived } from "@decocms/shared/organization/org-archived";
import { ForbiddenError } from "@/core/access-control";
import type { StudioContext } from "@/core/studio-context";
import { reissueSelfConnection } from "@/auth/org";
import {
  ChannelTakeoverBlockedError,
  isProvisionalUserId,
} from "@/storage/channel-account-takeover";
import { TAKEOVER_CODE_MAX_ATTEMPTS } from "@/storage/channel-account-codes";
import {
  signsIn,
  type ChannelAccountClaim,
  ChannelClaimNotProvisionalError,
} from "@/storage/channel-accounts";
import { checkClaimant, USED } from "@/tools/channel-accounts";
import {
  hashTakeoverCode,
  isTakeoverCodeShape,
  maskedAccount,
  newTakeoverCode,
  takeoverCodeMatches,
  takeoverCodeMessage,
  takeoverCodeSender,
} from "@/tools/channel-accounts/takeover-code";

type Env = { Variables: { studioContext: StudioContext } };

const orgSchema = z.string().trim().min(1).max(200);
const codeBodySchema = z.object({ org: orgSchema });
const acceptBodySchema = z.object({
  org: orgSchema,
  code: z.string().trim().refine(isTakeoverCodeShape),
});

const NOT_HANDED_OVER = new ChannelClaimNotProvisionalError().message;
const NO_DELIVERY =
  "Studio can't send a code to this account, so this link can't hand the organization over. Ask for help in the chat.";

interface Prepared {
  ctx: StudioContext;
  userId: string;
  email: string;
  org: { id: string; slug: string; name: string };
  claim: ChannelAccountClaim;
}

type Refusal = { status: 400 | 401 | 403 | 409 | 415; error: string };

/**
 * Who asks, for which org and claim: the person in their own browser
 * session (no key, no impersonation), an org that isn't archived, and a
 * claim of that org that can still be spent. A write also needs a JSON body
 * from this origin, which a cross-site form or link can't send.
 */
async function prepare(
  c: Context<Env>,
  orgSlug: string | undefined,
  write: boolean,
): Promise<Prepared | Refusal> {
  const ctx = c.get("studioContext");
  const user = ctx.auth.user;
  if (!user?.id) return { status: 401, error: "Unauthorized" };
  if (ctx.auth.method !== "session") {
    return { status: 403, error: "Open the link signed in to Studio." };
  }
  if (ctx.auth.impersonatedBy) {
    return {
      status: 403,
      error: "An impersonated session can't take over an organization.",
    };
  }
  // Signed in from a connect link: a channel account's placeholder, not a
  // person who can own another account's org.
  if (await isProvisionalUserId(ctx.db, user.id)) {
    return {
      status: 403,
      error: "Sign in with your own Studio account to take this over.",
    };
  }
  if (write) {
    const mediaType = c.req.header("content-type")?.split(";")[0]?.trim();
    if (mediaType?.toLowerCase() !== "application/json") {
      return { status: 415, error: "Content-Type must be application/json" };
    }
    const site = c.req.header("sec-fetch-site");
    if (site && site !== "same-origin") {
      return { status: 403, error: "Forbidden" };
    }
  }
  const found = await linkClaim(ctx, c.req.param("id"), orgSlug);
  if (isRefusal(found)) return found;
  return { ctx, userId: user.id, email: user.email ?? "", ...found };
}

/** The org a link names, not archived, and its claim that can be spent. */
async function linkClaim(
  ctx: StudioContext,
  claimId = "",
  orgSlug: string | undefined,
): Promise<Pick<Prepared, "org" | "claim"> | Refusal> {
  const slug = orgSchema.safeParse(orgSlug);
  if (!slug.success || claimId.length === 0 || claimId.length > 100) {
    return { status: 400, error: "Invalid request" };
  }
  const org = await ctx.db
    .selectFrom("organization")
    .select(["id", "slug", "name", "metadata"])
    .where("slug", "=", slug.data)
    .executeTakeFirst();
  if (!org) return { status: 409, error: USED };
  if (isOrgArchived(org)) {
    return { status: 409, error: "This organization is archived." };
  }
  // The claim must be of the org the link names.
  const claim = await ctx.storage.channelAccounts.getClaim(org.id, claimId);
  if (!claim) return { status: 409, error: USED };
  return { org: { id: org.id, slug: org.slug, name: org.name }, claim };
}

const isRefusal = <T extends object>(p: T | Refusal): p is Refusal =>
  "error" in p;

/** The claim's email binding, when the channel gave one (`checkClaimant`). */
async function claimantRefusal(p: Prepared): Promise<Refusal | null> {
  try {
    await checkClaimant(p.ctx.storage.channelAccounts, p.claim, p.userId);
  } catch (error) {
    if (error instanceof ForbiddenError) {
      return { status: 403, error: error.message };
    }
    throw error;
  }
  return null;
}

/** The claim hands over the org, and the person is one it may go to. */
async function requireHandover(p: Prepared): Promise<Refusal | null> {
  if (!(await p.ctx.storage.channelAccounts.handsOverOrg(p.claim, p.userId))) {
    return { status: 403, error: NOT_HANDED_OVER };
  }
  return claimantRefusal(p);
}

async function readBody(c: Context<Env>): Promise<unknown> {
  return c.req.json().catch(() => null);
}

export const createChannelClaimRoutes = () => {
  const app = new Hono<Env>();

  app.use("*", async (c, next) => {
    await next();
    c.header("Cache-Control", "private, no-store");
  });

  /**
   * `GET /:id/sign-in?org=<slug>&connection=<id>` Session or not: whether
   * following the link signs in as the provisional user holding the claim's
   * account (`signIn`; not when the caller is that user), that account,
   * masked, the org, and the connection the link is for, so the page shows
   * what the tap leads to. Changes nothing: chat apps fetch links for
   * previews.
   */
  app.get("/:id/sign-in", async (c) => {
    const ctx = c.get("studioContext");
    const found = await linkClaim(ctx, c.req.param("id"), c.req.query("org"));
    if (isRefusal(found)) return c.json({ error: found.error }, found.status);
    const holder = signsIn(found.claim)
      ? await ctx.storage.channelAccounts.provisionalHolder(found.claim)
      : null;
    if (!holder || holder === ctx.auth.user?.id) {
      return c.json({ signIn: false });
    }
    const connectionId = c.req.query("connection");
    const connection = connectionId
      ? await ctx.db
          .selectFrom("connections")
          .select(["title", "icon"])
          .where("id", "=", connectionId)
          .where("organization_id", "=", found.org.id)
          .executeTakeFirst()
      : undefined;
    return c.json({
      signIn: true,
      channel: found.claim.channel,
      account: maskedAccount(found.claim),
      organization: { slug: found.org.slug, name: found.org.name },
      connection: connection ?? null,
    });
  });

  /**
   * `GET /:id?org=<slug>` What the link does for the caller: `takeover:
   * false` when it hands no org over (the connect screen goes on as usual);
   * otherwise the account, masked, the org, whether Studio can send a code
   * to the account, whether what was made as the account is turned off
   * (`cleared`), and why the caller can't take it (`refused`), if so.
   */
  app.get("/:id", async (c) => {
    const p = await prepare(c, c.req.query("org"), false);
    if (isRefusal(p)) return c.json({ error: p.error }, p.status);
    if (
      !(await p.ctx.storage.channelAccounts.handsOverOrg(p.claim, p.userId))
    ) {
      return c.json({ takeover: false });
    }
    const refused = await claimantRefusal(p);
    const sender = await takeoverCodeSender(p.ctx.db, p.claim);
    const cleared = await p.ctx.storage.channelAccounts.handsOverClean(p.claim);
    return c.json({
      takeover: true,
      channel: p.claim.channel,
      account: maskedAccount(p.claim),
      organization: { slug: p.org.slug, name: p.org.name },
      delivery: !!sender,
      ...(cleared ? { cleared } : {}),
      ...(refused ? { refused: refused.error } : {}),
    });
  });

  /**
   * `POST /:id/code` `{ org }` Send a new code to the claim's account,
   * replacing the caller's previous one. Refused, with the claim left as it
   * is, when the claim hands nothing over, when Studio can't reach the
   * account, and past the send limits.
   */
  app.post("/:id/code", async (c) => {
    const body = codeBodySchema.safeParse(await readBody(c));
    const p = await prepare(c, body.data?.org, true);
    if (isRefusal(p)) return c.json({ error: p.error }, p.status);
    const refused = await requireHandover(p);
    if (refused) return c.json({ error: refused.error }, refused.status);
    const sender = await takeoverCodeSender(p.ctx.db, p.claim);
    if (!sender) return c.json({ error: NO_DELIVERY }, 503);

    const owner = {
      claimId: p.claim.id,
      userId: p.userId,
      organizationId: p.org.id,
    };
    const code = newTakeoverCode();
    const issued = await p.ctx.storage.channelAccounts.takeoverCodes.issue(
      p.claim,
      owner,
      hashTakeoverCode({ ...owner, code }),
    );
    if ("refused" in issued) {
      return c.json(
        {
          error:
            issued.refused === "too_soon"
              ? "A code was just sent. Wait a few seconds before asking for another."
              : "Too many codes were sent for this link. Ask for a new link in the chat.",
        },
        429,
      );
    }
    const minutes = Math.max(
      1,
      Math.round((issued.expiresAt.getTime() - Date.now()) / 60_000),
    );
    try {
      await sender.send(
        takeoverCodeMessage({
          code,
          email: p.email,
          organizationName: p.org.name,
          minutes,
        }),
      );
    } catch (error) {
      await p.ctx.storage.channelAccounts.takeoverCodes.discard(issued.id);
      console.warn(
        JSON.stringify({
          event: "channel_takeover_code_failed",
          channel: p.claim.channel,
          organizationId: p.org.id,
          error: (error instanceof Error ? error.message : String(error)).slice(
            0,
            300,
          ),
        }),
      );
      return c.json(
        { error: "The code couldn't be sent. Try again in a minute." },
        502,
      );
    }
    return c.json({
      sent: true,
      to: maskedAccount(p.claim),
      expiresIn: Math.round((issued.expiresAt.getTime() - Date.now()) / 1000),
      maxAttempts: TAKEOVER_CODE_MAX_ATTEMPTS,
    });
  });

  /**
   * `POST /:id/accept` `{ org, code }` Spend the claim with the code the
   * account received: the caller becomes the org's owner and the account is
   * linked to them. A wrong code spends one of its tries; past them, or
   * after it expires, a new code is needed. Anything refused leaves the
   * claim unspent.
   */
  app.post("/:id/accept", async (c) => {
    const raw = await readBody(c);
    const body = acceptBodySchema.safeParse(raw);
    const p = await prepare(c, codeBodySchema.safeParse(raw).data?.org, true);
    if (isRefusal(p)) return c.json({ error: p.error }, p.status);
    if (!body.success) {
      return c.json({ error: "Enter the code sent to the account." }, 400);
    }
    const refused = await requireHandover(p);
    if (refused) return c.json({ error: refused.error }, refused.status);

    const owner = {
      claimId: p.claim.id,
      userId: p.userId,
      organizationId: p.org.id,
    };
    const accounts = p.ctx.storage.channelAccounts;
    const attempt = await accounts.takeoverCodes.attempt(owner);
    if (!attempt) {
      return c.json(
        {
          error:
            "There's no code to check: it expired or was tried too many times. Ask for a new one.",
          code: "code_expired",
        },
        403,
      );
    }
    if (
      !takeoverCodeMatches(attempt.codeHash, { ...owner, code: body.data.code })
    ) {
      return c.json(
        {
          error: "That code isn't right.",
          code: "code_wrong",
          attemptsLeft: attempt.attemptsLeft,
        },
        403,
      );
    }

    let returnUrl: string;
    let cleanSlate = false;
    let removedMembers: string[] = [];
    try {
      const connected = await accounts.connect(p.org.id, p.claim.id, p.userId, {
        takeoverCode: attempt.id,
      });
      if (!connected) return c.json({ error: USED }, 409);
      returnUrl = connected.returnUrl;
      cleanSlate = connected.cleanSlate;
      removedMembers = connected.removedMembers;
    } catch (error) {
      if (error instanceof ChannelClaimNotProvisionalError) {
        return c.json({ error: error.message }, 403);
      }
      if (error instanceof ChannelTakeoverBlockedError) {
        console.warn(
          JSON.stringify({
            event: "channel_takeover_blocked",
            reason: error.reason,
            where: error.where,
            organizationId: p.org.id,
          }),
        );
        return c.json({ error: error.message }, 409);
      }
      throw error;
    }
    for (const userId of [p.userId, ...removedMembers]) {
      p.ctx.invalidateMemberRole?.(userId, p.org.id);
    }
    if (cleanSlate) {
      // Handed over already; without this the self connection has no key.
      await reissueSelfConnection(p.org.id, p.userId).catch((error) =>
        console.error(
          JSON.stringify({
            event: "channel_takeover_self_connection_failed",
            organizationId: p.org.id,
            error: error instanceof Error ? error.message : String(error),
          }),
        ),
      );
    }
    return c.json({
      organization: { id: p.org.id, slug: p.org.slug },
      returnUrl,
    });
  });

  return app;
};
