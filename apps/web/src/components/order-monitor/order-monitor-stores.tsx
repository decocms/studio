/**
 * The org Monitoring page's Stores tab: one row per monitored store with each
 * rule's last verdict (from `order_monitor_state`, no lake query), and the
 * store's day once one is picked.
 */

import { ArrowLeft } from "@untitledui/icons";
import { Button } from "@decocms/ui/components/button.tsx";
import { EmptyState } from "@decocms/ui/components/empty-state.tsx";
import { Skeleton } from "@decocms/ui/components/skeleton.tsx";
import {
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from "@decocms/ui/components/table.tsx";
import {
  type OrderMonitorRule,
  orderMonitorPlatformNames,
  orderMonitorRulesOfAny,
  type OrderMonitorStore,
} from "@decocms/shared/order-monitor";
import { formatTimeAgo } from "@/lib/format-time";
import { useT } from "@/i18n/use-t.ts";
import { useOrderMonitorStores } from "@/hooks/use-order-monitor";
import { useOrgFlag } from "@/hooks/use-organization-settings";
import {
  OrderMonitorDayView,
  OrderMonitorStatusBadge,
  ruleLabel,
} from "./order-monitor-day";

function StoreRow({
  store,
  rules,
  onSelect,
}: {
  store: OrderMonitorStore;
  /** The table's columns; a rule this store isn't judged by shows a dash. */
  rules: readonly OrderMonitorRule[];
  onSelect: () => void;
}) {
  const t = useT();
  return (
    <TableRow
      className="cursor-pointer"
      role="button"
      tabIndex={0}
      onClick={onSelect}
      onKeyDown={(e) => {
        if (e.key === "Enter" || e.key === " ") {
          e.preventDefault();
          onSelect();
        }
      }}
    >
      <TableCell className="font-medium text-foreground">
        {store.title}
      </TableCell>
      {rules.map((rule) => {
        const state = store.rules.find((r) => r.rule === rule);
        return (
          <TableCell key={rule}>
            {state ? (
              <div className="flex flex-col gap-1">
                <div className="flex items-center gap-2">
                  <OrderMonitorStatusBadge status={state.status} />
                  <span className="text-xs text-muted-foreground">
                    {t("orderMonitor.since", {
                      ago: formatTimeAgo(new Date(state.since)),
                    })}
                  </span>
                </div>
                <span className="text-xs tabular-nums text-muted-foreground">
                  {rule === "card_failures"
                    ? t("orderMonitor.cardsThroughShort", {
                        observed: state.verdict.observed,
                        tried: state.verdict.expected,
                      })
                    : t("orderMonitor.observedOfExpected", {
                        observed: state.verdict.observed,
                        expected: Math.round(state.verdict.expected),
                      })}
                </span>
              </div>
            ) : (
              <span className="text-xs text-muted-foreground">—</span>
            )}
          </TableCell>
        );
      })}
    </TableRow>
  );
}

export function OrderMonitorStoresTab({
  orgSlug,
  store,
  at,
  onSelect,
}: {
  orgSlug: string;
  /** The selected store's connection id. */
  store: string | undefined;
  at: string | undefined;
  onSelect: (selection: { store?: string; at?: string }) => void;
}) {
  const t = useT();
  const shopifyMonitor = useOrgFlag("order_monitor_shopify");
  const wakeMonitor = useOrgFlag("order_monitor_wake");
  const storesQuery = useOrderMonitorStores(orgSlug, true);
  const stores = storesQuery.data ?? [];
  // A rule no store here is judged by has no column.
  const rules = orderMonitorRulesOfAny(stores.map((s) => s.platform));

  if (storesQuery.isLoading) {
    return <Skeleton className="m-4 h-40" />;
  }
  if (storesQuery.error) {
    return (
      <EmptyState
        title={t("orderMonitor.storesErrorTitle")}
        description={storesQuery.error.message}
      />
    );
  }

  const selected = store
    ? stores.find((s) => s.connectionId === store)
    : undefined;
  if (store) {
    return (
      <div className="mx-auto flex w-full max-w-[1200px] flex-col gap-4 px-4 pt-1 pb-6 md:px-10">
        <div className="flex items-center gap-2">
          <Button
            variant="ghost"
            size="sm"
            onClick={() => onSelect({})}
            className="gap-1"
          >
            <ArrowLeft className="size-4" />
            {t("orderMonitor.allStores")}
          </Button>
          <h2 className="text-base font-semibold text-foreground">
            {selected?.title ?? store}
          </h2>
        </div>
        <OrderMonitorDayView
          orgSlug={orgSlug}
          connectionId={store}
          at={at}
          onAtChange={(next) => onSelect({ store, at: next })}
        />
      </div>
    );
  }

  if (stores.length === 0) {
    return (
      <EmptyState
        title={t("orderMonitor.noStoresTitle")}
        description={
          shopifyMonitor || wakeMonitor
            ? t("orderMonitor.noStoresBodyAnyPlatform", {
                platforms: orderMonitorPlatformNames([
                  "vtex",
                  ...(shopifyMonitor ? (["shopify"] as const) : []),
                  ...(wakeMonitor ? (["wake"] as const) : []),
                ]),
              })
            : t("orderMonitor.noStoresBody")
        }
      />
    );
  }

  return (
    <div className="mx-auto w-full max-w-[1200px] overflow-auto px-4 pt-1 pb-6 md:px-10">
      <Table>
        <TableHeader>
          <TableRow>
            <TableHead>{t("orderMonitor.store")}</TableHead>
            {rules.map((rule) => (
              <TableHead key={rule}>{ruleLabel(rule, t)}</TableHead>
            ))}
          </TableRow>
        </TableHeader>
        <TableBody>
          {stores.map((s) => (
            <StoreRow
              key={s.connectionId}
              store={s}
              rules={rules}
              onSelect={() => onSelect({ store: s.connectionId })}
            />
          ))}
        </TableBody>
      </Table>
    </div>
  );
}
