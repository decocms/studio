/**
 * Today's deploys: when, which project, what changed and who shipped it, and
 * the task that came from one, once there is one.
 */

import { Link } from "@tanstack/react-router";
import { Button } from "@decocms/ui/components/button.tsx";
import {
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from "@decocms/ui/components/table.tsx";
import { taskKey } from "@decocms/shared/task-key";
import { SettingsSection } from "@/components/settings/settings-section";
import { useT } from "@/i18n/use-t.ts";
import { formatTimeAgo } from "@/lib/format-time";
import type { Deploy } from "./board";
import { fmtTime } from "./parts";

function Action({ deploy, orgSlug }: { deploy: Deploy; orgSlug: string }) {
  const key = deploy.task ? taskKey(orgSlug, deploy.task.keySeq) : null;
  if (key) {
    return (
      <Button asChild variant="secondary" size="sm">
        <Link to="/$org/t/$taskKey" params={{ org: orgSlug, taskKey: key }}>
          {key}
        </Link>
      </Button>
    );
  }
  return null;
}

export function DeploysTable({
  deploys,
  orgSlug,
  showProject,
}: {
  deploys: readonly Deploy[];
  orgSlug: string;
  showProject: boolean;
}) {
  const t = useT();
  return (
    <SettingsSection description={t("monitor.deploys.caption")}>
      {deploys.length === 0 ? (
        <p className="surface px-4 py-4 text-sm text-muted-foreground">
          {t("monitor.deploys.empty")}
        </p>
      ) : (
        <div className="surface overflow-x-auto">
          <Table variant="flush">
            <TableHeader>
              <TableRow>
                <TableHead className="pl-4">
                  {t("monitor.deploys.when")}
                </TableHead>
                {showProject && (
                  <TableHead>{t("monitor.deploys.project")}</TableHead>
                )}
                <TableHead>{t("monitor.deploys.change")}</TableHead>
                <TableHead className="pr-4" />
              </TableRow>
            </TableHeader>
            <TableBody>
              {deploys.map((deploy) => (
                <TableRow key={deploy.id}>
                  <TableCell className="pl-4 align-top">
                    <span
                      className="whitespace-nowrap text-sm tnum text-foreground"
                      title={fmtTime(deploy.at)}
                    >
                      {formatTimeAgo(new Date(deploy.at))}
                    </span>
                  </TableCell>
                  {showProject && (
                    <TableCell className="align-top text-sm text-foreground">
                      {deploy.projectTitle}
                    </TableCell>
                  )}
                  <TableCell className="max-w-80 align-top">
                    <div className="flex flex-col">
                      <span className="truncate text-sm font-medium text-foreground">
                        {deploy.message}
                      </span>
                      <span className="text-meta">
                        {deploy.kind === "rollout"
                          ? `${t("monitor.chart.rollout")} · ${deploy.author}`
                          : deploy.author}
                      </span>
                    </div>
                  </TableCell>
                  <TableCell className="pr-4 text-right align-top">
                    <Action deploy={deploy} orgSlug={orgSlug} />
                  </TableCell>
                </TableRow>
              ))}
            </TableBody>
          </Table>
        </div>
      )}
    </SettingsSection>
  );
}
