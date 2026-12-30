import { setupComponentTest } from "../../../test/setup";
setupComponentTest();
import type { ReactNode } from "react";
import { afterAll, beforeEach, describe, expect, mock, test } from "bun:test";
import { render, within } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import {
  createMemoryHistory,
  createRootRoute,
  createRouter,
  RouterProvider,
} from "@tanstack/react-router";
import * as realV8 from "@/hooks/use-blocks-v8-project";
import * as realTelemetry from "@/layouts/main-panel-tabs/monitor-v8-tab";
import * as realSdk from "@/sdk";
import * as realDecoStack from "./deco-stack";
import * as realPageSpeed from "./pagespeed";
import type { SiteProject } from "./org-insights";

const state = {
  v8: true,
  /** `useSiteSendsTelemetry`: `undefined` while read. */
  sends: undefined as boolean | undefined,
  metadata: { siteSlug: "store" } as Record<string, unknown>,
  /** What the site's Deco Analytics status answers. */
  status: { code: 200, body: { registered: true } as unknown },
  /** The CDN's headline numbers; `null` off deco's CDN. */
  cdn: null as Record<string, number> | null,
};

const restore = {
  v8: { ...realV8 },
  telemetry: { ...realTelemetry },
  sdk: { ...realSdk },
  decoStack: { ...realDecoStack },
  pageSpeed: { ...realPageSpeed },
};
const realFetch = globalThis.fetch;
afterAll(() => {
  globalThis.fetch = realFetch;
  mock.module("@/hooks/use-blocks-v8-project", () => restore.v8);
  mock.module(
    "@/layouts/main-panel-tabs/monitor-v8-tab",
    () => restore.telemetry,
  );
  mock.module("@/sdk", () => restore.sdk);
  mock.module("./deco-stack", () => restore.decoStack);
  mock.module("./pagespeed", () => restore.pageSpeed);
});

mock.module("@/hooks/use-blocks-v8-project", () => ({
  ...restore.v8,
  useBlocksV8Project: () => state.v8,
  blocksV8Project: () => state.v8,
}));
mock.module("@/layouts/main-panel-tabs/monitor-v8-tab", () => ({
  ...restore.telemetry,
  SiteTelemetryMonitor: ({
    site,
    afterTiles,
  }: {
    site: string;
    afterTiles?: ReactNode;
  }) => (
    <>
      <div data-testid="telemetry">{site}</div>
      {afterTiles}
    </>
  ),
  useSiteSendsTelemetry: () => state.sends,
}));
mock.module("@/sdk", () => ({
  ...restore.sdk,
  useProjectContext: () => ({ org: { slug: "acme" }, locator: "acme/x" }),
  useVirtualMCP: () => ({ id: "vm-1", metadata: state.metadata }),
  useVirtualMCPsNonBlocking: () => [],
}));
mock.module("./deco-stack", () => ({
  ...restore.decoStack,
  DecoStack: ({ section }: { section: string }) => (
    <div data-testid="deco-analytics">{section}</div>
  ),
}));
mock.module("./pagespeed", () => ({
  ...restore.pageSpeed,
  PageSpeed: ({ site }: { site: string }) => (
    <div data-testid="pagespeed">{site}</div>
  ),
}));
// The CDN serves nothing for a site off deco's CDN.
globalThis.fetch = (async (input: RequestInfo | URL) => {
  const url = String(input);
  const status = url.includes("/analytics/status")
    ? state.status
    : {
        code: 200,
        body: { data: url.includes("view=summary") ? state.cdn : null },
      };
  return new Response(JSON.stringify(status.body), {
    status: status.code,
    headers: { "content-type": "application/json" },
  });
}) as unknown as typeof fetch;

const { PerformanceScreen } = await import("./performance-view");

const PROJECT: SiteProject = {
  id: "vm-1",
  title: "Store",
  site: "store",
  analyticsSite: "store",
  icon: null,
  repository: null,
};

beforeEach(() => {
  state.v8 = true;
  state.sends = undefined;
  state.metadata = { siteSlug: "store" };
  state.status = { code: 200, body: { registered: true } };
  state.cdn = null;
});

const body = () => within(document.body);

async function renderScreen(projects: SiteProject[] = [PROJECT]) {
  const rootRoute = createRootRoute({
    component: () => (
      <PerformanceScreen
        projects={projects}
        scopeId="vm-1"
        onProject={() => {}}
      />
    ),
  });
  const router = createRouter({
    routeTree: rootRoute,
    history: createMemoryHistory({ initialEntries: ["/acme/monitoring"] }),
  });
  await router.load();
  return render(
    <QueryClientProvider client={new QueryClient()}>
      <RouterProvider router={router} />
    </QueryClientProvider>,
  );
}

describe("Monitor › Performance of a Blocks v8 project", () => {
  test("a site that sends telemetry gets the v8 screen", async () => {
    state.sends = true;
    await renderScreen();
    expect((await body().findByTestId("telemetry")).textContent).toBe("store");
    expect(body().queryByTestId("deco-analytics")).toBeNull();
  });

  test("a site that never sent telemetry keeps its Deco Analytics panels", async () => {
    state.sends = false;
    await renderScreen();
    expect(await body().findByTestId("deco-analytics")).toBeTruthy();
    expect(body().queryByTestId("telemetry")).toBeNull();
  });

  test("waits for the answer, showing neither", async () => {
    await renderScreen();
    expect(body().queryByTestId("telemetry")).toBeNull();
    expect(body().queryByTestId("deco-analytics")).toBeNull();
  });

  test("without a Deco Analytics site, the v8 screen stays as is", async () => {
    state.sends = false;
    await renderScreen([]);
    expect(await body().findByTestId("telemetry")).toBeTruthy();
  });
});

describe("Monitor › Performance of a v7 project", () => {
  test("keeps the CDN view with its Deco Analytics panels", async () => {
    state.v8 = false;
    state.sends = true;
    await renderScreen();
    expect(await body().findByTestId("deco-analytics")).toBeTruthy();
    expect(body().queryByTestId("telemetry")).toBeNull();
  });

  test("off deco's CDN and without Deco Analytics, says it can't be measured here", async () => {
    state.v8 = false;
    state.status = { code: 200, body: { registered: false } };
    await renderScreen();
    expect(
      await body().findByText("We can't count this site's visits here"),
    ).toBeTruthy();
    expect(body().queryByTestId("deco-analytics")).toBeNull();
  });
});

describe("Monitor › Performance of a site deco doesn't host", () => {
  const external = {
    siteSlug: "store",
    decoAnalytics: { id: "d-example-com", key: "dq_example" },
  };

  test("shows the Web Vitals its Deco Analytics tag measures", async () => {
    state.metadata = external;
    await renderScreen();
    expect((await body().findByTestId("deco-analytics")).textContent).toBe(
      "vitals",
    );
    expect(
      body().getByText(/only the page speed scores show up here/),
    ).toBeTruthy();
    expect(body().queryByTestId("telemetry")).toBeNull();
  });

  test("doesn't wait for the Monitor's project list", async () => {
    state.metadata = external;
    await renderScreen([]);
    expect(await body().findByTestId("deco-analytics")).toBeTruthy();
  });

  test("says so when its analytics status can't be read", async () => {
    state.metadata = external;
    state.status = { code: 500, body: { error: "lookup failed" } };
    await renderScreen();
    expect(
      await body().findByText("Failed to load analytics status"),
    ).toBeTruthy();
    expect(body().queryByTestId("deco-analytics")).toBeNull();
  });

  test("without a site slug, says it can't be measured here", async () => {
    state.metadata = { decoAnalytics: external.decoAnalytics };
    await renderScreen();
    expect(
      await body().findByText("We can't count this site's visits here"),
    ).toBeTruthy();
    expect(body().queryByTestId("deco-analytics")).toBeNull();
  });
});

describe("Monitor › Performance › PageSpeed placement", () => {
  const expectOnce = async () => {
    expect((await body().findByTestId("pagespeed")).textContent).toBe("store");
    expect(body().getAllByTestId("pagespeed")).toHaveLength(1);
  };

  test("follows the CDN's headline numbers", async () => {
    state.v8 = false;
    state.cdn = {
      total_requests: 1000,
      total_bandwidth_bytes: 1000,
      cache_hit_ratio: 0.9,
      avg_latency_ms: 20,
      status_2xx_count: 990,
      status_4xx_count: 5,
      status_5xx_count: 5,
      unique_countries: 1,
      pageviews: 100,
    };
    await renderScreen();
    const card = await body().findByText("Avg latency");
    await expectOnce();
    expect(
      card.compareDocumentPosition(body().getByTestId("pagespeed")) &
        Node.DOCUMENT_POSITION_FOLLOWING,
    ).toBeTruthy();
  });

  test("shows on a v8 site's telemetry screen", async () => {
    state.sends = true;
    await renderScreen();
    await expectOnce();
  });

  test("shows for a site off deco's CDN without Deco Analytics", async () => {
    state.v8 = false;
    state.status = { code: 200, body: { registered: false } };
    await renderScreen();
    await expectOnce();
  });

  test("shows for a site deco doesn't host", async () => {
    state.metadata = {
      siteSlug: "store",
      decoAnalytics: { id: "d-example-com", key: "dq_example" },
    };
    await renderScreen();
    await expectOnce();
  });

  test("a project without a site has nothing to test", async () => {
    state.v8 = false;
    state.metadata = {};
    await renderScreen();
    expect(await body().findByRole("link")).toBeTruthy();
    expect(body().queryByTestId("pagespeed")).toBeNull();
  });
});
