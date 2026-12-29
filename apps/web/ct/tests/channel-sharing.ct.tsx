/**
 * A conversation's Sharing panel on a connection the channels hub keeps.
 * Visibility is Studio's, so it is offered there like anywhere else; a label
 * the hub keeps stays locked. The API is answered here, at the network edge.
 */
import { expect, test } from "@playwright/experimental-ct-react";
import type { Page } from "@playwright/test";
import { ChannelSharingHarness } from "../harness/channel-sharing-harness";

test.use({ locale: "en-US" });

type Label = {
  key_id: string;
  key: string;
  value_id: string;
  value: string;
  source: "manual" | "ingest";
  by_rule?: boolean;
};

interface World {
  role: "owner" | "user";
  visibility: "internal" | "external";
  /** Whether a person set the visibility. */
  byPerson: boolean;
  labels: Label[];
  /** Every tool call the page made, in order. */
  calls: { tool: string; input: Record<string, unknown> }[];
}

const HUB_LABEL: Label = {
  key_id: "chlk_1",
  key: "account",
  value_id: "chlv_acme",
  value: "acme",
  source: "ingest",
};
const OWN_LABEL: Label = {
  key_id: "chlk_2",
  key: "tier",
  value_id: "chlv_trial",
  value: "trial",
  source: "manual",
};

const world = (over: Partial<World> = {}): World => ({
  role: "owner",
  visibility: "internal",
  byPerson: false,
  labels: [HUB_LABEL, OWN_LABEL],
  calls: [],
  ...over,
});

async function serve(page: Page, w: World) {
  const tool = (
    name: string,
    answer: (input: Record<string, unknown>) => unknown,
  ) =>
    page.route(`**/api/acme/tools/${name}`, async (route) => {
      const input = (route.request().postDataJSON() ?? {}) as Record<
        string,
        unknown
      >;
      w.calls.push({ tool: name, input });
      await route.fulfill({ json: answer(input) });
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
  await page.route("**/api/auth/custom/my-capabilities/acme", (route) =>
    route.fulfill({ json: { role: w.role, capabilities: {} } }),
  );
  await tool("CHANNELS_CONVERSATION_LIST", () => ({
    conversations: [
      {
        connection_id: "chan_example",
        id: "c-1",
        kind: "group",
        title: "Example group",
        parent_id: null,
        space: null,
        started_at: null,
        last_message_at: "2026-12-01T00:00:00.000Z",
        visibility: w.visibility,
        external_by_rule: false,
        visibility_by_person: w.byPerson,
        labels: w.labels,
      },
    ],
    next_cursor: null,
  }));
  await tool("CHANNELS_LABEL_LIST", () => ({
    keys: [
      {
        id: "chlk_1",
        key: "account",
        values: [{ id: "chlv_acme", value: "acme" }],
      },
      {
        id: "chlk_2",
        key: "tier",
        values: [{ id: "chlv_trial", value: "trial" }],
      },
    ],
  }));
  await tool("CHANNELS_SHARE_KEY_LIST", () => ({
    keys: [],
    next_cursor: null,
  }));
  // Linked to the hub: nothing on the screen should ask, or care.
  await tool("CHANNELS_CONNECTION_GET", () => ({
    last_event_at: null,
    counts: { conversations: 1, messages: 0, people: 0 },
    sync: {
      linked_at: "2026-11-01T00:00:00.000Z",
      source_cursor_at: null,
      last_error: null,
    },
  }));
  await tool("CHANNELS_CONVERSATION_LABEL", (input) => {
    if (input.visibility === "internal" || input.visibility === "external") {
      w.visibility = input.visibility;
      w.byPerson = true;
    }
    return {
      visibility: w.visibility,
      external_by_rule: false,
      visibility_by_person: w.byPerson,
      labels: w.labels,
    };
  });
}

const labelCalls = (w: World) =>
  w.calls.filter((c) => c.tool === "CHANNELS_CONVERSATION_LABEL");

test("visibility changes in the panel, and the hub's label stays locked", async ({
  mount,
  page,
}) => {
  const w = world();
  await serve(page, w);
  await mount(<ChannelSharingHarness />);

  const panel = page.getByRole("complementary", { name: "Sharing" });
  const external = panel.getByRole("radio", { name: "External" });
  await expect(external).toBeEnabled();
  await expect(panel.getByText("hub")).toHaveCount(0);

  await external.click();
  await expect(external).toBeChecked();
  expect(labelCalls(w).at(-1)?.input).toMatchObject({
    connection_id: "chan_example",
    conversation_id: "c-1",
    visibility: "external",
  });

  // The label the source keeps has no remove; the person's own has one.
  await expect(
    panel.getByRole("button", { name: "Remove account: acme" }),
  ).toHaveCount(0);
  await expect(
    panel.getByRole("button", { name: "Remove tier: trial" }),
  ).toBeVisible();
});

test("visibility changes for a selection too", async ({ mount, page }) => {
  const w = world();
  await serve(page, w);
  await mount(<ChannelSharingHarness />);

  const makeExternal = page.getByRole("button", { name: "Make external" });
  await expect(makeExternal).toBeEnabled();
  await makeExternal.click();
  await expect.poll(() => w.visibility).toBe("external");
});

for (const [where, press] of [
  [
    "the panel",
    (page: Page) =>
      page
        .getByRole("complementary", { name: "Sharing" })
        .getByRole("radio", { name: "Internal" })
        .click(),
  ],
  [
    "a selection",
    (page: Page) => page.getByRole("button", { name: "Make internal" }).click(),
  ],
] as const) {
  test(`internal chosen in ${where} is recorded when it already is`, async ({
    mount,
    page,
  }) => {
    const w = world();
    await serve(page, w);
    await mount(<ChannelSharingHarness />);

    const byDefault = page.getByText("a label rule can share it");
    await expect(byDefault).toBeVisible();
    await press(page);
    await expect(byDefault).toHaveCount(0);
    expect(labelCalls(w).map((c) => c.input.visibility)).toEqual(["internal"]);
  });
}

test("a label a person set that a rule gives too can't be taken off", async ({
  mount,
  page,
}) => {
  const w = world({ labels: [HUB_LABEL, { ...OWN_LABEL, by_rule: true }] });
  await serve(page, w);
  await mount(<ChannelSharingHarness />);

  await expect(page.getByText("tier: trial")).toBeVisible();
  await expect(
    page.getByRole("button", { name: "Remove tier: trial" }),
  ).toHaveCount(0);
  // For a selection it counts as kept, not as removed.
  await page.getByRole("button", { name: "Labels", exact: true }).click();
  await page.getByRole("option", { name: "trial" }).click();
  await page.getByRole("button", { name: /Apply/ }).click();
  await expect(page.getByText(/kept/i)).toBeVisible();
  expect(labelCalls(w)).toEqual([]);
});

test("without the permission the control is read-only", async ({
  mount,
  page,
}) => {
  const w = world({ role: "user" });
  await serve(page, w);
  await mount(<ChannelSharingHarness />);

  const panel = page.getByRole("complementary", { name: "Sharing" });
  await expect(panel.getByRole("radio", { name: "External" })).toBeDisabled();
  await expect(panel.getByText("Share channels")).toBeVisible();
});
