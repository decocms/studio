/**
 * A conversation's Sharing panel and the list's bulk bar over the real hooks:
 * the conversation, the org's labels and the viewer's capabilities are read
 * from `/api/acme/...`, which the spec answers.
 */

import { Suspense } from "react";
import {
  createMemoryHistory,
  createRootRoute,
  createRouter,
  RouterProvider,
} from "@tanstack/react-router";
import { Toaster } from "@decocms/ui/components/sonner.tsx";
import { ProjectContextProvider } from "@/sdk";
import { BulkBar } from "@/views/channels/conversation-list-tools.tsx";
import {
  ConversationSharing,
  useConversation,
} from "@/views/channels/conversation-sharing.tsx";

const ORG = { id: "org_acme", name: "Acme", slug: "acme", logo: null };
const PROJECT = { id: "org-admin", slug: "org-admin" };
const CONNECTION = "chan_example";
const CONVERSATION = "c-1";

function Panel() {
  const conversation = useConversation(CONNECTION, CONVERSATION, undefined);
  if (!conversation.data) return null;
  return (
    <div className="flex w-80 flex-col">
      <ConversationSharing
        connectionId={CONNECTION}
        conversation={conversation.data}
        onClose={() => {}}
        onManageLabels={() => {}}
      />
      <BulkBar
        connectionId={CONNECTION}
        selected={[conversation.data]}
        onDone={() => {}}
      />
    </div>
  );
}

function Shell() {
  return (
    <ProjectContextProvider org={ORG} project={PROJECT}>
      <Suspense fallback={null}>
        <Panel />
      </Suspense>
      <Toaster />
    </ProjectContextProvider>
  );
}

const router = createRouter({
  routeTree: createRootRoute({ component: Shell }),
  history: createMemoryHistory({ initialEntries: ["/acme/context/channels"] }),
});

export function ChannelSharingHarness() {
  return <RouterProvider router={router} />;
}
