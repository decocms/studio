/**
 * A bot's link to one connection (`/connect-app/:org/:connectionId`): the
 * standard login first, then a screen with only that connection, named as
 * the org stored it. The provider's consent can't run here (the OAuth proxy
 * refuses local origins), so the same-tab OAuth return is checked at the
 * callback handoff.
 */
import type { APIRequestContext, Page } from "@playwright/test";
import { signUp } from "../fixtures/auth";
import { signUpViaApi, TEST_PASSWORD } from "../fixtures/auth-api";
import { connectDevDb } from "../fixtures/db";
import { callSelfMcpTool } from "../fixtures/mcp-tools";
import {
  startTestMcpServer,
  type TestMcpServer,
} from "../fixtures/test-mcp-server";
import { expect, getE2EAppOrigin, newApiContext, test } from "../fixtures/test";

let mcpServer: TestMcpServer;

test.beforeAll(async () => {
  mcpServer = await startTestMcpServer();
});

test.afterAll(async () => {
  await mcpServer?.stop();
});

/** A connection as installing it from the registry leaves it. */
async function registryConnection(
  request: Parameters<typeof callSelfMcpTool>[0],
  orgSlug: string,
) {
  const { item } = await callSelfMcpTool<{ item: { id: string } }>(
    request,
    orgSlug,
    "COLLECTION_CONNECTIONS_CREATE",
    {
      data: {
        title: "Example App",
        icon: "https://example.com/icon.png",
        app_name: "example/app",
        connection_type: "HTTP",
        connection_url: mcpServer.url,
      },
    },
  );
  return item.id;
}

/** A claim for an account of `orgSlug`, past its expiry. */
async function expiredClaim(
  request: Parameters<typeof callSelfMcpTool>[0],
  orgSlug: string,
): Promise<string> {
  const opened = await request.post(
    `/api/${orgSlug}/internal/channel-accounts/claims`,
    {
      headers: { Authorization: "Bearer e2e-channels-service-token" },
      data: {
        channel: "whatsapp",
        account_id: `e2e-${crypto.randomUUID()}`,
        account_name: "Ana Example",
        return_url: `${getE2EAppOrigin()}/?connected=1`,
      },
    },
  );
  expect(opened.ok()).toBe(true);
  const { id } = (await opened.json()) as { id: string };
  const db = await connectDevDb();
  try {
    const expired = await db.query(
      "UPDATE channel_account_claims SET expires_at = now() - interval '1 minute' WHERE id = encode(sha256(convert_to($1, 'UTF8')), 'hex')",
      [id],
    );
    expect(expired.rowCount).toBe(1);
  } finally {
    await db.end();
  }
  return id;
}

/** An org Studio provisioned for a WhatsApp number, and a claim of its own. */
async function provisionedClaim(service: APIRequestContext) {
  const SERVICE = { Authorization: "Bearer e2e-channels-service-token" };
  // Provisioning needs a verified Dex user; the stack seeds none.
  const db = await connectDevDb();
  try {
    const now = new Date().toISOString();
    await db.query(
      `INSERT INTO "user" (id, email, "emailVerified", name, "createdAt", "updatedAt")
       VALUES ($1, 'dex@deco.bot', true, 'Dex', $2, $2) ON CONFLICT DO NOTHING`,
      [`user_dex_${crypto.randomUUID()}`, now],
    );
  } finally {
    await db.end();
  }
  const digits = crypto.getRandomValues(new Uint8Array(11));
  const phone = `55${Array.from(digits, (d) => d % 10).join("")}`;
  const provisioned = await service.post(
    "/api/internal/channel-accounts/provision",
    {
      headers: SERVICE,
      data: { channel: "whatsapp", account_id: phone, account_name: "Ana" },
    },
  );
  expect(provisioned.ok(), await provisioned.text()).toBe(true);
  const org = (await provisioned.json()) as {
    user_id: string;
    org_id: string;
    org_slug: string;
  };
  return { org, phone, claim: await openClaim(service, org.org_slug, phone) };
}

/** A new claim for a number, as the bot's next link brings one. */
async function openClaim(
  service: APIRequestContext,
  orgSlug: string,
  phone: string,
): Promise<string> {
  const opened = await service.post(
    `/api/${orgSlug}/internal/channel-accounts/claims`,
    {
      headers: { Authorization: "Bearer e2e-channels-service-token" },
      data: {
        channel: "whatsapp",
        account_id: phone,
        account_name: "Ana",
        return_url: `${getE2EAppOrigin()}/?connected=1`,
      },
    },
  );
  expect(opened.ok()).toBe(true);
  return ((await opened.json()) as { id: string }).id;
}

async function signIn(page: Page, email: string) {
  await page.getByPlaceholder("you@example.com").waitFor();
  if (await page.getByPlaceholder("Your name").isVisible()) {
    await page.getByRole("button", { name: "Sign in", exact: true }).click();
  }
  await page.getByPlaceholder("you@example.com").fill(email);
  await page.getByPlaceholder("••••••••").fill(TEST_PASSWORD);
  await page.getByRole("button", { name: "Continue", exact: true }).click();
}

test("a signed-out person signs in with the standard login and comes back to the link", async ({
  page,
  playwright,
}) => {
  const owner = await newApiContext(playwright);
  const user = await signUpViaApi(owner);
  const connectionId = await registryConnection(owner, user.orgSlug);
  const link = `/connect-app/${user.orgSlug}/${connectionId}`;

  await page.goto(link);
  await expect(page).toHaveURL(
    (url) => url.pathname === "/login" && url.searchParams.get("next") === link,
  );
  await signIn(page, user.email);

  await expect(page).toHaveURL((url) => url.pathname === link);
  // The test server answers without asking for a token: already connected.
  await expect(
    page.getByRole("heading", { name: "Example App connected" }),
  ).toBeVisible();
  await expect(page.getByText(user.email)).toBeVisible();
  // No OAuth token behind it: no other account to switch to.
  await expect(
    page.getByRole("button", { name: "Connect another account" }),
  ).toHaveCount(0);
  // Nothing of the Studio shell around it.
  await expect(page.getByRole("navigation")).toHaveCount(0);
  await owner.dispose();
});

/** `connectionId` connected through OAuth: a provider token stored for it. */
async function storeToken(
  request: Parameters<typeof callSelfMcpTool>[0],
  orgSlug: string,
  connectionId: string,
) {
  const saved = await request.post(
    `/api/${orgSlug}/connections/${connectionId}/oauth-token`,
    { data: { accessToken: "provider_token_e2e", expiresIn: 3600 } },
  );
  expect(saved.ok()).toBe(true);
}

/** Makes a new bot member of the org the connection's creator. */
async function madeByBot(connectionId: string, orgSlug: string) {
  const botId = `user_e2e_bot_${crypto.randomUUID()}`;
  const db = await connectDevDb();
  try {
    const now = new Date().toISOString();
    await db.query(
      `INSERT INTO "user" (id, email, "emailVerified", name, "createdAt", "updatedAt")
       VALUES ($1, $2, true, 'E2E Bot', $3, $3)`,
      [botId, `${botId}@e2e.local`, now],
    );
    await db.query(
      `INSERT INTO member (id, "userId", "organizationId", role, "createdAt")
       SELECT $1, $2, id, 'bot,bot-extras', $3 FROM organization WHERE slug = $4`,
      [`mem_${botId}`, botId, now, orgSlug],
    );
    const moved = await db.query(
      "UPDATE connections SET created_by = $1 WHERE id = $2",
      [botId, connectionId],
    );
    expect(moved.rowCount).toBe(1);
  } finally {
    await db.end();
  }
}

/** The Studio tools a page calls from here on, by name. */
function toolCalls(page: Page): string[] {
  const calls: string[] = [];
  page.on("request", (req) => {
    const tool = new URL(req.url()).pathname.match(/\/tools\/([A-Z_]+)$/)?.[1];
    if (tool?.startsWith("PERMISSION_REQUEST_")) calls.push(tool);
  });
  return calls;
}

test("a link opened already connected, to a connection a person made, only says so", async ({
  authedPage: { page, orgSlug },
}) => {
  const request = page.context().request;
  const connectionId = await registryConnection(request, orgSlug);
  await storeToken(request, orgSlug, connectionId);
  const calls = toolCalls(page);

  await page.goto(`/connect-app/${orgSlug}/${connectionId}`);
  await expect(
    page.getByRole("heading", { name: "Example App connected" }),
  ).toBeVisible();
  await expect(
    page.getByText("You can close this page and go back to the chat."),
  ).toBeVisible();
  await expect(page.getByRole("button")).toHaveCount(0);
  await page.waitForLoadState("networkidle");
  expect(calls).toEqual(["PERMISSION_REQUEST_CONNECTION_GRANTEE"]);
});

test("a bot's link opened already connected tells and grants the bot only once the owner continues", async ({
  authedPage: { page, orgSlug },
}) => {
  const request = page.context().request;
  const connectionId = await registryConnection(request, orgSlug);
  await storeToken(request, orgSlug, connectionId);
  await madeByBot(connectionId, orgSlug);
  const calls = toolCalls(page);

  await page.goto(`/connect-app/${orgSlug}/${connectionId}`);
  await expect(
    page.getByRole("heading", { name: "Example App connected" }),
  ).toBeVisible();
  const proceed = page.getByRole("button", {
    name: "Continue with this account",
  });
  await expect(proceed).toBeVisible();
  await expect(
    page.getByRole("button", { name: "Connect another account" }),
  ).toBeVisible();
  // Opening the link tells and grants nothing.
  await expect(page.getByText("You can close this page")).toHaveCount(0);
  await page.waitForLoadState("networkidle");
  expect(calls).toEqual(["PERMISSION_REQUEST_CONNECTION_GRANTEE"]);

  const announced = page.waitForResponse((res) =>
    res.url().endsWith("/tools/PERMISSION_REQUEST_ANNOUNCE_CONNECTION"),
  );
  await proceed.click();
  expect(await (await announced).json()).toMatchObject({ announced: true });
  await expect(
    page.getByText(
      "E2E Bot can now use Example App. You can close this page and go back to the chat.",
    ),
  ).toBeVisible();
  await expect(page.getByRole("button")).toHaveCount(0);
  expect(calls).toEqual([
    "PERMISSION_REQUEST_CONNECTION_GRANTEE",
    "PERMISSION_REQUEST_GRANT_CONNECTION",
    "PERMISSION_REQUEST_ANNOUNCE_CONNECTION",
  ]);
});

test("saving a bot connection's token grants it to the bot from a session, never from a key", async ({
  authedPage: { page, orgSlug },
  playwright,
}) => {
  const request = page.context().request;
  const connectionId = await registryConnection(request, orgSlug);
  await madeByBot(connectionId, orgSlug);
  const { key } = await callSelfMcpTool<{ key: string }>(
    request,
    orgSlug,
    "API_KEY_CREATE",
    { name: "full", permissions: { "*": ["*"] } },
  );
  const withKey = await newApiContext(playwright);
  const path = `/api/${orgSlug}/connections/${connectionId}/oauth-token`;
  const data = { accessToken: "provider_token_e2e", expiresIn: 3600 };

  const byKey = await withKey.post(path, {
    data,
    headers: { Authorization: `Bearer ${key}` },
  });
  expect(byKey.ok()).toBe(true);
  expect(await byKey.json()).toMatchObject({
    success: true,
    grant: { granted: false, grantee: null },
  });
  const byOwner = await request.post(path, { data });
  expect(byOwner.ok()).toBe(true);
  expect(await byOwner.json()).toMatchObject({
    success: true,
    grant: { granted: true, grantee: { name: "E2E Bot" } },
  });
  await withKey.dispose();
});

test("someone outside the org gets an unavailable link, not the connection", async ({
  authedPage: { page },
  playwright,
}) => {
  const owner = await newApiContext(playwright);
  const other = await signUpViaApi(owner);
  const connectionId = await registryConnection(owner, other.orgSlug);

  await page.goto(`/connect-app/${other.orgSlug}/${connectionId}`);
  await expect(
    page.getByRole("heading", { name: "Link unavailable" }),
  ).toBeVisible();
  await expect(
    page.getByText("You aren't a member of the organization this link is for."),
  ).toBeVisible();
  await expect(page.getByText("Example App")).toHaveCount(0);
  await owner.dispose();
});

test("a claim that hands no org over leaves someone outside the org outside", async ({
  authedPage: { page },
  playwright,
}) => {
  const owner = await newApiContext(playwright);
  const other = await signUpViaApi(owner);
  const connectionId = await registryConnection(owner, other.orgSlug);
  // An account nobody provisioned an org for: the claim is only the org's.
  const opened = await owner.post(
    `/api/${other.orgSlug}/internal/channel-accounts/claims`,
    {
      headers: { Authorization: "Bearer e2e-channels-service-token" },
      data: {
        channel: "whatsapp",
        account_id: `e2e-${crypto.randomUUID()}`,
        account_name: "Ana Example",
        return_url: `${getE2EAppOrigin()}/?connected=1`,
      },
    },
  );
  expect(opened.ok()).toBe(true);
  const { id } = (await opened.json()) as { id: string };

  await page.goto(`/connect-app/${other.orgSlug}/${connectionId}?claim=${id}`);
  await expect(
    page.getByRole("heading", { name: "Link unavailable" }),
  ).toBeVisible();
  // A claim still live: membership is the problem, not the link's age.
  await expect(
    page.getByText("You aren't a member of the organization this link is for."),
  ).toBeVisible();
  await expect(page.getByText("Example App")).toHaveCount(0);
  // Refused without being spent: the org's members can still use it.
  const { claim } = await callSelfMcpTool<{ claim: unknown }>(
    owner,
    other.orgSlug,
    "CHANNEL_ACCOUNT_CLAIM_GET",
    { id },
  );
  expect(claim).not.toBeNull();
  await owner.dispose();
});

test("a claim that expired tells someone outside the org to ask for a new link", async ({
  authedPage: { page },
  playwright,
}) => {
  const owner = await newApiContext(playwright);
  const other = await signUpViaApi(owner);
  const connectionId = await registryConnection(owner, other.orgSlug);
  const id = await expiredClaim(owner, other.orgSlug);

  for (const link of [
    `/connect-app/${other.orgSlug}/${connectionId}?claim=${id}`,
    `/connect-repo/${other.orgSlug}/github?claim=${id}`,
  ]) {
    await page.goto(link);
    await expect(
      page.getByRole("heading", { name: "Link unavailable" }),
    ).toBeVisible();
    await expect(
      page.getByText(
        "This link has expired or was already used. Ask for a new one in the chat.",
      ),
    ).toBeVisible();
    await expect(page.getByText("You aren't a member")).toHaveCount(0);
  }
  await owner.dispose();
});

test("a claim that expired tells someone signed out so, and a member can still sign in", async ({
  page,
  playwright,
}) => {
  const owner = await newApiContext(playwright);
  const other = await signUpViaApi(owner);
  const id = await expiredClaim(owner, other.orgSlug);

  const link = `/connect-repo/${other.orgSlug}/github?claim=${id}`;
  await page.goto(link);
  await expect(
    page.getByRole("heading", { name: "Link unavailable" }),
  ).toBeVisible();
  await expect(
    page.getByText(
      "This link has expired or was already used. Ask for a new one in the chat, or sign in if you're a member of this organization.",
    ),
  ).toBeVisible();

  await page.getByRole("link", { name: "Sign in to Studio" }).click();
  await expect(page).toHaveURL(
    (url) => url.pathname === "/login" && url.searchParams.get("next") === link,
  );
  await signIn(page, other.email);
  await expect(page).toHaveURL(
    (url) => url.pathname === `/connect-repo/${other.orgSlug}/github`,
  );
  await expect(
    page.getByRole("heading", { name: "Connect GitHub" }),
  ).toBeVisible();
  await owner.dispose();
});

test("a claim for an org Studio provisioned offers to sign in as its number and spends nothing by itself", async ({
  authedPage: { page, user },
  playwright,
}) => {
  const service = await newApiContext(playwright);
  const { org, phone, claim: id } = await provisionedClaim(service);

  await page.goto(`/connect-app/${org.org_slug}/conn_example?claim=${id}`);
  const masked = `+55 ••• ${phone.slice(-4)}`;
  // Signed in as someone else: the link signs in as the number's own user,
  // and only its button does.
  await expect(
    page.getByRole("heading", { name: `Continue as ${masked}` }),
  ).toBeVisible();
  await expect(
    page.getByRole("button", { name: `Continue as ${masked}` }),
  ).toBeVisible();
  // Or take the org, which the next screen explains and only its own button
  // does.
  await page.getByRole("button", { name: /Link to my account/ }).click();
  await expect(
    page.getByRole("heading", { name: `Link ${masked} to your account` }),
  ).toBeVisible();
  await expect(
    page.getByRole("button", { name: "Link to my account", exact: true }),
  ).toBeVisible();

  const check = await connectDevDb();
  try {
    const { rows: claims } = await check.query(
      "SELECT used_at FROM channel_account_claims WHERE id = encode(sha256(convert_to($1, 'UTF8')), 'hex')",
      [id],
    );
    expect(claims).toEqual([{ used_at: null }]);
    const { rows: members } = await check.query(
      `SELECT "userId" AS user_id, role FROM member WHERE "organizationId" = $1 AND role = 'owner'`,
      [org.org_id],
    );
    expect(members).toEqual([{ user_id: org.user_id, role: "owner" }]);
    const { rows: mine } = await check.query(
      `SELECT 1 FROM member WHERE "organizationId" = $1 AND "userId" = $2`,
      [org.org_id, user.userId],
    );
    expect(mine).toEqual([]);
  } finally {
    await check.end();
  }
  await service.dispose();
});

test("signed out, a person signs up with an account of their own, comes back and links the number to it", async ({
  page,
  playwright,
}) => {
  const service = await newApiContext(playwright);
  const { org, phone, claim } = await provisionedClaim(service);
  const masked = `+55 ••• ${phone.slice(-4)}`;
  const link = `/connect-repo/${org.org_slug}/github?claim=${claim}`;

  await page.goto(link);
  await expect(
    page.getByRole("button", { name: `Continue as ${masked}` }),
  ).toBeVisible();
  await page
    .getByRole("button", { name: "Sign in with my Studio account" })
    .click();
  await expect(page).toHaveURL(
    (url) =>
      url.pathname === "/login" &&
      url.searchParams.get("next") === `${link}&takeover=true`,
  );
  // Their first time in Studio: nothing comes between the sign-up and the
  // link, which opens where they left it.
  const user = await signUp(page, { fromCurrentPage: true });
  await expect(
    page.getByRole("heading", { name: `Link ${masked} to your account` }),
  ).toBeVisible();

  const db = await connectDevDb();
  try {
    /** Who owns the org, and whose the number is. */
    const holders = async () =>
      (
        await db.query(
          `SELECT o.email AS owner, a.email AS account
           FROM member m JOIN "user" o ON o.id = m."userId",
             channel_accounts c JOIN "user" a ON a.id = c.user_id
           WHERE m."organizationId" = $1 AND m.role = 'owner'
             AND c.organization_id = $1 AND c.account_id = $2`,
          [org.org_id, phone],
        )
      ).rows;
    // Coming back links nothing by itself.
    expect(await holders()).not.toContainEqual(
      expect.objectContaining({ owner: user.email }),
    );
    await page
      .getByRole("button", { name: "Link to my account", exact: true })
      .click();
    // The link goes on where it was, in the organization that is theirs now.
    await expect(
      page.getByRole("heading", { name: "Connect GitHub" }),
    ).toBeVisible();
    expect(await holders()).toEqual([
      { owner: user.email, account: user.email },
    ]);
  } finally {
    await db.end();
  }
  await service.dispose();
});

test("already signed in as the number, a later link also leads to an account of the person's own", async ({
  page,
  playwright,
}) => {
  const service = await newApiContext(playwright);
  const { org, phone, claim } = await provisionedClaim(service);
  const masked = `+55 ••• ${phone.slice(-4)}`;
  const path = `/connect-repo/${org.org_slug}/github`;
  const own = page.getByRole("button", {
    name: "Sign in with my Studio account",
  });

  await page.goto(`${path}?claim=${claim}`);
  await page.getByRole("button", { name: `Continue as ${masked}` }).click();
  await expect(page.getByText(`You're signed in as ${masked}.`)).toBeVisible();
  // That claim is spent: this page can't lead to another account.
  await expect(own).toHaveCount(0);

  const link = `${path}?claim=${await openClaim(service, org.org_slug, phone)}`;
  await page.goto(link);
  await expect(page.getByText(`You're signed in as ${masked}.`)).toBeVisible();
  // The number is this user's already.
  await expect(page.getByText(/^Connecting also links/)).toHaveCount(0);
  await own.click();
  // Out of the number's session, or the login would send them straight back.
  await expect(page).toHaveURL(
    (url) =>
      url.pathname === "/login" &&
      url.searchParams.get("next") === `${link}&takeover=true`,
  );
  await signUp(page, { fromCurrentPage: true });
  await expect(
    page.getByRole("heading", { name: `Link ${masked} to your account` }),
  ).toBeVisible();
  await service.dispose();
});

test("a permission request's claim signs in as the number, and only the page's own button approves", async ({
  page,
  playwright,
}) => {
  const service = await newApiContext(playwright);
  const { org, phone, claim } = await provisionedClaim(service);
  const id = `prq_${crypto.randomUUID()}`;
  const db = await connectDevDb();
  try {
    await db.query(
      `INSERT INTO permission_requests
         (id, organization_id, requester_user_id, kind, permissions, reason, target_role, expires_at)
       SELECT $1, $2, m."userId", 'role_grant', '{"self":["CHANGE_REQUEST_MERGE"]}',
         'Publish what you approve', 'bot-extras', now() + interval '1 hour'
       FROM member m JOIN "user" u ON u.id = m."userId"
       WHERE m."organizationId" = $2 AND u.email = 'dex@deco.bot'`,
      [id, org.org_id],
    );
    const request = async () =>
      (
        await db.query(
          "SELECT status, decided_by FROM permission_requests WHERE id = $1",
          [id],
        )
      ).rows;
    const link = `/permission-request/${org.org_slug}/${id}`;

    await page.goto(`${link}?claim=${claim}`);
    await page
      .getByRole("button", { name: `Continue as +55 ••• ${phone.slice(-4)}` })
      .click();
    // Signed in, on the same page without the spent claim: still to decide.
    await expect(page).toHaveURL(
      (url) => url.pathname === link && url.search === "",
    );
    const approve = page.getByRole("button", { name: /^Add to / });
    await expect(approve).toBeVisible();
    expect(await request()).toEqual([{ status: "pending", decided_by: null }]);

    await approve.click();
    await expect(page.getByText("Approved", { exact: true })).toBeVisible();
    expect(await request()).toEqual([
      { status: "approved", decided_by: org.user_id },
    ]);
  } finally {
    await db.end();
  }
  await service.dispose();
});

test("the OAuth callback sends a same-tab flow back to its link, which spends it", async ({
  authedPage: { page, orgSlug },
}) => {
  const request = page.context().request;
  const connectionId = await registryConnection(request, orgSlug);
  const link = `/connect-app/${orgSlug}/${connectionId}`;
  const state = crypto.randomUUID();

  await page.goto(link);
  await expect(
    page.getByRole("heading", { name: "Example App connected" }),
  ).toBeVisible();
  // What redirect mode leaves behind before the page goes to the provider.
  await page.evaluate(
    ({ state, link, connectionId, orgSlug }) => {
      localStorage.setItem(
        `mcp:oauth:redirect:${state}`,
        JSON.stringify({
          serverUrl: `${location.origin}/api/${orgSlug}/mcp/${connectionId}`,
          redirectUrl: `${location.origin}/oauth/callback`,
          returnTo: link,
          codeVerifier: "verifier",
          clientInfo: { client_id: "client" },
          createdAt: Date.now(),
        }),
      );
    },
    { state, link, connectionId, orgSlug },
  );

  await page.goto(`/oauth/callback?code=provider-code&state=${state}`);
  await expect(page).toHaveURL(
    (url) =>
      url.pathname === link && url.searchParams.get("oauth_state") === state,
  );
  await expect
    .poll(() =>
      page.evaluate(
        (key) => localStorage.getItem(key),
        `mcp:oauth:redirect:${state}`,
      ),
    )
    .toBeNull();
});
