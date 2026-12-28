/**
 * Connecting Shopify from the Monitor: the Shopify connection's own form, in
 * the dialog the reports app opens it in. A Shopify connection the org already
 * has is opened to finish; with none, the first save creates it. Saving is
 * what gets the store monitored: the server installs the order ingest on a
 * Shopify connection saved with its store and a credential.
 */

import { Suspense, useRef, useState } from "react";
import { useQueryClient } from "@tanstack/react-query";
import { Plus } from "@untitledui/icons";
import { toast } from "sonner";
import { Button } from "@decocms/ui/components/button.tsx";
import type { OrderMonitorStore } from "@decocms/shared/order-monitor";
import { useT } from "@/i18n/use-t.ts";
import { authClient } from "@/lib/auth-client";
import { KEYS } from "@/lib/query-keys";
import { callStudioTool } from "@/lib/studio-tools";
import { CompanionFormDialog } from "@/routes/reports-onboarding/companion-card.tsx";
import { ShopifyConfigForm } from "@/routes/reports-onboarding/companion-forms/shopify-config-form.tsx";
import { createCompanionConnection } from "@/routes/reports-onboarding/create-companion-connection.ts";
import {
  SELF_MCP_ALIAS_ID,
  useConnections,
  useMCPClient,
  useProjectContext,
} from "@/sdk";
import { invalidateCollectionQueries } from "@/sdk/hooks/use-collections";
import { SHOPIFY_APP, shopifyCard } from "./shopify-card";

/** Connect Shopify: the row's button, and the dialog it opens. */
export function ShopifyConnectButton({
  label,
  className,
  variant,
}: {
  label: string;
  className?: string;
  variant?: "outline";
}) {
  const [open, setOpen] = useState(false);
  return (
    <>
      <Button
        size="sm"
        variant={variant}
        className={className}
        onClick={() => setOpen(true)}
      >
        <Plus size={14} />
        {label}
      </Button>
      {open && (
        <Suspense fallback={null}>
          <ShopifyConnectDialog onClose={() => setOpen(false)} />
        </Suspense>
      )}
    </>
  );
}

function ShopifyConnectDialog({ onClose }: { onClose: () => void }) {
  const t = useT();
  const { org } = useProjectContext();
  const { data: session } = authClient.useSession();
  const queryClient = useQueryClient();
  const connections = useConnections();
  const selfClient = useMCPClient({
    connectionId: SELF_MCP_ALIAS_ID,
    orgId: org.id,
    orgSlug: org.slug,
  });
  // As the dialog opened: a save refreshes the connections, and the form must
  // not be rebuilt under the person typing in it.
  const [card] = useState(() => shopifyCard(connections));
  const [saving, setSaving] = useState(false);
  const created = useRef<string | null>(null);
  const saved = useRef(false);

  const refreshConnections = () =>
    invalidateCollectionQueries(queryClient, org.id, "CONNECTIONS");

  // A retry after a refused save reuses what the first try created.
  const createConnection = async () => {
    if (created.current) return created.current;
    const { item } = await callStudioTool(
      org.slug,
      "COLLECTION_REGISTRY_APP_GET",
      { name: SHOPIFY_APP },
    );
    const id = item
      ? await createCompanionConnection({
          selfClient,
          registryItem: item,
          orgId: org.id,
          userId: session?.user?.id ?? "",
        })
      : null;
    if (!id) throw new Error(t("monitor.shopify.unavailable"));
    created.current = id;
    return id;
  };

  const onSaved = async () => {
    saved.current = true;
    refreshConnections();
    await queryClient.invalidateQueries({
      queryKey: KEYS.orderMonitor(org.slug),
    });
    // The server installs the order ingest with the save and only logs when it
    // can't: without a store to show for it, say so instead of going quiet.
    const stores = queryClient.getQueryState<OrderMonitorStore[]>(
      KEYS.orderMonitorStores(org.slug),
    );
    if (
      stores?.status === "success" &&
      !stores.data?.some((store) => store.platform === "shopify")
    ) {
      toast.warning(t("monitor.shopify.notMonitored"));
    }
  };

  const close = () => {
    // Closed with nothing saved: the connection a refused save left holds
    // neither a store nor a credential.
    const abandoned = saved.current ? null : created.current;
    if (abandoned) {
      void selfClient
        .callTool({
          name: "COLLECTION_CONNECTIONS_DELETE",
          arguments: { id: abandoned },
        })
        .then(refreshConnections);
    }
    onClose();
  };

  return (
    <CompanionFormDialog
      card={card}
      description={t("monitor.shopify.description")}
      open
      onOpenChange={(open) => !open && close()}
      locked={saving}
    >
      <ShopifyConfigForm
        card={card}
        selfClient={selfClient}
        org={org}
        onDone={close}
        onIsPendingChange={setSaving}
        createConnection={createConnection}
        onSaved={onSaved}
      />
    </CompanionFormDialog>
  );
}
