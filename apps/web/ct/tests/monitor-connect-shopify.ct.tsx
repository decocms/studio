/**
 * The Monitor's "connect more sources" card and the Shopify dialog its Shopify
 * line opens, with the org's Shopify monitor on and off. The API is answered
 * here, at the network edge, from a small in-memory org: its flag, its
 * connections and the stores in the monitor.
 */
import { expect, test } from "@playwright/experimental-ct-react";
import type { Page, Route } from "@playwright/test";
import { MonitorConnectHarness } from "../harness/monitor-connect-harness";

test.use({ locale: "en-US" });

interface Connection {
  id: string;
  title: string;
  app_name: string;
  app_id: string;
  icon: string | null;
  status: "active";
  updated_at: string;
  configuration_state: Record<string, unknown> | null;
  has_connection_token: boolean;
}

interface World {
  shopifyMonitor: boolean;
  connections: Connection[];
  stores: { connectionId: string; platform: "vtex" | "shopify" }[];
  /** What a connection save answers with instead of saving, when set. */
  refuseSave: string | null;
  /** Whether a saved Shopify connection gets its store into the monitor. */
  installsIngest: boolean;
  /** Every tool call the page made, in order. */
  calls: { tool: string; input: Record<string, unknown> }[];
}

const world = (over: Partial<World> = {}): World => ({
  shopifyMonitor: true,
  connections: [],
  stores: [],
  refuseSave: null,
  installsIngest: true,
  calls: [],
  ...over,
});

const connection = (
  id: string,
  app: "vtex" | "shopify",
  over: Partial<Connection> = {},
): Connection => ({
  id,
  title: app === "vtex" ? "VTEX" : "Shopify",
  app_name: app,
  app_id: `deco/${app}`,
  icon: null,
  status: "active",
  updated_at: "2026-12-01T00:00:00.000Z",
  configuration_state: null,
  has_connection_token: false,
  ...over,
});

const store = (connectionId: string, platform: "vtex" | "shopify") => ({
  connectionId,
  title: `${platform} order monitoring`,
  platform,
  agentIds: [],
  rules: [],
});

/** The registry's Shopify app, as far as a connection is made from it. */
const SHOPIFY_REGISTRY_ITEM = {
  id: "deco/shopify",
  title: "Shopify",
  server: {
    name: "shopify",
    remotes: [
      { type: "streamable-http", url: "https://shopify-mcp.example.com/mcp" },
    ],
  },
};

const NEW_ID = "conn_shopify_new";

async function serve(page: Page, w: World) {
  const tool = (
    name: string,
    answer: (input: Record<string, unknown>, route: Route) => unknown,
  ) =>
    page.route(`**/api/acme/tools/${name}`, async (route) => {
      const input = (route.request().postDataJSON() ?? {}) as Record<
        string,
        unknown
      >;
      w.calls.push({ tool: name, input });
      const json = answer(input, route);
      if (json !== undefined) await route.fulfill({ json });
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
  // The live stream: nothing changes behind the page's back.
  await page.route("**/api/acme/watch**", (route) =>
    route.fulfill({ status: 204 }),
  );
  await page.route("**/api/acme/order-monitor/stores", (route) =>
    route.fulfill({
      json: { stores: w.stores.map((s) => store(s.connectionId, s.platform)) },
    }),
  );
  await tool("ORGANIZATION_SETTINGS_GET", () => ({
    organizationId: "org_acme",
    flags: { order_monitor_shopify: w.shopifyMonitor },
  }));
  await tool("COLLECTION_REGISTRY_APP_LIST", () => ({ items: [] }));
  await tool("COLLECTION_REGISTRY_APP_GET", () => ({
    item: SHOPIFY_REGISTRY_ITEM,
  }));
  await tool("COLLECTION_CONNECTIONS_LIST", () => ({
    items: w.connections,
    totalCount: w.connections.length,
  }));
  await tool("COLLECTION_CONNECTIONS_CREATE", () => {
    const created = connection(NEW_ID, "shopify");
    w.connections.push(created);
    return { item: created };
  });
  await tool("COLLECTION_CONNECTIONS_UPDATE", (input, route) => {
    if (w.refuseSave) {
      void route.fulfill({ status: 400, json: { error: w.refuseSave } });
      return undefined;
    }
    const data = input.data as {
      configuration_state?: Record<string, unknown>;
      connection_token?: string;
    };
    const saved = w.connections.find((c) => c.id === input.id);
    if (!saved) {
      void route.fulfill({ status: 404, json: { error: "no connection" } });
      return undefined;
    }
    saved.configuration_state = data.configuration_state ?? null;
    saved.has_connection_token ||= !!data.connection_token;
    if (w.installsIngest && !w.stores.some((s) => s.platform === "shopify")) {
      w.stores.push({
        connectionId: `${saved.id}_order_ingest`,
        platform: "shopify",
      });
    }
    return { item: saved };
  });
  await tool("COLLECTION_CONNECTIONS_DELETE", (input) => {
    w.connections = w.connections.filter((c) => c.id !== input.id);
    return { item: { id: input.id } };
  });
}

const callsOf = (w: World, tool: string) =>
  w.calls.filter((c) => c.tool === tool).map((c) => c.input);

/** The card's line for a source, by the name it shows. */
const line = (page: Page, name: string) =>
  page
    .getByTestId("card")
    .locator('[data-slot="list-row"]')
    .filter({ has: page.getByText(name, { exact: true }) });

async function openShopify(page: Page) {
  await line(page, "Shopify").getByRole("button", { name: "Connect" }).click();
  const dialog = page.getByRole("dialog");
  await expect(dialog.getByRole("heading", { name: "Shopify" })).toBeVisible();
  return dialog;
}

test.describe("the card", () => {
  test("offers VTEX alone with the Shopify monitor off", async ({
    mount,
    page,
  }) => {
    await serve(page, world({ shopifyMonitor: false }));
    await mount(<MonitorConnectHarness />);

    await expect(page.getByText("Connect more sources")).toBeVisible();
    await expect(
      line(page, "VTEX").getByRole("button", { name: "Connect" }),
    ).toBeVisible();
    await expect(line(page, "Shopify")).toHaveCount(0);
  });

  test("keeps a Shopify connection under VTEX's line with the monitor off", async ({
    mount,
    page,
  }) => {
    const shopify = connection("conn_shopify", "shopify", {
      configuration_state: { storeDomain: "example-store.myshopify.com" },
    });
    await serve(page, world({ shopifyMonitor: false, connections: [shopify] }));
    await mount(<MonitorConnectHarness />);

    await expect(line(page, "VTEX")).toBeVisible();
    await expect(line(page, "Shopify")).toHaveCount(0);
  });

  test("offers Shopify next to VTEX with the monitor on and nothing connected", async ({
    mount,
    page,
  }) => {
    await serve(page, world());
    await mount(<MonitorConnectHarness />);

    await expect(
      line(page, "VTEX").getByRole("button", { name: "Connect" }),
    ).toBeVisible();
    await expect(
      line(page, "Shopify").getByRole("button", { name: "Connect" }),
    ).toBeVisible();
    // Each on its own line, VTEX first.
    await expect(
      page.getByTestId("card").locator('[data-slot="list-row"]').first(),
    ).toContainText("VTEX");
    await expect(line(page, "VTEX + Shopify")).toHaveCount(0);
  });

  test("leaves only Shopify to connect once a VTEX store is in the monitor", async ({
    mount,
    page,
  }) => {
    await serve(
      page,
      world({
        connections: [connection("conn_vtex", "vtex")],
        stores: [{ connectionId: "conn_vtex_order_ingest", platform: "vtex" }],
      }),
    );
    await mount(<MonitorConnectHarness />);

    await expect(line(page, "Shopify")).toBeVisible();
    await expect(line(page, "VTEX")).toHaveCount(0);
  });

  test("leaves only VTEX to connect once a Shopify store is in the monitor", async ({
    mount,
    page,
  }) => {
    await serve(
      page,
      world({
        connections: [
          connection("conn_shopify", "shopify", {
            configuration_state: { storeDomain: "example-store.myshopify.com" },
          }),
        ],
        stores: [
          { connectionId: "conn_shopify_order_ingest", platform: "shopify" },
        ],
      }),
    );
    await mount(<MonitorConnectHarness />);

    await expect(line(page, "VTEX")).toBeVisible();
    await expect(line(page, "Shopify")).toHaveCount(0);
  });

  test("still opens VTEX's own dialog from VTEX's line", async ({
    mount,
    page,
  }) => {
    await serve(page, world());
    await mount(<MonitorConnectHarness />);

    await line(page, "VTEX").getByRole("button", { name: "Connect" }).click();
    await expect(
      page.getByRole("dialog").getByRole("heading", { name: "Connect VTEX" }),
    ).toBeVisible();
  });
});

test.describe("the Shopify dialog", () => {
  test("creates the connection on save, and the store takes its line's place", async ({
    mount,
    page,
  }) => {
    const w = world();
    await serve(page, w);
    await mount(<MonitorConnectHarness />);

    const dialog = await openShopify(page);
    // Nothing is created by opening it.
    expect(callsOf(w, "COLLECTION_CONNECTIONS_CREATE")).toHaveLength(0);
    await expect(dialog.getByLabel("Store domain")).toHaveValue("");
    await dialog
      .getByLabel("Store domain")
      .fill("https://example-store.myshopify.com/");
    await dialog.getByLabel("Admin API access token").fill("example-token");
    await dialog.getByRole("button", { name: "Save" }).click();

    await expect(dialog).toBeHidden();
    await expect(line(page, "Shopify")).toHaveCount(0);
    await expect(line(page, "VTEX")).toBeVisible();

    expect(callsOf(w, "COLLECTION_REGISTRY_APP_GET")).toEqual([
      { name: "deco/shopify" },
    ]);
    const [created, ...more] = callsOf(w, "COLLECTION_CONNECTIONS_CREATE");
    expect(more).toHaveLength(0);
    expect(created?.data).toMatchObject({
      connection_type: "HTTP",
      connection_url: "https://shopify-mcp.example.com/mcp",
    });
    expect(callsOf(w, "COLLECTION_CONNECTIONS_UPDATE")).toEqual([
      {
        id: NEW_ID,
        data: {
          configuration_state: { storeDomain: "example-store.myshopify.com" },
          connection_token: "example-token",
        },
      },
    ]);
    expect(callsOf(w, "COLLECTION_CONNECTIONS_DELETE")).toHaveLength(0);
    await expect(page.getByText(/aren't being watched yet/)).toHaveCount(0);
  });

  test("refuses what the form refuses, before anything is created", async ({
    mount,
    page,
  }) => {
    const w = world();
    await serve(page, w);
    await mount(<MonitorConnectHarness />);

    const dialog = await openShopify(page);
    await dialog.getByLabel("Store domain").fill("shop.example.com");
    await dialog.getByLabel("Client ID").fill("example-client-id");
    await dialog.getByRole("button", { name: "Save" }).click();

    await expect(
      dialog.getByText("Use the store's myshopify.com domain", {
        exact: false,
      }),
    ).toBeVisible();
    await expect(
      dialog.getByText("Enter the Client secret that goes with this Client ID"),
    ).toBeVisible();
    expect(callsOf(w, "COLLECTION_CONNECTIONS_CREATE")).toHaveLength(0);
    expect(callsOf(w, "COLLECTION_CONNECTIONS_UPDATE")).toHaveLength(0);
  });

  test("shows why a save was refused, and a retry reuses the connection it made", async ({
    mount,
    page,
  }) => {
    const w = world({ refuseSave: "The store refused these credentials" });
    await serve(page, w);
    await mount(<MonitorConnectHarness />);

    const dialog = await openShopify(page);
    await dialog.getByLabel("Store domain").fill("example-store.myshopify.com");
    await dialog.getByLabel("Client ID").fill("example-client-id");
    await dialog.getByLabel("Client secret").fill("example-client-secret");
    await dialog.getByRole("button", { name: "Save" }).click();

    await expect(dialog.getByRole("alert")).toHaveText(
      "The store refused these credentials",
    );
    await expect(dialog).toBeVisible();
    // What was typed is still there to correct.
    await expect(dialog.getByLabel("Client ID")).toHaveValue(
      "example-client-id",
    );

    w.refuseSave = null;
    await dialog.getByRole("button", { name: "Save" }).click();
    await expect(dialog).toBeHidden();

    expect(callsOf(w, "COLLECTION_CONNECTIONS_CREATE")).toHaveLength(1);
    const saves = callsOf(w, "COLLECTION_CONNECTIONS_UPDATE");
    expect(saves.map((s) => s.id)).toEqual([NEW_ID, NEW_ID]);
    expect(saves[1]?.data).toEqual({
      configuration_state: {
        storeDomain: "example-store.myshopify.com",
        clientId: "example-client-id",
        clientSecret: "example-client-secret",
      },
    });
    expect(callsOf(w, "COLLECTION_CONNECTIONS_DELETE")).toHaveLength(0);
    await expect(line(page, "Shopify")).toHaveCount(0);
  });

  test("removes the connection a refused save made when the dialog is closed", async ({
    mount,
    page,
  }) => {
    const w = world({ refuseSave: "The store refused these credentials" });
    await serve(page, w);
    await mount(<MonitorConnectHarness />);

    const dialog = await openShopify(page);
    await dialog.getByLabel("Store domain").fill("example-store.myshopify.com");
    await dialog.getByLabel("Admin API access token").fill("example-token");
    await dialog.getByRole("button", { name: "Save" }).click();
    await expect(dialog.getByRole("alert")).toBeVisible();
    await dialog.getByRole("button", { name: "Cancel" }).click();

    await expect(dialog).toBeHidden();
    await expect
      .poll(() => callsOf(w, "COLLECTION_CONNECTIONS_DELETE"))
      .toEqual([{ id: NEW_ID }]);
    // Still to connect, as before.
    await expect(
      line(page, "Shopify").getByRole("button", { name: "Connect" }),
    ).toBeVisible();
  });

  test("closing it untouched creates and deletes nothing", async ({
    mount,
    page,
  }) => {
    const w = world();
    await serve(page, w);
    await mount(<MonitorConnectHarness />);

    const dialog = await openShopify(page);
    await dialog.getByRole("button", { name: "Cancel" }).click();

    await expect(dialog).toBeHidden();
    expect(callsOf(w, "COLLECTION_CONNECTIONS_CREATE")).toHaveLength(0);
    expect(callsOf(w, "COLLECTION_CONNECTIONS_DELETE")).toHaveLength(0);
  });

  test("finishes a Shopify connection that names its store, instead of making another", async ({
    mount,
    page,
  }) => {
    const w = world({
      connections: [
        connection("conn_shopify", "shopify", {
          configuration_state: {
            storeDomain: "example-store.myshopify.com",
            apiVersion: "2026-07",
          },
          has_connection_token: true,
        }),
      ],
    });
    await serve(page, w);
    await mount(<MonitorConnectHarness />);

    // Connected, not monitored yet: its line is still there to finish.
    const dialog = await openShopify(page);
    await expect(dialog.getByLabel("Store domain")).toHaveValue(
      "example-store.myshopify.com",
    );
    await expect(dialog.getByLabel("Admin API access token")).toHaveValue("");
    // The stored token stands: saving as it is is enough.
    await dialog.getByRole("button", { name: "Save" }).click();

    await expect(dialog).toBeHidden();
    await expect(line(page, "Shopify")).toHaveCount(0);
    expect(callsOf(w, "COLLECTION_REGISTRY_APP_GET")).toHaveLength(0);
    expect(callsOf(w, "COLLECTION_CONNECTIONS_CREATE")).toHaveLength(0);
    expect(callsOf(w, "COLLECTION_CONNECTIONS_UPDATE")).toEqual([
      {
        id: "conn_shopify",
        data: {
          configuration_state: {
            storeDomain: "example-store.myshopify.com",
            apiVersion: "2026-07",
          },
        },
      },
    ]);
    expect(callsOf(w, "COLLECTION_CONNECTIONS_DELETE")).toHaveLength(0);
  });

  test("says so when a save didn't get the store into the monitor", async ({
    mount,
    page,
  }) => {
    const w = world({ installsIngest: false });
    await serve(page, w);
    await mount(<MonitorConnectHarness />);

    const dialog = await openShopify(page);
    await dialog.getByLabel("Store domain").fill("example-store.myshopify.com");
    await dialog.getByLabel("Admin API access token").fill("example-token");
    await dialog.getByRole("button", { name: "Save" }).click();

    await expect(dialog).toBeHidden();
    await expect(page.getByText(/aren't being watched yet/)).toBeVisible();
    // Saved, so kept, and its line stays to try again from.
    expect(callsOf(w, "COLLECTION_CONNECTIONS_DELETE")).toHaveLength(0);
    const again = await openShopify(page);
    await expect(again.getByLabel("Store domain")).toHaveValue(
      "example-store.myshopify.com",
    );
  });
});
