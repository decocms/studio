/**
 * A bot (Dex, in WhatsApp) sends a founder a link to connect one app of their
 * org. The founder has no login: the link is the authorization, for that one
 * connection of that one org, checked by the server at every step. Covers the
 * service route, the page's states and the public routes' refusals. The
 * provider's consent screen and token exchange need a reachable OAuth app,
 * which this suite doesn't have; the storage test covers spending the link.
 */
import type { APIRequestContext, Browser } from "@playwright/test";
import { signUpViaApi } from "../fixtures/auth-api";
import { connectDevDb } from "../fixtures/db";
import { callSelfMcpTool } from "../fixtures/mcp-tools";
import { expect, newApiContext, test } from "../fixtures/test";

const SERVICE = { Authorization: "Bearer e2e-channels-service-token" };
const BOT_PHONE = "5511999990000";

async function createApp(request: APIRequestContext, orgSlug: string) {
  const created = await callSelfMcpTool<{ item: { id: string } }>(
    request,
    orgSlug,
    "COLLECTION_CONNECTIONS_CREATE",
    {
      data: {
        title: "Shopify",
        icon: "/connections/shopify.png",
        connection_type: "HTTP",
        // Resolves nowhere: discovery fails closed, so starting can't leave.
        connection_url: "https://example.invalid/mcp",
      },
    },
  );
  return created.item.id;
}

function openLink(
  request: APIRequestContext,
  orgSlug: string,
  connectionId: string,
  headers: Record<string, string> = SERVICE,
) {
  return request.post(`/api/${orgSlug}/internal/connect-app/claims`, {
    headers,
    data: {
      connection_id: connectionId,
      bot_name: "Dex",
      bot_phone: `+${BOT_PHONE}`,
    },
  });
}

async function linkPath(
  request: APIRequestContext,
  orgSlug: string,
  connectionId: string,
) {
  const res = await openLink(request, orgSlug, connectionId);
  expect(res.ok()).toBe(true);
  const body = (await res.json()) as { url: string; expires_in: number };
  expect(body.expires_in).toBe(15 * 60);
  const path = new URL(body.url).pathname;
  expect(path).toMatch(new RegExp(`^/connect-app/${orgSlug}/cac_[\\w-]+$`));
  return { path, claimId: path.split("/").at(-1)! };
}

/** A browser with no session at all: the founder. */
async function founderPage(browser: Browser) {
  const context = await browser.newContext();
  return { context, page: await context.newPage() };
}

async function setClaim(
  claimId: string,
  column: "expires_at" | "used_at",
  value: Date,
) {
  const db = await connectDevDb();
  try {
    await db.query(
      `UPDATE connect_app_claims SET ${column} = $1 WHERE id = $2`,
      [value, claimId],
    );
  } finally {
    await db.end();
  }
}

async function usedAt(claimId: string) {
  const db = await connectDevDb();
  try {
    const { rows } = await db.query<{ used_at: Date | null }>(
      "SELECT used_at FROM connect_app_claims WHERE id = $1",
      [claimId],
    );
    return rows[0]?.used_at ?? null;
  } finally {
    await db.end();
  }
}

test("a founder opens the link signed out and sees the app, the org and one button", async ({
  authedPage,
  browser,
}) => {
  const { page: owner, orgSlug, user } = authedPage;
  const request = owner.context().request;
  const connectionId = await createApp(request, orgSlug);
  const { path, claimId } = await linkPath(request, orgSlug, connectionId);

  const { context, page } = await founderPage(browser);
  await page.goto(path);
  await expect(
    page.getByRole("heading", { name: "Connect Shopify to Dex" }),
  ).toBeVisible();
  await expect(page.getByText(`For ${user.orgName}`)).toBeVisible();
  await expect(page.locator("body")).not.toContainText("Studio");

  // This app has no reachable authorization server: the page says so and
  // the link stays unspent.
  await page.getByRole("button", { name: "Connect Shopify" }).click();
  await expect(
    page.getByText("Shopify can't be connected from a link."),
  ).toBeVisible();
  expect(await usedAt(claimId)).toBeNull();
  await context.close();
});

test("the link answers only for its own org and connection", async ({
  authedPage,
  playwright,
}) => {
  const { page: owner, orgSlug } = authedPage;
  const request = owner.context().request;
  const connectionId = await createApp(request, orgSlug);
  const { claimId } = await linkPath(request, orgSlug, connectionId);

  const other = await newApiContext(playwright);
  const stranger = await signUpViaApi(other);
  const theirs = await createApp(other, stranger.orgSlug);

  // The service can't open a link to another org's connection.
  expect((await openLink(request, orgSlug, theirs)).status()).toBe(404);
  expect((await openLink(other, stranger.orgSlug, connectionId)).status()).toBe(
    404,
  );
  // Nor anyone without its secret, nor with a malformed body.
  expect((await openLink(request, orgSlug, connectionId, {})).status()).toBe(
    401,
  );
  const malformed = await request.post(
    `/api/${orgSlug}/internal/connect-app/claims`,
    { headers: SERVICE, data: { connection_id: connectionId, extra: 1 } },
  );
  expect(malformed.status()).toBe(400);

  // Under another org's slug the link is nobody's.
  const anon = await newApiContext(playwright);
  expect(
    (
      await anon.get(`/api/_connect-app/${stranger.orgSlug}/${claimId}`)
    ).status(),
  ).toBe(404);
  expect(
    (
      await anon.post(`/api/_connect-app/${stranger.orgSlug}/${claimId}/start`)
    ).status(),
  ).toBe(404);
  const preview = await anon.get(`/api/_connect-app/${orgSlug}/${claimId}`);
  expect(preview.ok()).toBe(true);
  expect(await preview.json()).toMatchObject({
    status: "ready",
    app: { name: "Shopify" },
    bot: { name: "Dex", phone: BOT_PHONE },
  });
  await Promise.all([other.dispose(), anon.dispose()]);
});

test("a forged callback spends nothing and lands back on the link", async ({
  authedPage,
  browser,
}) => {
  const { page: owner, orgSlug } = authedPage;
  const request = owner.context().request;
  const connectionId = await createApp(request, orgSlug);
  const { path, claimId } = await linkPath(request, orgSlug, connectionId);

  const { context, page } = await founderPage(browser);
  const forged = `cac.${claimId}.${"x".repeat(43)}`;
  // As a provider would send it back: through Studio's one OAuth callback.
  await page.goto(`/oauth/callback?code=stolen&state=${forged}`);
  await page.waitForURL((url) => url.pathname === path);
  await expect(
    page.getByRole("heading", { name: "Connect Shopify to Dex" }),
  ).toBeVisible();
  expect(await usedAt(claimId)).toBeNull();

  // A state that isn't a link's at all goes nowhere useful either.
  await page.goto(`/api/_connect-app/callback?code=x&state=nonsense`);
  await expect(
    page.getByRole("heading", { name: "Link not found" }),
  ).toBeVisible();
  await context.close();
});

test("expired, used and unknown links say so, and point back to WhatsApp", async ({
  authedPage,
  browser,
}) => {
  const { page: owner, orgSlug } = authedPage;
  const request = owner.context().request;
  const connectionId = await createApp(request, orgSlug);
  const expired = await linkPath(request, orgSlug, connectionId);
  const used = await linkPath(request, orgSlug, connectionId);
  await setClaim(expired.claimId, "expires_at", new Date(Date.now() - 1000));
  await setClaim(used.claimId, "used_at", new Date());

  const { context, page } = await founderPage(browser);
  const back = page.getByRole("link", { name: "Back to WhatsApp" });

  await page.goto(expired.path);
  await expect(
    page.getByRole("heading", { name: "This link has expired" }),
  ).toBeVisible();
  await expect(
    page.getByText("Ask Dex for a new one on WhatsApp."),
  ).toBeVisible();
  await expect(back).toHaveAttribute("href", `https://wa.me/${BOT_PHONE}`);
  const start = await page
    .context()
    .request.post(`/api/_connect-app/${orgSlug}/${expired.claimId}/start`);
  expect(start.status()).toBe(410);

  await page.goto(used.path);
  await expect(
    page.getByRole("heading", { name: "This link was already used" }),
  ).toBeVisible();

  // Where the callback lands after storing the token.
  await page.goto(`${used.path}?result=connected`);
  await expect(
    page.getByRole("heading", { name: "Shopify connected" }),
  ).toBeVisible();
  await expect(back).toHaveAttribute("href", `https://wa.me/${BOT_PHONE}`);

  await page.goto(`/connect-app/${orgSlug}/cac_doesnotexist`);
  await expect(
    page.getByRole("heading", { name: "Link not found" }),
  ).toBeVisible();
  await context.close();
});
