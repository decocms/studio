/**
 * The built-in Dex's settings over the real hooks: where it answers is read
 * and written through `/api/acme/...`, which the spec answers.
 */

import { Suspense } from "react";
import {
  createMemoryHistory,
  createRootRoute,
  createRouter,
  RouterProvider,
} from "@tanstack/react-router";
import { Toaster } from "@decocms/ui/components/sonner.tsx";
import type { AutomationDetail } from "@/hooks/use-automations";
import { ProjectContextProvider } from "@/sdk";
import { BuiltinAutomationSettings } from "@/views/automations/builtin-automation-settings.tsx";

const ORG = { id: "org_acme", name: "Acme", slug: "acme", logo: null };
const PROJECT = { id: "org-admin", slug: "org-admin" };

const DEX: AutomationDetail = {
  id: "auto_dex_org",
  name: "Dex",
  active: true,
  created_by: "user_dex",
  created_at: "2026-12-01T00:00:00.000Z",
  updated_at: "2026-12-01T00:00:00.000Z",
  virtual_mcp_id: "vir_1",
  system_key: "dex",
  messages: [],
  models: {},
  tools: null,
  maxAgentSteps: null,
  temperature: 0.5,
  tool_call: null,
  triggers: [
    {
      id: "trig_1",
      type: "channel_trigger",
      cron_expression: null,
      connection_id: null,
      event_type: "message",
      params: { conversation: true },
      last_run_at: null,
      next_run_at: null,
      api_key_id: null,
      column_key: null,
      from: null,
      created_at: "2026-12-01T00:00:00.000Z",
    },
  ],
};

function Shell() {
  return (
    <ProjectContextProvider org={ORG} project={PROJECT}>
      <Suspense fallback={null}>
        <div className="w-160 p-6">
          <BuiltinAutomationSettings automation={DEX} />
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
