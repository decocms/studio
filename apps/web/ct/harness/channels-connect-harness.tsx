import { useState } from "react";
import { Toaster } from "@decocms/ui/components/sonner.tsx";
import { ProjectContextProvider } from "@/sdk/context/project-context";
import { ConnectDialog } from "@/views/channels/connection-dialogs";

/**
 * The connect dialog inside the one provider it reads (the organization),
 * with a toaster for its last step. Tool calls go out over HTTP as in the
 * app; the spec answers them at the network.
 */
export function ChannelsConnectHarness() {
  const [open, setOpen] = useState(true);
  return (
    <ProjectContextProvider
      org={{
        id: "org_example",
        name: "Example org",
        slug: "org_example",
        logo: null,
      }}
      project={{ id: "project_example", slug: "project_example" }}
    >
      <span data-testid="dialog-open" hidden>
        {open ? "open" : "closed"}
      </span>
      <ConnectDialog open={open} onOpenChange={setOpen} onCreated={() => {}} />
      <Toaster />
    </ProjectContextProvider>
  );
}
