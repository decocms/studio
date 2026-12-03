/**
 * The Monitor's "connect more sources" card over what the page builds it from:
 * the org's Shopify monitor flag, its connections and its stores, read by the
 * real hooks from `/api/acme/...`, which the spec answers. The lines come from
 * the `ordersSource` and `connectSteps` that `useLiveBoard` and `MonitorPage`
 * use, so the card here is the card there.
 */

import { Suspense } from "react";
import {
  createMemoryHistory,
  createRootRoute,
  createRouter,
  RouterProvider,
} from "@tanstack/react-router";
import { Toaster } from "@decocms/ui/components/sonner.tsx";
import {
  connectSteps,
  ordersSource,
  type SourceId,
  type SourceRow,
} from "@/components/monitor/board";
import { ConnectMore } from "@/components/monitor/locked";
import { connectLink } from "@/components/monitor/parts";
import { useOrderMonitorStores } from "@/hooks/use-order-monitor";
import { useOrgFlag } from "@/hooks/use-organization-settings";
import { ProjectContextProvider, useConnections } from "@/sdk";

const ORG = { id: "org_acme", name: "Acme", slug: "acme", logo: null };
const PROJECT = { id: "org-admin", slug: "org-admin" };

const SOURCES: readonly SourceId[] = ["orders", "analytics", "site", "deploys"];

const notConnected = (id: SourceId): SourceRow => ({
  id,
  state: "off",
  detail: null,
  lastEventAt: null,
  lakeRows: null,
});

function Card() {
  const shopifyMonitor = useOrgFlag("order_monitor_shopify");
  const connections = useConnections();
  const stores = useOrderMonitorStores(ORG.slug, true);
  const sources = [
    ordersSource({
      stores: (stores.data ?? []).map((store) => store.platform),
      connections,
      storesConfirmed: stores.isSuccess,
      shopifyMonitor,
    }),
    notConnected("analytics"),
    notConnected("site"),
    notConnected("deploys"),
  ];
  return (
    <div data-testid="card" className="mx-auto w-full max-w-[720px] p-6">
      <ConnectMore
        steps={connectSteps(sources, SOURCES)}
        link={connectLink(ORG.slug, null)}
      />
    </div>
  );
}

function Shell() {
  return (
    <ProjectContextProvider org={ORG} project={PROJECT}>
      <Suspense fallback={null}>
        <Card />
      </Suspense>
      <Toaster />
    </ProjectContextProvider>
  );
}

const router = createRouter({
  routeTree: createRootRoute({ component: Shell }),
  history: createMemoryHistory({ initialEntries: ["/acme/monitoring"] }),
});

export function MonitorConnectHarness() {
  return <RouterProvider router={router} />;
}
