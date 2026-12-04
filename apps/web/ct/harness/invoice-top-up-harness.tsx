/**
 * "Add to my invoice" for AI credits, over the real component and hooks. The
 * spec answers AI_CREDITS_INVOICE_STATUS / _TOPUP at the network edge.
 */
import { Suspense } from "react";
import {
  createMemoryHistory,
  createRootRoute,
  createRouter,
  RouterProvider,
} from "@tanstack/react-router";
import { Toaster } from "@decocms/ui/components/sonner.tsx";
import { InvoiceTopUp } from "@/components/credits/invoice-top-up";
import { ProjectContextProvider } from "@/sdk";

const ORG = { id: "org_acme", name: "Acme", slug: "acme", logo: null };
const PROJECT = { id: "org-admin", slug: "org-admin" };

function Shell() {
  return (
    <ProjectContextProvider org={ORG} project={PROJECT}>
      <div data-testid="card" className="mx-auto w-full max-w-[480px] p-6">
        <Suspense fallback={null}>
          <InvoiceTopUp />
        </Suspense>
      </div>
      <Toaster />
    </ProjectContextProvider>
  );
}

const router = createRouter({
  routeTree: createRootRoute({ component: Shell }),
  history: createMemoryHistory({ initialEntries: ["/acme/settings"] }),
});

export function InvoiceTopUpHarness() {
  return <RouterProvider router={router} />;
}
