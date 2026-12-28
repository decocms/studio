/**
 * Another org the Monitor looks into: `all` or one org's slug, from an admin
 * org only (`?customer=`). The order-monitor reads pass it as `?org=`; the
 * API refuses it to anyone else. An admin org opens on `all`, so its own
 * board needs a value of its own: `own`.
 */

import { Combobox } from "@decocms/ui/components/combobox.tsx";
import { useOrderMonitorAdminOrgs } from "@/hooks/use-order-monitor";
import { useT } from "@/i18n/use-t.ts";

export const OWN_ORG = "own";

export function MonitorOrgPicker({
  orgSlug,
  value,
  onChange,
}: {
  orgSlug: string;
  value: string | undefined;
  onChange: (customer: string) => void;
}) {
  const t = useT();
  const { data } = useOrderMonitorAdminOrgs(orgSlug);
  if (!data?.isAdmin) return null;
  const options = [
    { value: OWN_ORG, label: t("monitor.customer.own") },
    { value: "all", label: t("monitor.customer.all") },
    ...data.orgs
      .filter((o) => o.slug !== orgSlug)
      .map((o) => ({ value: o.slug, label: o.name || o.slug })),
  ];
  return (
    <Combobox
      options={options}
      value={value ?? OWN_ORG}
      onChange={onChange}
      // Narrow on a phone, so the bar keeps the sidebar toggle in view.
      width="w-32 sm:w-[220px]"
      contentClassName="min-w-56"
      placeholder={t("monitor.customer.placeholder")}
      searchPlaceholder={t("monitor.customer.search")}
      emptyMessage={t("monitor.customer.empty")}
    />
  );
}
