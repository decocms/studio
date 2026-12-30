/**
 * GET /api/_channels/native/chat/oauth/callback?state&code|error — where
 * deco.chat sends the person who opened a `chat` channel's `sign_in` link.
 * The state names the connection and the link, which must be still fresh, and
 * the request must carry the Studio session (the cookie, sent on this
 * top-level redirect) of the user who asked for it. It ends on the channel's
 * page in Studio, which goes on from there: a room to pick, or, with
 * `sign_in` in its address, why there is none. Any other request gets a small
 * page that names neither the connection nor the org.
 *
 * Instance-level (underscore namespace, before the `/api/:org` catch-all):
 * the organization comes from the connection.
 */
import { Hono } from "hono";
import type { StudioContext } from "@/core/studio-context";
import { channelUrl } from "@/tools/channels";
import {
  CHAT_SOURCE,
  finishSignIn,
  signInStateOf,
} from "@/tools/channels/native/chat";

type Env = { Variables: { studioContext: StudioContext } };

const NOT_YOURS = () =>
  new Response(
    `<!doctype html><meta charset="utf-8"><meta name="viewport" content="width=device-width"><title>Not signed in</title><body style="font:15px system-ui;max-width:420px;margin:15vh auto;padding:0 20px;text-align:center"><h1 style="font-size:20px">Not signed in to deco.chat</h1><p>This link expired, was already used, or was opened without the Studio session of the person who asked for it. Go back to the channel in Studio and sign in to deco.chat again.</p></body>`,
    {
      status: 400,
      headers: {
        "content-type": "text/html; charset=utf-8",
        "cache-control": "no-store",
        "referrer-policy": "no-referrer",
      },
    },
  );

export function createChatSignInCallbackRoutes() {
  const app = new Hono<Env>();
  app.get("/callback", async (c) => {
    const ctx = c.get("studioContext");
    const state = signInStateOf(c.req.query("state") ?? "");
    // A browser session only (no key or bearer): the link is for the person
    // who asked.
    const userId =
      ctx.auth.method === "session" ? ctx.auth.user?.id : undefined;
    if (!state || !userId) return NOT_YOURS();
    const connection = await ctx.storage.channelWebhooks.connection(
      state.connectionId,
    );
    if (connection?.source !== CHAT_SOURCE) return NOT_YOURS();
    const outcome = await finishSignIn(
      ctx,
      {
        organizationId: connection.organizationId,
        connectionId: connection.id,
      },
      {
        ...state,
        code: c.req.query("code"),
        error: c.req.query("error"),
        userId,
      },
    );
    if (outcome === null) return NOT_YOURS();
    c.header("cache-control", "no-store");
    return c.redirect(
      channelUrl(ctx, connection.organization.slug, {
        connection: connection.id,
        ...(outcome === "done" ? {} : { sign_in: outcome }),
      }) ?? "/",
    );
  });
  return app;
}
