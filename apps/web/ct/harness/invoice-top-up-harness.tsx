/**
 * "Add to my invoice" for AI credits, over the real component and hooks. The
 * spec answers AI_CREDITS_INVOICE_STATUS / _TOPUP at the network edge.
 */
import { Suspense, useState } from "react";
import {
  createMemoryHistory,
  createRootRoute,
  createRouter,
  RouterProvider,
} from "@tanstack/react-router";
import { Toaster } from "@decocms/ui/components/sonner.tsx";
import { InvoiceTopUp } from "@/components/credits/invoice-top-up";
import { TopUpAmounts } from "@/components/credits/top-up-amounts";
import { ProjectContextProvider } from "@/sdk";

const ORG = { id: "org_acme", name: "Acme", slug: "acme", logo: null };
const PROJECT = { id: "org-admin", slug: "org-admin" };

/** `picker`: the whole amount picker the credits dialogs show, card presets
 *  and the invoice option together — what the client actually sees. */
function Shell({ picker }: { picker: boolean }) {
  return (
    <ProjectContextProvider org={ORG} project={PROJECT}>
      <div data-testid="card" className="mx-auto w-full max-w-[480px] p-6">
        <Suspense fallback={null}>
          {picker ? <TopUpAmounts source="empty_state" /> : <InvoiceTopUp />}
        </Suspense>
      </div>
      <Toaster />
    </ProjectContextProvider>
  );
}

export function InvoiceTopUpHarness({ picker = false }: { picker?: boolean }) {
  const [router] = useState(() =>
    createRouter({
      routeTree: createRootRoute({
        component: () => <Shell picker={picker} />,
      }),
      history: createMemoryHistory({ initialEntries: ["/acme/settings"] }),
    }),
  );
  return <RouterProvider router={router} />;
}
