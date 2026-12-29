import { Hono, type Context, type Next } from "hono";
import { z } from "zod";
import type { AuthOrganizationApi } from "@/auth/ensure-user-organization";
import { CHANNELS_TOKEN_AUDIENCE, issueStudioToken } from "@/auth/jwt";
import type { StudioContext } from "@/core/studio-context";
import {
  type ChannelAccount,
  CHANNEL_CLAIM_TTL_SECONDS,
} from "@/storage/channel-accounts";
import {
  dmConversationId,
  dmSourceConnectionId,
  type ShareKeyIssuer,
} from "@/tools/channel-accounts/dm-channel";
import {
  ChannelAccountEmailTakenError,
  DexUserMissingError,
  provisionChannelAccount,
} from "@/tools/channel-accounts/provision";
import { bearerToken, safeEqual } from "./credential-vault";

type Variables = {
  studioContext: StudioContext;
};

/** How long a channel token lives; the service asks again when it needs one. */
const CHANNEL_TOKEN_TTL_SECONDS = 5 * 60;

/** Its own secret, so the channels service reaches nothing else internal. */
export function isChannelsServiceToken(token: string): boolean {
  const expected = process.env.CHANNELS_SERVICE_TOKEN;
  return !!expected && safeEqual(token, expected);
}

/**
 * A connect link may only send the person back to the channels service
 * (`CHANNELS_SERVICE_URL`): the same origin, over https.
 */
export function isChannelsReturnUrl(
  url: string,
  serviceUrl = process.env.CHANNELS_SERVICE_URL,
): boolean {
  if (!serviceUrl) return false;
  try {
    const target = new URL(url);
    const service = new URL(serviceUrl);
    return (
      target.origin === service.origin &&
      (target.protocol === "https:" || target.hostname === "localhost")
    );
  } catch {
    return false;
  }
}

const account = {
  channel: z
    .string()
    .trim()
    .regex(/^[a-z][a-z0-9_-]{0,31}$/),
  account_id: z.string().trim().min(1).max(200),
};

export const channelAccountTokenBodySchema = z.object(account).strict();

export const channelAccountClaimBodySchema = z
  .object({
    ...account,
    account_name: z.string().trim().min(1).max(200),
    account_where: z.string().trim().max(200).optional(),
    account_email: z.email().max(320).optional(),
    return_url: z.url().max(2000),
  })
  .strict();

export const channelAccountProvisionBodySchema = z
  .object({
    channel: account.channel,
    // Part of the provisional user's email, so it must fit there as it is.
    account_id: z
      .string()
      .trim()
      .regex(/^[a-z0-9][a-z0-9._-]{0,63}$/),
    account_name: z.string().trim().max(200).default(""),
  })
  .strict();

export const channelAccountDisconnectBodySchema = z.union([
  z.object(account).strict(),
  z
    .object({
      channel: account.channel,
      account_prefix: z.string().trim().min(1).max(200),
    })
    .strict(),
]);

async function requireChannelsServiceToken(
  c: Context<{ Variables: Variables }>,
  next: Next,
) {
  const token = bearerToken(c.req.header("authorization"));
  if (!token || !isChannelsServiceToken(token)) {
    return c.json({ error: "Unauthorized" }, 401);
  }
  return next();
}

async function body<T>(c: Context, schema: z.ZodType<T>): Promise<T | null> {
  const parsed = schema.safeParse(await c.req.json().catch(() => null));
  return parsed.success ? parsed.data : null;
}

/**
 * Whether a linked account stands for its person in all their organizations,
 * not only in the one it was linked in. A phone does when it was linked in
 * the organization that holds the deployment's number, by that team's own
 * people. Anywhere else it was linked by whoever opened a link sent to that
 * phone, who may not be who writes from it: it reaches that organization and
 * nothing else of theirs.
 */
async function standsInOtherOrgs(
  ctx: StudioContext,
  linked: ChannelAccount,
): Promise<boolean> {
  if (!dmConversationId(linked)) return true;
  const sourceId = dmSourceConnectionId();
  const source = sourceId
    ? await ctx.storage.channels.connectionById(sourceId)
    : null;
  return source?.organizationId === linked.organizationId;
}

/**
 * Service-to-service routes for the channels service (bots in Slack,
 * Discord…). It can open a link for a channel account to be connected (or
 * pass the claim `id` as `?claim=` on a connect-app or connect-repo link), ask
 * for a token that acts as the person behind a connected account, mint the
 * ingestion token of a connection of this organization linked in the hub, and
 * disconnect accounts of this organization. It can never connect an account
 * to a user: only that user does, signed in (CHANNEL_ACCOUNT_CONNECT).
 */
export const createChannelAccountServiceRoutes = () => {
  const app = new Hono<{ Variables: Variables }>();

  app.use("/internal/channel-accounts", requireChannelsServiceToken);
  app.use("/internal/channel-accounts/*", requireChannelsServiceToken);

  app.post("/internal/channel-accounts/claims", async (c) => {
    const ctx = c.get("studioContext");
    const org = ctx.organization;
    if (!org?.id || !org.slug) {
      return c.json({ error: "Organization context required" }, 403);
    }
    const input = await body(c, channelAccountClaimBodySchema);
    if (!input) return c.json({ error: "Invalid request" }, 400);
    if (!isChannelsReturnUrl(input.return_url)) {
      return c.json({ error: "return_url isn't the channels service's" }, 400);
    }
    const claim = await ctx.storage.channelAccounts.createClaim({
      organizationId: org.id,
      channel: input.channel,
      accountId: input.account_id,
      accountName: input.account_name,
      accountWhere: input.account_where,
      accountEmail: input.account_email,
      // As a browser will read it, not as it was typed.
      returnUrl: new URL(input.return_url).href,
    });
    return c.json({
      id: claim.id,
      url: `${ctx.baseUrl}/connect-channel/${org.slug}/${claim.id}`,
      expires_in: CHANNEL_CLAIM_TTL_SECONDS,
    });
  });

  app.post("/internal/channel-accounts/token", async (c) => {
    const ctx = c.get("studioContext");
    const org = ctx.organization;
    if (!org?.id) {
      return c.json({ error: "Organization context required" }, 403);
    }
    const input = await body(c, channelAccountTokenBodySchema);
    if (!input) return c.json({ error: "Invalid request" }, 400);
    const ref = { channel: input.channel, accountId: input.account_id };
    const linked = await ctx.storage.channelAccounts.get(ref);
    // The same answer for "nobody's" and "theirs, but not of this org".
    const notLinked = () => c.json({ error: "not_linked" }, 404);
    if (!linked) return notLinked();
    if (
      linked.organizationId !== org.id &&
      !(await standsInOtherOrgs(ctx, linked))
    ) {
      return notLinked();
    }
    const orgs = await ctx.storage.channelAccounts.organizationsOf(
      linked.userId,
    );
    if (!orgs.some((o) => o.id === org.id)) return notLinked();
    const user = await ctx.storage.channelAccounts.person(linked.userId);
    if (!user) return notLinked();
    const token = await issueStudioToken(
      {
        sub: user.id,
        aud: CHANNELS_TOKEN_AUDIENCE,
        user: { id: user.id, email: user.email, name: user.name },
        metadata: {
          studioUrl: ctx.baseUrl,
          connectionId: `channel:${input.channel}`,
          organizationId: org.id,
        },
        // What it may do is the person's own role, read at each request.
        permissions: {},
      },
      `${CHANNEL_TOKEN_TTL_SECONDS}s`,
    );
    await ctx.storage.channelAccounts.touch(ref);
    return c.json({
      token,
      expires_in: CHANNEL_TOKEN_TTL_SECONDS,
      user: { id: user.id, email: user.email, name: user.name },
      orgs,
    });
  });

  // Here `account_id` is the channel's own account (a WhatsApp number), not a
  // person's. The token it had stops working at once.
  app.post("/internal/channel-accounts/ingestion-token", async (c) => {
    const ctx = c.get("studioContext");
    const org = ctx.organization;
    if (!org?.id) {
      return c.json({ error: "Organization context required" }, 403);
    }
    const input = await body(c, channelAccountTokenBodySchema);
    if (!input) return c.json({ error: "Invalid request" }, 400);
    const token = await ctx.storage.channels.rotateLinkedToken(
      org.id,
      input.channel,
      input.account_id,
    );
    // The same answer for an unknown, unlinked, virtual or native connection.
    return token ? c.json({ token }) : c.json({ error: "not_found" }, 404);
  });

  app.delete("/internal/channel-accounts", async (c) => {
    const ctx = c.get("studioContext");
    const org = ctx.organization;
    if (!org?.id) {
      return c.json({ error: "Organization context required" }, 403);
    }
    const input = await body(c, channelAccountDisconnectBodySchema);
    if (!input) return c.json({ error: "Invalid request" }, 400);
    const disconnected = await ctx.storage.channelAccounts.disconnectInOrg(
      org.id,
      input.channel,
      "account_id" in input
        ? { accountId: input.account_id }
        : { accountPrefix: input.account_prefix },
    );
    return c.json({ disconnected });
  });

  return app;
};

/**
 * `POST /api/internal/channel-accounts/provision`: a user and an org for a
 * channel account that has none (`provisionChannelAccount`). Instance-level,
 * since there is no org yet. Only the HTTP shape lives here, so the route can
 * go while the function stays.
 */
export const createChannelAccountProvisionRoutes = (
  authApi: AuthOrganizationApi,
  issuer: ShareKeyIssuer,
) => {
  const app = new Hono<{ Variables: Variables }>();

  app.post("/provision", requireChannelsServiceToken, async (c) => {
    const input = await body(c, channelAccountProvisionBodySchema);
    if (!input) return c.json({ error: "Invalid request" }, 400);
    const ctx = c.get("studioContext");
    try {
      const provisioned = await provisionChannelAccount(
        { db: ctx.db, authApi, dm: { vault: ctx.vault, issuer } },
        {
          channel: input.channel,
          accountId: input.account_id,
          accountName: input.account_name,
        },
      );
      return c.json({
        user_id: provisioned.userId,
        org_id: provisioned.organizationId,
        org_slug: provisioned.organizationSlug,
        created: provisioned.created,
      });
    } catch (err) {
      if (err instanceof DexUserMissingError) {
        return c.json({ error: "dex_unavailable" }, 503);
      }
      if (err instanceof ChannelAccountEmailTakenError) {
        return c.json({ error: "account_email_taken" }, 409);
      }
      throw err;
    }
  });

  return app;
};
