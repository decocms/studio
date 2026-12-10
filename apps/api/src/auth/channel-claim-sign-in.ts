/**
 * Following a connect link a channel bot sent to an account's direct chat
 * (`/connect-app/...?claim=`) signs the browser in as the provisional user
 * Studio made for that account: `POST /api/auth/channel-claim/sign-in`.
 * Opening the link does nothing; the page's one button posts here. The
 * claim is spent in the same statement that checks it is live, so a link
 * works once, before it expires, and a forwarded or replayed one doesn't.
 *
 * The session replaces whatever session the browser had, and the account is
 * never linked to that other person: with no proof from them, someone
 * tricked into following another account's link would hand that account
 * their identity. Joining a number to an existing account stays with the
 * takeover code (`/api/_me/channel-claims`).
 *
 * This is the only way a provisional user signs in: the session hook in
 * `index.ts` refuses its sessions made anywhere else.
 */
import type { BetterAuthPlugin } from "better-auth";
import { APIError, createAuthEndpoint } from "better-auth/api";
import { setSessionCookie } from "better-auth/cookies";
import { z } from "zod";
import { isOrgArchived } from "@decocms/shared/organization/org-archived";
import {
  ChannelAccountStorage,
  ChannelClaimNotProvisionalError,
} from "@/storage/channel-accounts";
import { getDb } from "../database";

export const CHANNEL_CLAIM_SIGN_IN_PATH = "/channel-claim/sign-in";

const USED = "This link was already used or has expired.";

export const channelClaimSignIn = () =>
  ({
    id: "channel-claim-sign-in",
    endpoints: {
      channelClaimSignIn: createAuthEndpoint(
        CHANNEL_CLAIM_SIGN_IN_PATH,
        {
          method: "POST",
          body: z.object({
            org: z.string().trim().min(1).max(200),
            claim: z.string().min(1).max(100),
          }),
        },
        async (ctx) => {
          const db = getDb().db;
          const org = await db
            .selectFrom("organization")
            .select(["id", "slug", "metadata"])
            .where("slug", "=", ctx.body.org)
            .executeTakeFirst();
          if (!org || isOrgArchived(org)) {
            throw new APIError("CONFLICT", { message: USED });
          }
          let spent: { userId: string } | null;
          try {
            spent = await new ChannelAccountStorage(db).spendForProvisionalUser(
              org.id,
              ctx.body.claim,
            );
          } catch (error) {
            if (error instanceof ChannelClaimNotProvisionalError) {
              throw new APIError("FORBIDDEN", {
                message: "This link doesn't sign you in. Sign in to Studio.",
              });
            }
            throw error;
          }
          if (!spent) throw new APIError("CONFLICT", { message: USED });
          const user = await ctx.context.internalAdapter.findUserById(
            spent.userId,
          );
          if (!user) throw new APIError("CONFLICT", { message: USED });
          const session = await ctx.context.internalAdapter.createSession(
            user.id,
          );
          await setSessionCookie(ctx, { session, user });
          return ctx.json({ organization: { slug: org.slug } });
        },
      ),
    },
  }) satisfies BetterAuthPlugin;
