/**
 * GET /api/_channels/native/chat/oauth/callback?code&state — where deco.chat
 * sends the person who opened a `chat` channel's `connect_reader` link. The
 * state names the connection and the link, which must be still fresh, and the
 * request must carry the Studio session (the cookie, sent on this top-level
 * redirect) of the user who asked for it; the code then becomes the channel's
 * reader (`finishReaderConnect`). Answers a small page either way: nothing in
 * it names the connection, the org or the person.
 *
 * Instance-level (underscore namespace, before the `/api/:org` catch-all):
 * the organization comes from the connection.
 */
import { Hono } from "hono";
import type { StudioContext } from "@/core/studio-context";
import {
  CHAT_SOURCE,
  finishReaderConnect,
  readerStateOf,
} from "@/tools/channels/native/chat";

type Env = { Variables: { studioContext: StudioContext } };

const page = (title: string, body: string, status: 200 | 400) =>
  new Response(
    `<!doctype html><meta charset="utf-8"><meta name="viewport" content="width=device-width"><title>${title}</title><body style="font:15px system-ui;max-width:420px;margin:15vh auto;padding:0 20px;text-align:center"><h1 style="font-size:20px">${title}</h1><p>${body}</p></body>`,
    {
      status,
      headers: {
        "content-type": "text/html; charset=utf-8",
        "cache-control": "no-store",
        "referrer-policy": "no-referrer",
      },
    },
  );

const FAILED = () =>
  page(
    "deco.chat not connected",
    "The link expired, was already used, or was opened without the Studio sign-in of the person who asked for it. Ask Studio for a new one with the channel's connect_reader action.",
    400,
  );

export function createChatReaderCallbackRoutes() {
  const app = new Hono<Env>();
  app.get("/callback", async (c) => {
    const ctx = c.get("studioContext");
    const state = readerStateOf(c.req.query("state") ?? "");
    const code = c.req.query("code");
    // A browser session only (no key or bearer): the link is for the person
    // who asked.
    const userId =
      ctx.auth.method === "session" ? ctx.auth.user?.id : undefined;
    if (!state || !code || !userId) return FAILED();
    const connection = await ctx.storage.channelWebhooks.connection(
      state.connectionId,
    );
    if (connection?.source !== CHAT_SOURCE) return FAILED();
    try {
      await finishReaderConnect(
        ctx,
        {
          organizationId: connection.organizationId,
          connectionId: connection.id,
        },
        { ...state, code, userId },
      );
    } catch (error) {
      console.warn(
        JSON.stringify({
          event: "channels_chat_reader_connect_failed",
          connection_id: connection.id,
          detail: error instanceof Error ? error.message : "error",
        }),
      );
      return FAILED();
    }
    return page(
      "deco.chat connected",
      "Studio now reads this channel's rooms as you see them. You can close this tab.",
      200,
    );
  });
  return app;
}
