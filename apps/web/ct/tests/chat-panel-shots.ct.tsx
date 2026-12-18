/** Throwaway: PR screenshots of the Replies section's allowlist mode. */
import { expect, test } from "@playwright/experimental-ct-react";
import type { Page } from "@playwright/test";
import { ChatPanelHarness } from "../harness/chat-panel-harness";

test.use({ locale: "en-US", viewport: { width: 720, height: 1400 } });

const OUT = process.env.SHOTS_DIR ?? "/tmp/shots";

async function serve(page: Page, setup: Record<string, unknown>) {
  await page.route(
    (url) => url.hostname !== "localhost" && url.hostname !== "127.0.0.1",
    (route) => route.abort(),
  );
  await page.route("**/api/**", (route) =>
    route.fulfill({ status: 404, json: { error: "not stubbed" } }),
  );
  await page.route("**/api/auth/**", (route) => route.fulfill({ json: null }));
  await page.route("**/api/example/tools/CHANNELS_ACTION_CALL", (route) =>
    route.fulfill({ json: { result: setup } }),
  );
}

const base = {
  webhook_url:
    "https://studio.example.com/api/_channels/native/chat/conn_chat/webhook",
  bot_saved: true,
  bot_id: "0123456789abcdef",
  reader_connected: true,
  reader_connected_by: null,
  reader_connected_at: null,
  welcome_message: null,
  allowed_email_domains: ["example.com"],
};

async function shoot(page: Page, name: string, dark = false) {
  if (dark) {
    await page.evaluate(() => document.documentElement.classList.add("dark"));
  }
  await page.waitForTimeout(300);
  await page.getByTestId("shot").screenshot({ path: `${OUT}/${name}.png` });
}

test("room mode (default)", async ({ mount, page }) => {
  await serve(page, { ...base, allowlist_mode: "room" });
  await mount(<ChatPanelHarness />);
  await expect(
    page.getByRole("radio", { name: "Everyone in the room" }),
  ).toBeChecked();
  await shoot(page, "01-room-mode");
});

test("author mode", async ({ mount, page }) => {
  await serve(page, { ...base, allowlist_mode: "author" });
  await mount(<ChatPanelHarness />);
  await expect(
    page.getByRole("radio", { name: "Whoever wrote the line" }),
  ).toBeChecked();
  await shoot(page, "02-author-mode");
});

test("room mode, more than 10 domains and no reader", async ({
  mount,
  page,
}) => {
  await serve(page, {
    ...base,
    reader_connected: false,
    allowed_email_domains: Array.from(
      { length: 11 },
      (_, i) => `example${i + 1}.com`,
    ),
    allowlist_mode: "room",
  });
  await mount(<ChatPanelHarness />);
  await expect(page.getByText("With more than 10 domains")).toBeVisible();
  await shoot(page, "03-room-no-reader");
});

test("room mode, dark", async ({ mount, page }) => {
  await serve(page, { ...base, allowlist_mode: "room" });
  await mount(<ChatPanelHarness />);
  await expect(
    page.getByRole("radio", { name: "Everyone in the room" }),
  ).toBeChecked();
  await shoot(page, "04-room-mode-dark", true);
});
