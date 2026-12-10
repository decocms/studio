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
 * `index.ts` refuses its sessions made anywhere else. Signed in, it can't
 * give itself a login or a key of its own, nor join or make another org
 * (`PROVISIONAL_REFUSED`, and the org hooks in `index.ts`), so a person can
 * still take its org over.
 */
import type { BetterAuthPlugin } from "better-auth";
import {
  APIError,
  createAuthEndpoint,
  createAuthMiddleware,
  getSessionFromCtx,
} from "better-auth/api";
import { setSessionCookie } from "better-auth/cookies";
import { z } from "zod";
import { isOrgArchived } from "@decocms/shared/organization/org-archived";
import { isProvisionalUserId } from "@/storage/channel-account-takeover";
import {
  ChannelAccountStorage,
  ChannelClaimNotProvisionalError,
} from "@/storage/channel-accounts";
import { getDb } from "../database";

export const CHANNEL_CLAIM_SIGN_IN_PATH = "/channel-claim/sign-in";

const USED = "This link was already used or has expired.";

/**
 * Better Auth endpoints a provisional user's session may not call: each
 * would give it a login (passkey, social account, another address), a key
 * that outlives a takeover, another org, which stops a takeover, or someone
 * else in its org past a takeover. Tools have their own list
 * (`core/define-tool.ts`).
 */
const PROVISIONAL_REFUSED = new Set([
  "/api-key/create",
  "/organization/invite-member",
  "/organization/update-member-role",
  "/passkey/generate-register-options",
  "/passkey/verify-registration",
  "/link-social",
  "/change-email",
  "/organization/create",
  "/organization/accept-invitation",
]);

/** The MCP plugin's pending authorization, resumed by any sign-in. */
const OIDC_LOGIN_PROMPT = "oidc_login_prompt";

export const channelClaimSignIn = () =>
  ({
    id: "channel-claim-sign-in",
    hooks: {
      before: [
        {
          matcher: (ctx) => PROVISIONAL_REFUSED.has(ctx.path ?? ""),
          handler: createAuthMiddleware(async (ctx) => {
            const session = await getSessionFromCtx(ctx);
            if (
              session &&
              (await isProvisionalUserId(getDb().db, session.user.id))
            ) {
              throw new APIError("FORBIDDEN", {
                message: "This account can't do that.",
              });
            }
          }),
        },
      ],
    },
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
          // A JSON body from this origin, which a cross-site form can't
          // send. Better Auth's origin check skips requests with no cookie.
          const headers = ctx.headers;
          const mediaType = headers?.get("content-type")?.split(";")[0];
          const site = headers?.get("sec-fetch-site");
          if (
            mediaType?.trim().toLowerCase() !== "application/json" ||
            (site && site !== "same-origin")
          ) {
            throw new APIError("FORBIDDEN", { message: "Forbidden" });
          }
          // A pending MCP authorization in this browser was someone's
          // sign-in; the MCP plugin's after hook would resume it as the
          // provisional user. Drop it, here and in the browser.
          const cookies = headers?.get("cookie");
          if (cookies?.includes(OIDC_LOGIN_PROMPT)) {
            headers?.set(
              "cookie",
              cookies
                .split(";")
                .filter((c) => !c.includes(OIDC_LOGIN_PROMPT))
                .join(";"),
            );
            ctx.setCookie(OIDC_LOGIN_PROMPT, "", { maxAge: 0, path: "/" });
          }

          const db = getDb().db;
          const org = await db
            .selectFrom("organization")
            .select(["id", "slug", "metadata"])
            .where("slug", "=", ctx.body.org)
            .executeTakeFirst();
          if (!org || isOrgArchived(org)) {
            throw new APIError("CONFLICT", { message: USED });
          }
          const accounts = new ChannelAccountStorage(db);
          let spent: { userId: string } | null;
          try {
            spent = await accounts.spendForProvisionalUser(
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
          try {
            const user = await ctx.context.internalAdapter.findUserById(
              spent.userId,
            );
            if (!user) throw new Error("The provisional user is gone");
            const session = await ctx.context.internalAdapter.createSession(
              user.id,
            );
            await setSessionCookie(ctx, { session, user });
          } catch (error) {
            // No session came of it: the link still works.
            await accounts.unspend(org.id, ctx.body.claim);
            throw error;
          }
          return ctx.json({ organization: { slug: org.slug } });
        },
      ),
    },
  }) satisfies BetterAuthPlugin;
