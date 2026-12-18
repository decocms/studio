/** The Deploys tab: what shipped and when. It never says what a deploy did: an hour of orders can't tell that apart from the day's own swings. */

import { useT } from "@/i18n/use-t.ts";
import { formatTimeAgo } from "@/lib/format-time";
import { MetricCard } from "@/layouts/task-board/analytics-sections";
import type { Deploy } from "./board";
import { DeployTimeline } from "./deploy-timeline";
import { DeploysTable } from "./deploys-table";
import { fmtTime } from "./parts";

export function DeploysView({
  deploys,
  history,
  orgSlug,
  scopeId,
}: {
  deploys: readonly Deploy[];
  history: readonly Deploy[] | null;
  orgSlug: string;
  scopeId: string | null;
}) {
  const t = useT();
  const latest = (history ?? deploys).reduce<Deploy | null>(
    (last, d) => (!last || Date.parse(d.at) > Date.parse(last.at) ? d : last),
    null,
  );
  return (
    <div className="flex flex-col gap-4">
      <div className="grid grid-cols-1 gap-4 sm:grid-cols-2">
        <MetricCard title={t("monitor.deploys.title")} value={deploys.length} />
        <MetricCard
          title={t("monitor.deploys.latest")}
          value={latest ? formatTimeAgo(new Date(latest.at)) : "—"}
          caption={
            latest && (
              <span
                className="text-meta block truncate"
                title={fmtTime(latest.at)}
              >
                {latest.message}
              </span>
            )
          }
        />
      </div>
      {history && <DeployTimeline deploys={history} showProject={!scopeId} />}
      <div className="mt-6">
        <DeploysTable
          deploys={deploys}
          orgSlug={orgSlug}
          showProject={!scopeId}
        />
      </div>
    </div>
  );
}
