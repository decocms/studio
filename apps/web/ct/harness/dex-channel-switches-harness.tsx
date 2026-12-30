/**
 * The built-in Dex's settings over the real hooks: the automation, its
 * starters and where it answers are read and written through
 * `/api/acme/...`, which the spec answers.
 */

import { Suspense } from "react";
import {
  createMemoryHistory,
  createRootRoute,
  createRouter,
  RouterProvider,
} from "@tanstack/react-router";
import { Toaster } from "@decocms/ui/components/sonner.tsx";
import { ChannelTriggerDialog } from "@/components/automations/channel-trigger-dialog.tsx";
import { useAutomation } from "@/hooks/use-automations";
import { ProjectContextProvider } from "@/sdk";
import { BuiltinAutomationSettings } from "@/views/automations/builtin-automation-settings.tsx";

const ORG = { id: "org_acme", name: "Acme", slug: "acme", logo: null };
const PROJECT = { id: "org-admin", slug: "org-admin" };

function Settings() {
  const automation = useAutomation("auto_dex_org");
  return automation.data ? (
    <BuiltinAutomationSettings automation={automation.data} />
  ) : null;
}

function Shell() {
  return (
    <ProjectContextProvider org={ORG} project={PROJECT}>
      <Suspense fallback={null}>
        <div className="w-160 p-6">
          <Settings />
        </div>
      </Suspense>
      <Toaster />
    </ProjectContextProvider>
  );
}

const router = createRouter({
  routeTree: createRootRoute({ component: Shell }),
  history: createMemoryHistory({ initialEntries: ["/acme/settings"] }),
});

export function DexChannelSwitchesHarness() {
  return <RouterProvider router={router} />;
}

/** The starter dialog, as any other automation opens it. */
export function ChannelTriggerDialogHarness() {
  return (
    <ProjectContextProvider org={ORG} project={PROJECT}>
      <Suspense fallback={null}>
        <ChannelTriggerDialog
          automationId="auto_1"
          open
          onOpenChange={() => {}}
        />
      </Suspense>
    </ProjectContextProvider>
  );
}
