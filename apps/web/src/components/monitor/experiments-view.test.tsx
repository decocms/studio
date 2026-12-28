import { setupComponentTest } from "../../../test/setup";
setupComponentTest();
import { afterAll, beforeEach, describe, expect, mock, test } from "bun:test";
import {
  act,
  fireEvent,
  render,
  waitFor,
  within,
} from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import {
  createMemoryHistory,
  createRootRoute,
  createRouter,
  RouterProvider,
} from "@tanstack/react-router";
import type { ReactNode } from "react";
import * as realLive from "@/components/experiments/experiments-live";
import { useOpenTestSearch } from "@/components/experiments/use-open-test-search";
import * as realV8 from "@/hooks/use-blocks-v8-project";
import * as realExperiments from "@/hooks/use-experiments";
import * as realSettings from "@/hooks/use-organization-settings";
import * as realTab from "@/layouts/main-panel-tabs/experiments-tab";
import * as realStudioTools from "@/lib/studio-tools";
import * as realSdk from "@/sdk";
import { KEYS } from "@/lib/query-keys";
import * as realLocked from "./locked";
import * as realMonitorViews from "./monitor-views";

const state = {
  orgFlag: false,
  v8: new Set<string>(),
  projects: [] as Array<{ id: string; title: string; site: string }>,
  /** Sites with a test Studio keeps (`EXPERIMENT_LIST`). */
  studioTests: new Set<string>(),
  studioStatus: "running" as "draft" | "running" | "paused" | "ended",
  studioStartedAt: "2026-10-01T00:00:00Z" as string | null,
  studioRead: "ok" as "ok" | "loading" | "failed",
  /** Projects whose site runs outside deco (registered for Deco Analytics only). */
  external: new Set<string>(),
  deleted: [] as string[],
};

const withMetadata = (p: { id: string; site: string }) => ({
  ...p,
  metadata: {
    siteSlug: p.site,
    ...(state.external.has(p.id) && {
      decoAnalytics: { id: `da-${p.id}`, key: "synthetic-key" },
    }),
  },
});

const restore = {
  live: { ...realLive },
  v8: { ...realV8 },
  experiments: { ...realExperiments },
  settings: { ...realSettings },
  tab: { ...realTab },
  studioTools: { ...realStudioTools },
  sdk: { ...realSdk },
  locked: { ...realLocked },
  monitorViews: { ...realMonitorViews },
};
afterAll(() => {
  mock.module("@/components/experiments/experiments-live", () => restore.live);
  mock.module("@/hooks/use-blocks-v8-project", () => restore.v8);
  mock.module("@/hooks/use-experiments", () => restore.experiments);
  mock.module("@/hooks/use-organization-settings", () => restore.settings);
  mock.module("@/layouts/main-panel-tabs/experiments-tab", () => restore.tab);
  mock.module("@/lib/studio-tools", () => restore.studioTools);
  mock.module("@/sdk", () => restore.sdk);
  mock.module("./locked", () => restore.locked);
  mock.module("./monitor-views", () => restore.monitorViews);
});

mock.module("@/components/experiments/experiments-live", () => ({
  ...restore.live,
  ProjectExperimentsLive: ({ virtualMcpId }: { virtualMcpId: string }) => {
    const { name } = useOpenTestSearch();
    return (
      <div data-testid="live-view">
        {virtualMcpId}
        {name && <div data-slot="experiment-live-detail">{name}</div>}
      </div>
    );
  },
}));
mock.module("@/layouts/main-panel-tabs/experiments-tab", () => ({
  ...restore.tab,
  ExperimentsTab: ({
    virtualMcpId,
    studioTest,
  }: {
    virtualMcpId: string;
    studioTest?: { key: string; set: (key: string | null) => void };
  }) => (
    <div data-testid="crud-tab" data-studio-test={studioTest?.key}>
      {virtualMcpId}
      {studioTest && (
        <button type="button" onClick={() => studioTest.set(null)}>
          back
        </button>
      )}
    </div>
  ),
  ExperimentRow: ({
    experiment,
    onOpen,
    actions,
  }: {
    experiment: { name: string };
    onOpen: () => void;
    actions?: { onDelete: () => void };
  }) => (
    <>
      <button type="button" data-testid="v7-row" onClick={onOpen}>
        {experiment.name}
      </button>
      {actions && (
        <button type="button" onClick={actions.onDelete}>
          row delete
        </button>
      )}
    </>
  ),
}));
mock.module("@/hooks/use-blocks-v8-project", () => ({
  ...restore.v8,
  useBlocksV8Project: (id: string | null | undefined) =>
    !!id && state.v8.has(id),
  blocksV8Project: (entity: { id: string } | null | undefined) =>
    !!entity && state.v8.has(entity.id),
}));
mock.module("@/hooks/use-organization-settings", () => ({
  ...restore.settings,
  useControlPlaneViews: () => ({ experiments: state.orgFlag }),
}));
mock.module("@/hooks/use-experiments", () => ({
  ...restore.experiments,
  useDeleteExperiment: () => ({
    mutate: (key: string) => state.deleted.push(key),
  }),
  experimentsQuery: (locator: string, _studio: unknown, site: string) => ({
    queryKey: KEYS.experiments(locator, site),
    queryFn: async () => {
      if (state.studioRead === "loading") return new Promise(() => {});
      if (state.studioRead === "failed") throw new Error("unreadable");
      return state.studioTests.has(site)
        ? [
            {
              id: `${site}-1`,
              key: `${site}-key`,
              name: `${site} test`,
              status: state.studioStatus,
              startedAt: state.studioStartedAt,
              updatedAt: "2026-11-01T00:00:00Z",
            },
          ]
        : [];
    },
  }),
}));
mock.module("@/lib/studio-tools", () => ({
  ...restore.studioTools,
  useStudioTools: () => ({}),
}));
mock.module("@/sdk", () => ({
  ...restore.sdk,
  useProjectContext: () => ({ org: { slug: "acme" }, locator: "acme/x" }),
  useVirtualMCPsNonBlocking: () => state.projects.map(withMetadata),
  useVirtualMCP: (id: string | null | undefined) => {
    const project = state.projects.find((p) => p.id === id);
    return project ? withMetadata(project) : null;
  },
}));
mock.module("./locked", () => ({
  ...restore.locked,
  Locked: () => <div data-testid="locked" />,
}));
mock.module("./monitor-views", () => ({
  ...restore.monitorViews,
  useSiteProjects: () =>
    state.projects.map((p) => ({ ...p, icon: null, analyticsSite: p.site })),
}));

const { ExperimentsView } = await import("./experiments-view");

beforeEach(() => {
  state.orgFlag = false;
  state.v8 = new Set();
  state.projects = [];
  state.studioTests = new Set();
  state.studioStatus = "running";
  state.studioStartedAt = "2026-10-01T00:00:00Z";
  state.studioRead = "ok";
  state.external = new Set();
  state.deleted = [];
});

const body = () => within(document.body);

async function renderView(ui: ReactNode, client = new QueryClient()) {
  const rootRoute = createRootRoute({ component: () => <>{ui}</> });
  const router = createRouter({
    routeTree: rootRoute,
    history: createMemoryHistory({ initialEntries: ["/acme/monitoring"] }),
  });
  await router.load();
  render(
    <QueryClientProvider client={client}>
      <RouterProvider router={router} />
    </QueryClientProvider>,
  );
  return router;
}

function keepStudioTest(
  status: typeof state.studioStatus,
  startedAt: string | null,
) {
  state.v8 = new Set(["vm-8"]);
  state.projects = [{ id: "vm-8", title: "Blocks store", site: "blocks" }];
  state.studioTests = new Set(["blocks"]);
  state.studioStatus = status;
  state.studioStartedAt = startedAt;
}

describe("Monitor › Experiments of one project", () => {
  test("a Blocks v8 project gets the read-only view, flag or not", async () => {
    state.v8 = new Set(["vm-8"]);
    await renderView(<ExperimentsView scopeId="vm-8" />);
    expect((await body().findByTestId("live-view")).textContent).toBe("vm-8");
    expect(body().queryByTestId("crud-tab")).toBeNull();
  });

  test.each(["running", "paused", "ended"] as const)(
    "a Blocks v8 project with a %s test in Studio shows it below what is live",
    async (status) => {
      keepStudioTest(status, "2026-10-01T00:00:00Z");
      await renderView(<ExperimentsView scopeId="vm-8" />);
      const section = within(
        await body().findByTestId("monitor-earlier-experiments"),
      );
      expect(
        section.getByRole("heading", { name: "Earlier tests" }),
      ).toBeTruthy();
      expect(section.getByText("blocks test")).toBeTruthy();
      expect(body().getByTestId("live-view")).toBeTruthy();
    },
  );

  test("a draft that never ran shows no section, only what is live", async () => {
    keepStudioTest("draft", null);
    const client = new QueryClient();
    await renderView(<ExperimentsView scopeId="vm-8" />, client);
    await waitFor(() =>
      expect(
        client.getQueryData(KEYS.experiments("acme/x" as never, "blocks")),
      ).toHaveLength(1),
    );
    expect(body().getByTestId("live-view")).toBeTruthy();
    expect(body().queryByTestId("monitor-earlier-experiments")).toBeNull();
    expect(body().queryByText("blocks test")).toBeNull();
  });

  test("a test that ran and was set back to draft keeps its results reachable", async () => {
    keepStudioTest("draft", "2026-10-01T00:00:00Z");
    await renderView(<ExperimentsView scopeId="vm-8" />);
    expect(
      await body().findByTestId("monitor-earlier-experiments"),
    ).toBeTruthy();
  });

  test("a loading read of Studio's tests doesn't hold what is live", async () => {
    keepStudioTest("running", "2026-10-01T00:00:00Z");
    state.studioRead = "loading";
    await renderView(<ExperimentsView scopeId="vm-8" />);
    expect(await body().findByTestId("live-view")).toBeTruthy();
    expect(body().queryByTestId("monitor-earlier-experiments")).toBeNull();
  });

  test("a failed read of Studio's tests says so below what is live", async () => {
    keepStudioTest("running", "2026-10-01T00:00:00Z");
    state.studioRead = "failed";
    const router = await renderView(<ExperimentsView scopeId="vm-8" />);
    const message = await body().findByText(
      "Couldn't load this site's earlier tests.",
    );
    expect(body().getByTestId("live-view")).toBeTruthy();

    // An open live test takes the whole view. No stylesheet here, so check
    // what hides the message: the marker, and the class that answers to it.
    await act(() =>
      router.navigate({ to: ".", search: { test: "Live" } as never }),
    );
    const group = message.closest(".group\\/experiments");
    expect(
      group?.querySelector('[data-slot="experiment-live-detail"]'),
    ).toBeTruthy();
    expect(message.classList).toContain(
      "group-has-data-[slot=experiment-live-detail]/experiments:hidden",
    );
  });

  test.each([
    ["Cancel", []],
    ["Delete", ["blocks-key"]],
  ] as const)(
    "deleting an earlier test asks first: %s",
    async (answer, deleted) => {
      keepStudioTest("ended", "2026-10-01T00:00:00Z");
      await renderView(<ExperimentsView scopeId="vm-8" />);
      fireEvent.click(await body().findByText("row delete"));
      const dialog = within(await body().findByRole("alertdialog"));
      expect(dialog.getByText("Delete this experiment?")).toBeTruthy();
      expect(dialog.getByText(/"blocks-key"/)).toBeTruthy();
      expect(state.deleted).toEqual([]);
      fireEvent.click(dialog.getByRole("button", { name: answer }));
      await waitFor(() => expect(body().queryByRole("alertdialog")).toBeNull());
      expect(state.deleted).toEqual([...deleted]);
    },
  );

  test("a Studio test opens over both lists and closes back to them", async () => {
    keepStudioTest("ended", "2026-10-01T00:00:00Z");
    await renderView(<ExperimentsView scopeId="vm-8" />);
    fireEvent.click(await body().findByText("blocks test"));
    const tab = await body().findByTestId("crud-tab");
    expect(tab.getAttribute("data-studio-test")).toBe("blocks-key");
    expect(body().queryByTestId("live-view")).toBeNull();
    fireEvent.click(body().getByText("back"));
    expect(await body().findByTestId("live-view")).toBeTruthy();
    expect(body().queryByTestId("crud-tab")).toBeNull();
  });

  test("going to a live test's URL shows it, not the Studio test left open", async () => {
    keepStudioTest("ended", "2026-10-01T00:00:00Z");
    const router = await renderView(<ExperimentsView scopeId="vm-8" />);
    fireEvent.click(await body().findByText("blocks test"));
    await body().findByTestId("crud-tab");
    await act(() =>
      router.navigate({ to: ".", search: { test: "Live" } as never }),
    );
    expect(await body().findByTestId("live-view")).toBeTruthy();
    expect(body().queryByTestId("crud-tab")).toBeNull();
  });

  test("a v7 project keeps today's tab under the org's rollout", async () => {
    state.orgFlag = true;
    await renderView(<ExperimentsView scopeId="vm-7" />);
    expect((await body().findByTestId("crud-tab")).textContent).toBe("vm-7");
    expect(body().queryByTestId("live-view")).toBeNull();
  });

  test("a site outside deco invites the user to bring it over", async () => {
    state.orgFlag = true;
    state.external = new Set(["vm-x"]);
    state.projects = [{ id: "vm-x", title: "Outside store", site: "outside" }];
    await renderView(<ExperimentsView scopeId="vm-x" />);
    expect(
      await body().findByText("A/B tests only run on sites on deco"),
    ).toBeTruthy();
    expect(body().getByText(/This site runs outside deco/)).toBeTruthy();
    const cta = body().getByRole("link", { name: /Talk to deco/ });
    expect(cta.getAttribute("href")).toStartWith("https://");
    expect(cta.getAttribute("target")).toBe("_blank");
    expect(body().queryByTestId("crud-tab")).toBeNull();
  });

  test("a v7 project without the rollout says tests are off", async () => {
    await renderView(<ExperimentsView scopeId="vm-7" />);
    expect(
      await body().findByText("A/B tests aren't available to you yet"),
    ).toBeTruthy();
    expect(body().queryByTestId("locked")).toBeNull();
  });
});

describe("Monitor › Experiments of the org", () => {
  test("links each Blocks v8 project to its Experiments app", async () => {
    state.orgFlag = true;
    state.v8 = new Set(["vm-8"]);
    state.projects = [
      { id: "vm-7", title: "Store", site: "store" },
      { id: "vm-8", title: "Blocks store", site: "blocks" },
    ];
    state.studioTests = new Set(["store"]);
    await renderView(<ExperimentsView scopeId={null} />);
    expect((await body().findByTestId("v7-row")).textContent).toBe(
      "store test",
    );
    const blocks8 = body().getByTestId("monitor-blocks8-experiments");
    // Each row's link names its project, and the section has a heading.
    const link = within(blocks8).getByRole("link", {
      name: "Open Blocks store Experiments",
    });
    expect(
      within(blocks8).getByRole("heading", {
        name: "These sites manage their A/B tests in their own Experiments app",
      }),
    ).toBeTruthy();
    expect(link.getAttribute("href")).toBe("/acme/projects/vm-8/experiments");
    expect(within(blocks8).queryByText("Store")).toBeNull();
  });

  test("lists the tests Studio still keeps for a Blocks v8 project", async () => {
    state.orgFlag = true;
    state.v8 = new Set(["vm-8"]);
    state.projects = [{ id: "vm-8", title: "Blocks store", site: "blocks" }];
    state.studioTests = new Set(["blocks"]);
    await renderView(<ExperimentsView scopeId={null} />);
    expect((await body().findByTestId("v7-row")).textContent).toBe(
      "blocks test",
    );
    expect(body().getByTestId("monitor-blocks8-experiments")).toBeTruthy();
  });

  test("leaves out a Blocks v8 project's draft, not a v7 project's", async () => {
    state.orgFlag = true;
    keepStudioTest("draft", null);
    state.projects.push({ id: "vm-7", title: "Store", site: "store" });
    state.studioTests.add("store");
    await renderView(<ExperimentsView scopeId={null} />);
    await body().findByTestId("v7-row");
    await waitFor(() => expect(body().queryByText("blocks test")).toBeNull());
    expect(body().getByText("store test")).toBeTruthy();
  });

  test("Blocks v8 projects open the view without the v7 rollout, listing no v7 tests", async () => {
    state.v8 = new Set(["vm-8"]);
    state.projects = [
      { id: "vm-7", title: "Store", site: "store" },
      { id: "vm-8", title: "Blocks store", site: "blocks" },
    ];
    await renderView(<ExperimentsView scopeId={null} />);
    expect(
      await body().findByTestId("monitor-blocks8-experiments"),
    ).toBeTruthy();
    expect(body().queryByTestId("v7-row")).toBeNull();
    expect(body().queryByTestId("locked")).toBeNull();
  });

  test("when every site runs outside deco, the org gets the invitation", async () => {
    state.orgFlag = true;
    state.external = new Set(["vm-x", "vm-y"]);
    state.projects = [
      { id: "vm-x", title: "Outside store", site: "outside" },
      { id: "vm-y", title: "Other store", site: "other" },
    ];
    await renderView(<ExperimentsView scopeId={null} />);
    expect(
      await body().findByText(/This organization's sites run outside deco/),
    ).toBeTruthy();
    expect(body().queryByTestId("locked")).toBeNull();
  });

  test("one site on deco keeps the org's list", async () => {
    state.orgFlag = true;
    state.external = new Set(["vm-x"]);
    state.projects = [
      { id: "vm-x", title: "Outside store", site: "outside" },
      { id: "vm-7", title: "Store", site: "store" },
    ];
    state.studioTests = new Set(["store"]);
    await renderView(<ExperimentsView scopeId={null} />);
    expect((await body().findByTestId("v7-row")).textContent).toBe(
      "store test",
    );
    expect(
      body().queryByText("A/B tests only run on sites on deco"),
    ).toBeNull();
  });

  test("with sites but neither, it says tests are off", async () => {
    state.projects = [{ id: "vm-7", title: "Store", site: "store" }];
    await renderView(<ExperimentsView scopeId={null} />);
    expect(
      await body().findByText("A/B tests aren't available to you yet"),
    ).toBeTruthy();
    expect(body().queryByTestId("locked")).toBeNull();
  });

  test("without a site, it offers to add one", async () => {
    state.projects = [];
    await renderView(<ExperimentsView scopeId={null} />);
    expect(await body().findByTestId("locked")).toBeTruthy();
  });
});
