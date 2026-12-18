/** Throwaway: the deco.chat setup panel over the real hooks, for PR screenshots. */
import "@decocms/ui/styles/global.css";
import { Suspense } from "react";
import {
  createMemoryHistory,
  createRootRoute,
  createRouter,
  RouterProvider,
} from "@tanstack/react-router";
import { Toaster } from "@decocms/ui/components/sonner.tsx";
import { ProjectContextProvider } from "@/sdk";
import { ChatPanel } from "@/views/channels/chat-panel.tsx";

const ORG = { id: "org_example", name: "Example", slug: "example", logo: null };
const PROJECT = { id: "org-admin", slug: "org-admin" };

function Shell() {
  return (
    <ProjectContextProvider org={ORG} project={PROJECT}>
      <Suspense fallback={null}>
        <div
          data-testid="shot"
          className="w-[640px] bg-background p-6 text-foreground"
        >
          <ChatPanel
            connection={{
              id: "conn_chat",
              source: "chat",
              external_id: "bot-example",
              name: "Example bot",
              kind: "bot",
              created_by: null,
            } as never}
          />
        </div>
      </Suspense>
      <Toaster />
    </ProjectContextProvider>
  );
}

const router = createRouter({
  routeTree: createRootRoute({ component: Shell }),
  history: createMemoryHistory({ initialEntries: ["/example/context/channels"] }),
});

export function ChatPanelHarness() {
  return <RouterProvider router={router} />;
}
