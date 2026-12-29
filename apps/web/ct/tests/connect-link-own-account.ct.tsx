/**
 * A bot's link that signs in as its WhatsApp number, for a person who would
 * rather use a Studio account of their own: the login, back to the link, and
 * the button that hands them the organization. The API is answered here, at
 * the network edge.
 */
import { expect, test } from "@playwright/experimental-ct-react";
import type { Page } from "@playwright/test";
import { ConnectLinkHarness } from "../harness/connect-link-harness";

test.use({ locale: "en-US" });

const LINK = "/connect-app/acme/conn_1?claim=chc_example";
/** The link as the login returns to it for someone who chose their account. */
const BACK = `${LINK}&takeover=true`;

const CLAIM = "/api/_me/channel-claims/chc_example";
const NUMBER = {
  channel: "whatsapp",
  account: "+55 ••• 1234",
  organization: { slug: "acme", name: "Acme" },
};

async function serve(
  page: Page,
  person: "signed out" | "signed in" | "another number",
) {
  const now = "2026-12-01T00:00:00.000Z";
  let signedOut = person === "signed out";
  // Last registered wins, so the catch-alls go first.
  await page.route("**/api/**", (route) =>
    route.fulfill({ status: 404, json: { error: "not stubbed" } }),
  );
  await page.route("**/api/auth/**", (route) => route.fulfill({ json: null }));
  await page.route("**/api/auth/get-session", (route) =>
    route.fulfill({
      json: signedOut
        ? null
        : {
            session: {
              id: "ses_1",
              userId: "user_1",
              expiresAt: "2099-01-01T00:00:00.000Z",
              createdAt: now,
              updatedAt: now,
            },
            user: {
              id: "user_1",
              email:
                person === "another number"
                  ? "whatsapp.5521900005678@channels.deco.bot"
                  : "ana@example.com",
              emailVerified: true,
              name: "Ana",
              createdAt: now,
              updatedAt: now,
            },
          },
    }),
  );
  await page.route("**/api/auth/sign-out", (route) => {
    signedOut = true;
    return route.fulfill({ json: { success: true } });
  });
  await page.route(
    (url) => url.pathname === `${CLAIM}/sign-in`,
    (route) =>
      route.fulfill({
        json: {
          signIn: true,
          ...NUMBER,
          connection: { title: "Example App", icon: null },
        },
      }),
  );
  await page.route(
    (url) => url.pathname === CLAIM,
    (route) => route.fulfill({ json: { takeover: true, ...NUMBER } }),
  );
}

test("signed out, the link also offers to sign in with the person's own account", async ({
  mount,
  page,
}) => {
  await serve(page, "signed out");
  await mount(<ConnectLinkHarness href={LINK} />);

  await expect(
    page.getByRole("button", { name: "Continue as +55 ••• 1234" }),
  ).toBeVisible();
  // Session replay records the page, and the claim signs in by itself.
  expect(await page.content()).not.toContain("chc_example");
  await page
    .getByRole("button", { name: "Sign in with my Studio account" })
    .click();
  // The login returns to this same link, saying what was chosen.
  await expect(page.getByText(BACK, { exact: true })).toBeVisible();
});

test("signed in as another number, the same choice signs that number out first", async ({
  mount,
  page,
}) => {
  await serve(page, "another number");
  await mount(<ConnectLinkHarness href={LINK} />);

  await expect(
    page.getByText("This signs you out of +55 ••• 5678."),
  ).toBeVisible();
  await page
    .getByRole("button", { name: "Sign in with my Studio account" })
    .click();
  await expect(page.getByText(BACK, { exact: true })).toBeVisible();
});

test("back from that login, the screen that links the number opens, and only its button does it", async ({
  mount,
  page,
}) => {
  await serve(page, "signed in");
  let accepted = 0;
  await page.route(
    (url) => url.pathname === `${CLAIM}/accept`,
    (route) => {
      accepted++;
      return route.fulfill({ status: 409, json: { error: "Already used." } });
    },
  );
  await page.route(
    (url) => url.pathname === CLAIM,
    (route) =>
      route.fulfill({ json: { takeover: true, cleared: true, ...NUMBER } }),
  );
  await mount(<ConnectLinkHarness href={BACK} />);

  await expect(
    page.getByRole("heading", { name: "Link +55 ••• 1234 to your account" }),
  ).toBeVisible();
  await expect(
    page.getByText(/^Connections and automations made in Studio as/),
  ).toBeVisible();
  // Anyone can write that address: opening it changes nothing.
  expect(accepted).toBe(0);
  await page.getByRole("button", { name: "Link to my account" }).click();
  await expect(page.getByText("Already used.")).toBeVisible();
  expect(accepted).toBe(1);
});

test("someone the link can't go to is one step away from its other way in", async ({
  mount,
  page,
}) => {
  await serve(page, "signed in");
  await page.route(
    (url) => url.pathname === CLAIM,
    (route) =>
      route.fulfill({
        json: { takeover: true, refused: "It belongs to another.", ...NUMBER },
      }),
  );
  await mount(<ConnectLinkHarness href={BACK} />);

  await expect(page.getByText("It belongs to another.")).toBeVisible();
  await page.getByRole("button", { name: "Go back" }).click();
  await expect(
    page.getByRole("button", { name: "Continue as +55 ••• 1234" }),
  ).toBeVisible();
});

test("a claim spent or replaced during that login asks for a new link", async ({
  mount,
  page,
}) => {
  await serve(page, "signed in");
  await page.route(
    (url) => url.pathname.startsWith(CLAIM),
    (route) => route.fulfill({ status: 409, json: { error: "used" } }),
  );
  await mount(<ConnectLinkHarness href={BACK} />);

  await expect(
    page.getByText(
      "This link has expired or was already used. Ask for a new one in the chat.",
    ),
  ).toBeVisible();
});

test("signed out, a link that already says so still asks", async ({
  mount,
  page,
}) => {
  await serve(page, "signed out");
  await mount(<ConnectLinkHarness href={BACK} />);

  await expect(
    page.getByRole("button", { name: "Continue as +55 ••• 1234" }),
  ).toBeVisible();
  await expect(
    page.getByRole("button", { name: "Sign in with my Studio account" }),
  ).toBeVisible();
});
