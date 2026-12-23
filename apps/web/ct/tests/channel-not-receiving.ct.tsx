/**
 * A conversation the connected account stopped receiving (it left the group,
 * or its number is disconnected): its row is marked, and opening it says since
 * when. The API is answered here, at the network edge, with synthetic rows.
 */
import { expect, test } from "@playwright/experimental-ct-react";
import type { Page } from "@playwright/test";
import { ChannelThreadsHarness } from "../harness/channel-threads-harness";

test.use({ locale: "en-US" });

const MARK = "The connected account isn't receiving this conversation";
/** What the source itself says of the conversation, shown beside ours. */
const FROM_SOURCE = "Only what Studio stored is shown.";

const conversation = (
  id: string,
  title: string,
  not_receiving_since: string | null,
) => ({
  connection_id: "chan_example",
  id,
  kind: "group",
  title,
  parent_id: null,
  space: null,
  started_at: null,
  last_message_at: "2026-12-04T15:00:00.000Z",
  not_receiving_since,
  visibility: "internal",
  labels: [],
});

const CONVERSATIONS = [
  conversation("left@g.us", "Example store", "2026-12-04T15:00:00.000Z"),
  conversation("active@g.us", "Example suppliers", null),
];

async function serve(page: Page) {
  await page.route(
    (url) => url.hostname !== "localhost" && url.hostname !== "127.0.0.1",
    (route) => route.abort(),
  );
  await page.route("**/api/**", (route) =>
    route.fulfill({ status: 404, json: { error: "not stubbed" } }),
  );
  await page.route("**/api/auth/**", (route) => route.fulfill({ json: null }));
  await page.route("**/api/auth/custom/my-capabilities/acme", (route) =>
    route.fulfill({ json: { role: "owner", capabilities: {} } }),
  );
  await page.route("**/api/acme/tools/CHANNELS_CONVERSATION_LIST", (route) => {
    const { conversation_id: id } = (route.request().postDataJSON() ?? {}) as {
      conversation_id?: string;
    };
    return route.fulfill({
      json: {
        conversations: CONVERSATIONS.filter((c) => !id || c.id === id),
        next_cursor: null,
      },
    });
  });
  await page.route("**/api/acme/tools/CHANNELS_MESSAGE_LIST", (route) =>
    route.fulfill({
      json: { messages: [], next_before: null, notice: FROM_SOURCE },
    }),
  );
}

test.beforeEach(async ({ page }) => {
  await page.clock.setFixedTime(new Date("2026-12-07T15:00:00.000Z"));
  await serve(page);
});

test("its row is marked, and opening it says since when", async ({
  mount,
  page,
}) => {
  await mount(
    <ChannelThreadsHarness source="whatsapp" conversationId="left@g.us" />,
  );
  const row = page.getByRole("button", { name: /Example store/ });
  await expect(row.getByTitle(MARK)).toBeVisible();
  await expect(row).toHaveAccessibleName(new RegExp(MARK));
  await expect(page.getByRole("alert")).toHaveText([
    /stopped receiving this conversation 3 days ago\./,
    FROM_SOURCE,
  ]);
});

test("one it receives has neither", async ({ mount, page }) => {
  await mount(
    <ChannelThreadsHarness source="whatsapp" conversationId="active@g.us" />,
  );
  const row = page.getByRole("button", { name: /Example suppliers/ });
  await expect(row).toBeVisible();
  await expect(row.getByTitle(MARK)).toHaveCount(0);
  await expect(page.getByRole("alert")).toHaveText([FROM_SOURCE]);
});
