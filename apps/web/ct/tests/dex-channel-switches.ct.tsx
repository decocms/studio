/**
 * Where the built-in Dex answers, set from its starters. The API is answered
 * here, at the network edge, keeping the org's entries as the server does.
 */
import { expect, test } from "@playwright/experimental-ct-react";
import type { Page } from "@playwright/test";
import {
  ChannelTriggerDialogHarness,
  DexChannelSwitchesHarness,
} from "../harness/dex-channel-switches-harness";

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
  /** Dex's starters beside its own. */
  starters: Starter[];
  /** Each connection's conversations; null: they can't be read. */
  conversations:
    | { id: string; display_title: string; visibility: string }[]
    | null;
}

interface Starter {
  id: string;
  connection_id: string;
  params: Record<string, unknown>;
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
  starters: [],
  conversations: [
    { id: "group-1", display_title: "Team", visibility: "internal" },
    { id: "group-2", display_title: "Acme store", visibility: "external" },
  ],
  ...over,
});

const CREATED = "2026-12-01T00:00:00.000Z";

const automation = (w: World) => ({
  id: "auto_dex_org",
  name: "Dex",
  active: true,
  created_by: "user_dex",
  created_at: CREATED,
  updated_at: CREATED,
  virtual_mcp_id: "vir_1",
  system_key: "dex",
  messages: [],
  models: {},
  tools: null,
  maxAgentSteps: null,
  temperature: 0.5,
  tool_call: null,
  triggers: [
    { id: "trg_own", connection_id: null, params: { conversation: true } },
    ...w.starters,
  ].map((s) => ({
    type: "channel_trigger",
    cron_expression: null,
    event_type: "message",
    last_run_at: null,
    api_key_id: null,
    column_key: null,
    from: null,
    created_at: CREATED,
    ...s,
  })),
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
  warnings: [
    ...(w.entries.get("whatsapp") ? ["whatsapp message is on"] : []),
    ...w.starters
      .filter((s) => s.connection_id === "chan_wpp")
      .map((s) => `${s.id} is on whatsapp`),
  ],
});

async function serve(page: Page, w: World) {
  const tool = <T,>(name: string, answer: (input: T) => unknown) =>
    page.route(`**/api/acme/tools/${name}`, async (route) => {
      const json = answer((route.request().postDataJSON() ?? {}) as T);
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
  await tool("CHANNELS_EVENT_LIST", () => ({
    events: [
      {
        type: "message",
        label: "Message",
        description: "A message in a conversation.",
        conversational: true,
        conversation_optional: true,
        addressed_any: false,
        params_schema: {},
      },
    ],
  }));
  await tool(
    "CHANNELS_CONVERSATION_LIST",
    () =>
      w.conversations && { conversations: w.conversations, next_cursor: null },
  );
  await tool("AUTOMATION_GET", () => ({ automation: automation(w) }));
  await tool<Omit<Starter, "id">>("AUTOMATION_TRIGGER_ADD", (added) => {
    const id = `trg_${w.starters.length + 1}`;
    w.starters.push({
      id,
      connection_id: added.connection_id,
      params: added.params,
    });
    return {
      id,
      automation_id: "auto_dex_org",
      type: "channel_trigger",
      created_at: CREATED,
      webhook: null,
    };
  });
  await tool<{ trigger_id: string }>("AUTOMATION_TRIGGER_REMOVE", (removed) => {
    w.starters = w.starters.filter((s) => s.id !== removed.trigger_id);
    return { success: true };
  });
  await tool("AUTOMATION_DEX_CHANNELS_GET", () => view(w));
  await tool<Change>("AUTOMATION_DEX_CHANNELS_SET", (change) => {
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

test("Dex is set to answer only in some groups of a connection, and that is removed", async ({
  mount,
  page,
}) => {
  const w = world();
  await serve(page, w);
  await mount(<DexChannelSwitchesHarness />);

  await page.getByRole("button", { name: "Add Starter" }).click();
  const dialog = page.getByRole("dialog");
  await dialog.getByRole("combobox").click();
  await page.getByRole("option", { name: "Support" }).click();
  // Always a conversation: nothing to switch.
  await expect(dialog.getByRole("switch")).toHaveCount(0);
  // None picked isn't all of them: it must name some.
  const pick = dialog.getByRole("button", { name: "Select conversations" });
  const add = dialog.getByRole("button", { name: "Add starter" });
  await expect(pick).toBeVisible();
  await expect(add).toBeDisabled();
  await pick.click();
  await expect(
    page.getByRole("option", { name: "Acme store · External" }),
  ).toBeVisible();
  await page.getByRole("option", { name: "Team" }).click();
  await page.keyboard.press("Escape");
  await add.click();

  const card = page.getByText("Message · Support");
  await expect(card).toBeVisible();
  await expect(page.getByText("1 conversation")).toBeVisible();
  expect(w.starters).toEqual([
    {
      id: "trg_1",
      connection_id: "chan_wpp",
      params: { conversation: true, conversation_ids: ["group-1"] },
    },
  ]);
  // WhatsApp's own bot still answers there.
  await expect(page.getByText("get two answers")).toBeVisible();
  await expect(
    page.getByRole("switch", { name: "WhatsApp" }),
  ).not.toBeChecked();

  await page.getByRole("button", { name: "Remove starter" }).click();
  await page.getByRole("button", { name: "Remove", exact: true }).click();
  await expect(card).toHaveCount(0);
  await expect(page.getByText("get two answers")).toHaveCount(0);
  expect(w.starters).toEqual([]);
});

test("a starter of Dex isn't added when the conversations can't be read", async ({
  mount,
  page,
}) => {
  await serve(page, world({ conversations: null }));
  await mount(<DexChannelSwitchesHarness />);

  await page.getByRole("button", { name: "Add Starter" }).click();
  const dialog = page.getByRole("dialog");
  await dialog.getByRole("combobox").click();
  await page.getByRole("option", { name: "Support" }).click();
  await expect(
    dialog.getByText("Couldn't load the conversations"),
  ).toBeVisible();
  await expect(
    dialog.getByRole("button", { name: "Add starter" }),
  ).toBeDisabled();
});

test("any other automation's starter may take every conversation", async ({
  mount,
  page,
}) => {
  await serve(page, world());
  await mount(<ChannelTriggerDialogHarness />);

  const dialog = page.getByRole("dialog");
  await dialog.getByRole("combobox").click();
  await page.getByRole("option", { name: "Support" }).click();
  await expect(
    dialog.getByRole("button", { name: "All conversations" }),
  ).toBeVisible();
  await expect(
    dialog.getByRole("button", { name: "Add starter" }),
  ).toBeEnabled();
});

test("a direct chat's starter is shown and can't be removed", async ({
  mount,
  page,
}) => {
  await serve(
    page,
    world({
      starters: [
        {
          id: "trg_dm",
          connection_id: "chan_wpp",
          params: {
            conversation: true,
            conversation_ids: ["dm-1"],
            thread_id: "thrd_1",
          },
        },
      ],
    }),
  );
  await mount(<DexChannelSwitchesHarness />);

  await expect(page.getByText("Message · Support")).toBeVisible();
  await expect(
    page.getByRole("button", { name: "Remove starter" }),
  ).toHaveCount(0);
});
