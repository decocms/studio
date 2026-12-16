/**
 * Threads in a Google Chat space: a reply folds under the message that
 * started its thread, which keeps its place with "N replies · Last reply";
 * the thread opens beside the conversation. A reply to a thread older than
 * what is loaded shows as a stub that loads the first message. The API is
 * answered here, at the network edge, with synthetic rows.
 */
import { expect, test } from "@playwright/experimental-ct-react";
import type { Page } from "@playwright/test";
import { ChannelThreadsHarness } from "../harness/channel-threads-harness";

test.use({ locale: "en-US", timezoneId: "UTC" });

const SPACE = "spaces/space-1";

type Row = Record<string, unknown> & { id: string; ts: string };

const msg = (
  thread: string,
  n: string,
  ts: string,
  author: [string, string],
  text: string,
  over: Partial<Row> = {},
): Row => ({
  connection_id: "chan_example",
  conversation_id: SPACE,
  id: `${SPACE}/messages/${thread}.${n}`,
  author_id: author[0],
  author_name: author[1],
  ts,
  text,
  derived_text: null,
  kind: "text",
  reply_to: null,
  thread_id: `${SPACE}/threads/${thread}`,
  attachments: null,
  offset_ms: null,
  duration_ms: null,
  edited_at: null,
  deleted_at: null,
  withheld: false,
  author_avatar_path: null,
  author_avatar_url: null,
  ...over,
});

const ANA: [string, string] = ["users/1", "Ana Example"];
const BRUNO: [string, string] = ["users/2", "Bruno Example"];
const CARLA: [string, string] = ["users/3", "Carla Example"];

/** Oldest first; the page answers newest first. */
const LOADED = [
  msg(
    "copy",
    "copy",
    "2026-12-03T10:00:00.000Z",
    ANA,
    "Can someone review the onboarding copy?",
  ),
  msg(
    "copy",
    "r1",
    "2026-12-03T10:20:00.000Z",
    BRUNO,
    "On it, I'll leave comments in the doc.",
  ),
  msg(
    "lunch",
    "lunch",
    "2026-12-04T12:00:00.000Z",
    CARLA,
    "Lunch at noon on Friday?",
  ),
  msg(
    "copy",
    "r2",
    "2026-12-04T15:00:00.000Z",
    CARLA,
    "Left two notes on the pricing section.",
  ),
  msg(
    "deploy",
    "deploy",
    "2026-12-05T09:00:00.000Z",
    BRUNO,
    "Deploy is done.",
    {
      reply_to: `${SPACE}/messages/lunch.lunch`,
    },
  ),
  msg(
    "old",
    "r9",
    "2026-12-07T09:30:00.000Z",
    ANA,
    "Picking this up again: the vendor answered.",
  ),
  msg(
    "copy",
    "r3",
    "2026-12-07T11:00:00.000Z",
    BRUNO,
    "All comments addressed, ready to ship.",
  ),
];
const OLD_ROOT = msg(
  "old",
  "old",
  "2026-11-12T14:00:00.000Z",
  CARLA,
  "Which vendor do we use for the badges?",
);

const newestFirst = (rows: Row[]) =>
  [...rows].sort((a, b) => (a.ts < b.ts ? 1 : -1));

async function serve(page: Page, calls: Record<string, unknown>[]) {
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
  await page.route("**/api/acme/tools/CHANNELS_CONVERSATION_LIST", (route) =>
    route.fulfill({
      json: {
        conversations: [
          {
            connection_id: "chan_example",
            id: SPACE,
            kind: "space",
            title: "Design team",
            parent_id: null,
            space: null,
            started_at: null,
            last_message_at: "2026-12-07T11:00:00.000Z",
            visibility: "internal",
            labels: [],
          },
        ],
        next_cursor: null,
      },
    }),
  );
  await page.route("**/api/acme/tools/CHANNELS_MESSAGE_LIST", async (route) => {
    const input = (route.request().postDataJSON() ?? {}) as Record<
      string,
      unknown
    >;
    calls.push(input);
    const thread = input.thread_id as string | undefined;
    const rows = thread
      ? [...LOADED, OLD_ROOT].filter((m) => m.thread_id === thread)
      : LOADED;
    await route.fulfill({
      json: {
        messages: newestFirst(rows),
        // The conversation has older messages than these; a thread doesn't.
        next_before: thread ? null : "older",
      },
    });
  });
}

test.beforeEach(async ({ page }) => {
  await page.clock.setFixedTime(new Date("2026-12-07T15:00:00.000Z"));
});

test("a thread's replies fold under its first message and open beside it", async ({
  mount,
  page,
}) => {
  const calls: Record<string, unknown>[] = [];
  await serve(page, calls);
  await mount(<ChannelThreadsHarness source="gchat" conversationId={SPACE} />);

  const root = page.locator(`[data-message-id="${SPACE}/messages/copy.copy"]`);
  await expect(root).toContainText("Can someone review the onboarding copy?");
  const line = root.getByRole("button", { name: /3 replies/ });
  await expect(line).toContainText("Last reply 11:00");
  // The replies left the stream.
  await expect(
    page.getByText("All comments addressed, ready to ship."),
  ).toHaveCount(0);
  // A message alone in its thread reads as before, its quote too.
  await expect(
    page.getByText("Lunch at noon on Friday?").first(),
  ).toBeVisible();
  await expect(
    page.locator(`[data-message-id="${SPACE}/messages/deploy.deploy"]`),
  ).toContainText("Lunch at noon on Friday?");

  await line.click();
  const panel = page.getByRole("complementary", { name: "Thread" });
  await expect(panel).toBeVisible();
  const texts = panel.locator("[data-message-id]");
  await expect(texts).toHaveText([
    /Can someone review the onboarding copy\?/,
    /On it, I'll leave comments in the doc\./,
    /Left two notes on the pricing section\./,
    /All comments addressed, ready to ship\./,
  ]);
  expect(calls.at(-1)).toMatchObject({
    conversation_id: SPACE,
    thread_id: `${SPACE}/threads/copy`,
  });

  await panel.getByRole("button", { name: "Close thread" }).click();
  await expect(panel).toHaveCount(0);
});

test("a reply to a thread older than the loaded messages loads its first message", async ({
  mount,
  page,
}) => {
  const calls: Record<string, unknown>[] = [];
  await serve(page, calls);
  await mount(<ChannelThreadsHarness source="gchat" conversationId={SPACE} />);

  const stub = page.locator(`[data-message-id="thread:${SPACE}/threads/old"]`);
  await expect(stub).toContainText("Thread started earlier");
  await expect(stub).toContainText("1 reply");
  await expect(
    page.getByText("Picking this up again: the vendor answered."),
  ).toHaveCount(0);

  await stub.getByRole("button", { name: "Thread started earlier" }).click();
  const panel = page.getByRole("complementary", { name: "Thread" });
  await expect(panel.locator("[data-message-id]")).toHaveText([
    /Which vendor do we use for the badges\?/,
    /Picking this up again: the vendor answered\./,
  ]);
});

test("a WhatsApp group stays flat", async ({ mount, page }) => {
  const calls: Record<string, unknown>[] = [];
  await serve(page, calls);
  await mount(
    <ChannelThreadsHarness source="whatsapp" conversationId={SPACE} />,
  );
  await expect(
    page.getByText("All comments addressed, ready to ship."),
  ).toBeVisible();
  await expect(page.getByText(/replies/)).toHaveCount(0);
});
