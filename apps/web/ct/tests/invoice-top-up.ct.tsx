/**
 * AI credits on invoice: shown only to orgs deco enabled, with the fee and the
 * total before confirming. Purchases stack until billed, so one waiting shows
 * its total and only the amounts that still fit under US$ 250 are offered.
 */
import { expect, test } from "@playwright/experimental-ct-react";
import type { Page } from "@playwright/test";
import { InvoiceTopUpHarness } from "../harness/invoice-top-up-harness";

test.use({ locale: "en-US" });

/** Screenshots for review, only when asked: CT_SHOT_DIR=/path bun run test:ct.
 *  Not a visual assertion — CI has no baselines and fonts differ per OS. */
async function shot(page: Page, name: string) {
  const dir = process.env.CT_SHOT_DIR;
  if (dir)
    await page.getByTestId("card").screenshot({ path: `${dir}/${name}.png` });
}

interface World {
  available: boolean;
  pending: { priceCents: number; createdAt: string } | null;
  /** How much more credit fits; the tool returns 25000 minus what waits. */
  roomCents?: number;
  calls: { tool: string; input: Record<string, unknown> }[];
}

async function serve(page: Page, w: World) {
  await page.route(
    (url) => url.hostname !== "localhost" && url.hostname !== "127.0.0.1",
    (route) => route.abort(),
  );
  await page.route("**/api/**", (route) =>
    route.fulfill({ status: 404, json: { error: "not stubbed" } }),
  );
  await page.route("**/api/auth/**", (route) => route.fulfill({ json: null }));
  await page.route("**/api/acme/tools/AI_CREDITS_INVOICE_STATUS", (route) =>
    route.fulfill({
      json: {
        available: w.available,
        feePercent: 15,
        pending: w.pending,
        roomCents: w.roomCents ?? 25000,
      },
    }),
  );
  await page.route("**/api/acme/tools/AI_CREDITS_INVOICE_TOPUP", (route) => {
    const input = (route.request().postDataJSON() ?? {}) as Record<
      string,
      unknown
    >;
    w.calls.push({ tool: "AI_CREDITS_INVOICE_TOPUP", input });
    w.pending = { priceCents: 5750, createdAt: "2026-12-04T12:00:00.000Z" };
    return route.fulfill({
      json: { creditCents: 5000, priceCents: 5750, feePercent: 15 },
    });
  });
}

test("an enabled org sees the fee and the total before it confirms", async ({
  mount,
  page,
}) => {
  const w: World = { available: true, pending: null, calls: [] };
  await serve(page, w);
  const c = await mount(<InvoiceTopUpHarness />);
  await expect(c.getByText("Add to my invoice")).toBeVisible();
  await c.getByRole("button", { name: "US$ 50" }).click();
  await expect(c.getByText("US$ 50.00 + 15% fee = US$ 57.50")).toBeVisible();
  await expect(
    c.getByText(
      "US$ 50.00 of AI credits now. US$ 57.50 goes on your next deco invoice. No card needed.",
    ),
  ).toBeVisible();
  await shot(page, "studio-2-confirm");
  await c.getByRole("button", { name: "Add to invoice" }).click();
  await expect.poll(() => w.calls.length).toBe(1);
  expect(w.calls[0]?.input).toEqual({ creditCents: 5000 });
  await page.waitForTimeout(400);
  await page.screenshot({
    path: process.env.CT_SHOT_DIR
      ? `${process.env.CT_SHOT_DIR}/studio-3-done.png`
      : undefined,
  });
});

test("the credits dialog offers the card and, for an enabled org, the invoice", async ({
  mount,
  page,
}) => {
  await serve(page, { available: true, pending: null, calls: [] });
  const c = await mount(<InvoiceTopUpHarness picker />);
  await expect(c.getByText("Add to my invoice")).toBeVisible();
  await shot(page, "studio-1-picker");
});

test("a purchase waiting stacks: only the amounts that still fit are offered", async ({
  mount,
  page,
}) => {
  await serve(page, {
    available: true,
    pending: { priceCents: 5750, createdAt: "2026-12-04T12:00:00.000Z" },
    roomCents: 20000,
    calls: [],
  });
  const c = await mount(<InvoiceTopUpHarness />);
  await expect(
    c.getByText(
      "US$ 57.50 is already waiting for your next invoice. Anything you add now goes on top.",
    ),
  ).toBeVisible();
  await expect(c.getByRole("button", { name: "US$ 100" })).toBeVisible();
  await expect(c.getByRole("button", { name: "US$ 250" })).toHaveCount(0);
  await shot(page, "studio-4-pending");
});

test("an org at the cap is told to wait for the invoice", async ({
  mount,
  page,
}) => {
  await serve(page, {
    available: true,
    pending: { priceCents: 28750, createdAt: "2026-12-04T12:00:00.000Z" },
    roomCents: 0,
    calls: [],
  });
  const c = await mount(<InvoiceTopUpHarness />);
  await expect(
    c.getByText(
      "You have US$ 250 waiting for your invoice. You can add more after it is billed.",
    ),
  ).toBeVisible();
  await expect(c.getByRole("button", { name: "US$ 20" })).toHaveCount(0);
});

test("an org deco did not enable sees nothing", async ({ mount, page }) => {
  await serve(page, { available: false, pending: null, calls: [] });
  const c = await mount(<InvoiceTopUpHarness />);
  await page.waitForTimeout(300);
  await expect(c.getByText("Add to my invoice")).toHaveCount(0);
});
