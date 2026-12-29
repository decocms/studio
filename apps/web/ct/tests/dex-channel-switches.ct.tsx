/**
 * Where the built-in Dex answers, set from its starter. The API is answered
 * here, at the network edge, keeping the org's entries as the server does.
 */
import { expect, test } from "@playwright/experimental-ct-react";
import type { Page } from "@playwright/test";
import { DexChannelSwitchesHarness } from "../harness/dex-channel-switches-harness";

test.use({ locale: "en-US" });

interface Change {
  sources?: { source: string; event_type: string; on: boolean | null }[];
  connections?: { connection_id: string; on: boolean | null }[];
}

interface World {
  connections: { id: string; source: string; name: string }[];
  /** The org's entries, by source or connection id. */
  entries: Map<string, boolean>;
  /** Every change the page sent, in order. */
  changes: Change[];
  refuse: boolean;
}

const SOURCES = [
  { source: "whatsapp", event_type: "message", default: false },
  { source: "jira", event_type: "comment_created", default: true },
  { source: "chat", event_type: "message", default: true },
];

const world = (over: Partial<World> = {}): World => ({
  connections: [
    { id: "chan_jira", source: "jira", name: "Acme Jira" },
    { id: "chan_ops", source: "chat", name: "Ops room" },
    { id: "chan_sales", source: "chat", name: "Sales room" },
    { id: "chan_wpp", source: "whatsapp", name: "Support" },
  ],
  entries: new Map(),
  changes: [],
  refuse: false,
  ...over,
});

const view = (w: World) => ({
  automation_id: "auto_dex_org",
  active: true,
  sources: SOURCES.map((s) => {
    const override = w.entries.get(s.source) ?? null;
    return { ...s, override, on: override ?? s.default };
  }),
  connections: w.connections
    .filter((c) => w.entries.has(c.id))
    .map((c) => ({
      connection_id: c.id,
      on: w.entries.get(c.id),
      name: c.name,
      source: c.source,
      virtual: false,
    })),
  warnings: w.entries.get("whatsapp") ? ["whatsapp message is on"] : [],
});

async function serve(page: Page, w: World) {
  const tool = (name: string, answer: (input: Change) => unknown) =>
    page.route(`**/api/acme/tools/${name}`, async (route) => {
      const json = answer((route.request().postDataJSON() ?? {}) as Change);
      await route.fulfill(
        json ? { json } : { status: 500, json: { error: "refused" } },
      );
    });

  // Last registered wins, so the catch-alls go first.
  await page.route(
    (url) => url.hostname !== "localhost" && url.hostname !== "127.0.0.1",
    (route) => route.abort(),
  );
  await page.route("**/api/**", (route) =>
    route.fulfill({ status: 404, json: { error: "not stubbed" } }),
  );
  await page.route("**/api/auth/**", (route) => route.fulfill({ json: null }));
  await tool("CHANNELS_CONNECTION_LIST", () => ({
    connections: w.connections.map((c) => ({
      ...c,
      external_id: `account-of-${c.id}`,
      virtual: false,
    })),
  }));
  await tool("AUTOMATION_DEX_CHANNELS_GET", () => view(w));
  await tool("AUTOMATION_DEX_CHANNELS_SET", (change) => {
    w.changes.push(change);
    if (w.refuse) return null;
    for (const [id, on] of [
      ...(change.sources ?? []).map((s) => [s.source, s.on] as const),
      ...(change.connections ?? []).map(
        (c) => [c.connection_id, c.on] as const,
      ),
    ]) {
      if (on === null) w.entries.delete(id);
      else w.entries.set(id, on);
    }
    return view(w);
  });
}

test("a switch sets the starter, and back on the default clears it", async ({
  mount,
  page,
}) => {
  const w = world();
  await serve(page, w);
  await mount(<DexChannelSwitchesHarness />);

  const jira = page.getByRole("switch", { name: "Jira" });
  await expect(jira).toBeChecked();
  await jira.click();
  await expect(jira).not.toBeChecked();
  await jira.click();
  await expect(jira).toBeChecked();
  const written = (on: boolean | null) => ({
    sources: [{ source: "jira", event_type: "comment_created", on }],
  });
  expect(w.changes).toEqual([written(false), written(null)]);
});

test("one connection of a source is set by itself", async ({ mount, page }) => {
  const w = world();
  await serve(page, w);
  await mount(<DexChannelSwitchesHarness />);

  const sales = page.getByRole("switch", { name: "Sales room" });
  await sales.click();
  await expect(sales).not.toBeChecked();
  await expect(page.getByRole("switch", { name: "Ops room" })).toBeChecked();
  await expect(page.getByRole("switch", { name: "deco.chat" })).toBeChecked();
  // A source with one connection has no row of its own for it.
  await expect(page.getByRole("switch", { name: "Acme Jira" })).toHaveCount(0);
  expect(w.changes).toEqual([
    { connections: [{ connection_id: "chan_sales", on: false }] },
  ]);
});

test("a channel whose own bot answers says there will be two answers", async ({
  mount,
  page,
}) => {
  await serve(page, world());
  await mount(<DexChannelSwitchesHarness />);

  const note = page.getByText("get two answers");
  const whatsapp = page.getByRole("switch", { name: "WhatsApp" });
  await expect(whatsapp).not.toBeChecked();
  await expect(note).toHaveCount(0);
  await whatsapp.click();
  await expect(note).toBeVisible();
});

test("a refused change leaves the switch where it was", async ({
  mount,
  page,
}) => {
  await serve(page, world({ refuse: true }));
  await mount(<DexChannelSwitchesHarness />);

  const jira = page.getByRole("switch", { name: "Jira" });
  await jira.click();
  await expect(page.getByText("Couldn't save where Dex answers")).toBeVisible();
  await expect(jira).toBeChecked();
  await expect(jira).toBeEnabled();
});
