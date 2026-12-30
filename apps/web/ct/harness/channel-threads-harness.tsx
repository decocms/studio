/**
 * A channel connection with one conversation open, over the real hooks: the
 * conversation list, its messages and a thread are read from
 * `/api/acme/tools/...`, which the spec answers with synthetic rows.
 */

import { Suspense } from "react";
import {
  createMemoryHistory,
  createRootRoute,
  createRouter,
  RouterProvider,
} from "@tanstack/react-router";
import { Page } from "@/components/page";
import { ProjectContextProvider } from "@/sdk";
import { ConnectionView } from "@/views/channels/connection-view.tsx";

const ORG = { id: "org_acme", name: "Acme", slug: "acme", logo: null };
const PROJECT = { id: "org-admin", slug: "org-admin" };

function shell(source: string, conversationId: string) {
  return function Shell() {
    return (
      <ProjectContextProvider org={ORG} project={PROJECT}>
        <Page.Breadcrumbs.Provider>
          <Suspense fallback={null}>
            <div className="@container flex h-[720px] w-full flex-col">
              <ConnectionView
                connection={{
                  id: "chan_example",
                  source,
                  external_id: "example",
                  name: "Example workspace",
                  kind: null,
                  created_by: null,
                  created_at: "2026-11-01T00:00:00.000Z",
                  updated_at: "2026-11-01T00:00:00.000Z",
                  last_event_at: null,
                  webhook_verified_at: null,
                  // Not shared: the sharing panel stays out of the way.
                  virtual: true,
                  credential: "connection-token",
                }}
                conversationId={conversationId}
                onOpen={() => {}}
                onManageLabels={() => {}}
              />
            </div>
          </Suspense>
        </Page.Breadcrumbs.Provider>
      </ProjectContextProvider>
    );
  };
}

export function ChannelThreadsHarness({
  source,
  conversationId,
}: {
  source: string;
  conversationId: string;
}) {
  const router = createRouter({
    routeTree: createRootRoute({ component: shell(source, conversationId) }),
    history: createMemoryHistory({
      initialEntries: ["/acme/context/channels"],
    }),
  });
  return <RouterProvider router={router} />;
}
