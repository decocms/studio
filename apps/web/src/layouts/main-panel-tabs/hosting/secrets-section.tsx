/**
 * Secrets. Write-only on the control-plane: the list carries names only, and
 * a value is typed once, into the add dialog, and never rendered again.
 */

import { useState } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { AlertCircle, Clock, Lock01, Plus, Trash01 } from "@untitledui/icons";
import { toast } from "sonner";
import {
  Alert,
  AlertDescription,
  AlertTitle,
} from "@decocms/ui/components/alert.tsx";
import { Badge } from "@decocms/ui/components/badge.tsx";
import { Button } from "@decocms/ui/components/button.tsx";
import {
  Dialog,
  DialogContent,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@decocms/ui/components/dialog.tsx";
import { EmptyState } from "@decocms/ui/components/empty-state.tsx";
import { IconButton } from "@decocms/ui/components/icon-button.tsx";
import { Input } from "@decocms/ui/components/input.tsx";
import { Label } from "@decocms/ui/components/label.tsx";
import {
  Tooltip,
  TooltipContent,
  TooltipTrigger,
} from "@decocms/ui/components/tooltip.tsx";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@decocms/ui/components/select.tsx";
import { KEYS } from "@/lib/query-keys";
import { useT } from "@/i18n/use-t.ts";
import {
  errorText,
  fetchJson,
  isPendingDeploy,
  list,
  mutateJson,
  secretSaveOutcome,
  secretsAwaitingWorker,
  secretsMissingOnWorker,
  secretsPendingDeploy,
  secretStillOnWorker,
  type EnvScope,
  type Secret,
} from "./api";
import { DeployButton } from "./deployments-section";
import {
  ConfirmDeleteDialog,
  HostingSection,
  ListCard,
  ListMessage,
  ListRow,
  RowsSkeleton,
  ScopeBadge,
} from "./shell";

type SecretKey = { name: string; scope: EnvScope };

/** After a redeploy queued from here, how often and for how long the list is
 *  re-read: a build takes minutes and nothing pushes its outcome to this tab. */
const WATCH_EVERY_MS = 15_000;
const WATCH_FOR_MS = 10 * 60_000;

export function SecretsSection({
  base,
  orgSlug,
  site,
  secrets,
  isLoading,
  error,
}: {
  base: string;
  orgSlug: string;
  site: string;
  secrets: Secret[];
  isLoading: boolean;
  error: unknown;
}) {
  const t = useT();
  const queryClient = useQueryClient();
  const [addOpen, setAddOpen] = useState(false);
  const [addName, setAddName] = useState("");
  const [addValue, setAddValue] = useState("");
  const [addScope, setAddScope] = useState<EnvScope>("runtime");
  const [deleteTarget, setDeleteTarget] = useState<SecretKey | null>(null);
  // Set by a redeploy queued from the notice. It carries the site (`base`) it
  // belongs to: the tab stays mounted while the route moves to another site.
  const [watch, setWatch] = useState<{ base: string; until: number } | null>(
    null,
  );
  const watchUntil = watch?.base === base ? watch.until : null;

  const invalidate = () =>
    queryClient.invalidateQueries({
      queryKey: KEYS.hostingSecrets(orgSlug, site),
    });

  // A second observer on the list the parent reads: it only fetches after a
  // redeploy queued from the notice, until the worker has caught up on every
  // secret or the build had time to finish.
  useQuery({
    queryKey: KEYS.hostingSecrets(orgSlug, site),
    queryFn: () => fetchJson(`${base}/secrets`),
    enabled: watchUntil != null,
    retry: false,
    staleTime: WATCH_EVERY_MS,
    refetchInterval: (q) =>
      watchUntil != null &&
      Date.now() < watchUntil &&
      secretsAwaitingWorker(list<Secret>(q.state.data, "secrets"))
        ? WATCH_EVERY_MS
        : false,
  });

  // Both come from the list, so the notice survives leaving the tab and a
  // reload. A row waiting for a deploy counts as that only, never as both.
  const pendingDeploy = secretsPendingDeploy(secrets);
  const missingOnWorker = secretsMissingOnWorker(secrets);

  const putMutation = useMutation({
    mutationFn: (input: { name: string; value: string; scope: EnvScope }) =>
      mutateJson(`${base}/secrets`, "PUT", input),
    onSuccess: (res) => {
      invalidate();
      const outcome = secretSaveOutcome(res);
      if (outcome === "pending-deploy") {
        // Stored, and the worker gets it at the next production code deploy.
        // The list re-read above flags the row, and the notice offers the
        // deploy.
        toast.info(t("mainPanelTabs.hostingTab.toastSecretPendingDeploy"));
      } else if (outcome === "not-on-worker") {
        // Stored, but the push failed and nothing retries it: the site
        // doesn't see the value yet — say so instead of a plain "saved".
        toast.warning(t("mainPanelTabs.hostingTab.toastSecretNotOnWorker"));
      } else {
        toast.success(t("mainPanelTabs.hostingTab.toastSecretSaved"));
      }
      setAddOpen(false);
      setAddName("");
      setAddValue("");
      setAddScope("runtime");
    },
    onError: (err) => toast.error(errorText(err)),
  });

  const deleteMutation = useMutation({
    // A name may exist in both scopes, so DELETE carries the scope.
    mutationFn: (target: SecretKey) =>
      mutateJson(
        `${base}/secrets/${encodeURIComponent(target.name)}?scope=${target.scope}`,
        "DELETE",
      ),
    onSuccess: (res) => {
      invalidate();
      if (secretStillOnWorker(res)) {
        toast.warning(
          t("mainPanelTabs.hostingTab.toastSecretDeletedStillOnWorker"),
        );
      } else {
        toast.success(t("mainPanelTabs.hostingTab.toastSecretDeleted"));
      }
      setDeleteTarget(null);
    },
    onError: (err) => toast.error(errorText(err)),
  });

  const handleAdd = () => {
    const name = addName.trim();
    if (!name) {
      toast.error(t("mainPanelTabs.hostingTab.errorSecretNameRequired"));
      return;
    }
    if (!addValue) {
      toast.error(t("mainPanelTabs.hostingTab.errorSecretValueRequired"));
      return;
    }
    putMutation.mutate({ name, value: addValue, scope: addScope });
  };

  const addButton = (
    <Button size="sm" variant="outline" onClick={() => setAddOpen(true)}>
      <Plus />
      {t("mainPanelTabs.hostingTab.addSecret")}
    </Button>
  );

  return (
    <HostingSection
      title={t("mainPanelTabs.hostingTab.secrets")}
      actions={secrets.length > 0 ? addButton : undefined}
    >
      {(pendingDeploy.length > 0 || missingOnWorker.length > 0) && (
        <WorkerDeployNotice
          base={base}
          orgSlug={orgSlug}
          site={site}
          pendingDeploy={pendingDeploy}
          onRedeployQueued={() => {
            // Queued is not applied: the notice and the badges stay until a
            // re-read of the list stops reporting them, so the list is re-read
            // while the build runs.
            setWatch({ base, until: Date.now() + WATCH_FOR_MS });
            invalidate();
          }}
        />
      )}
      {isLoading ? (
        <RowsSkeleton />
      ) : error ? (
        <ListCard>
          <ListMessage>
            {t("mainPanelTabs.hostingTab.secretsError")}
          </ListMessage>
        </ListCard>
      ) : secrets.length === 0 ? (
        <ListCard>
          <EmptyState
            icon={<Lock01 className="size-5" />}
            title={t("mainPanelTabs.hostingTab.noSecrets")}
            description={t("mainPanelTabs.hostingTab.noSecretsDescription")}
            size="inline"
            buttonComponent={addButton}
          />
        </ListCard>
      ) : (
        <ListCard>
          {secrets.map((s) => {
            const scope: EnvScope = s.scope === "build" ? "build" : "runtime";
            return (
              <ListRow key={`${s.name}:${scope}`}>
                <Lock01 className="size-4 shrink-0 text-muted-foreground/60" />
                <div className="flex min-w-0 flex-1 items-center gap-2">
                  <div className="w-20 shrink-0">
                    <ScopeBadge scope={scope} />
                  </div>
                  <span className="truncate font-mono text-xs">{s.name}</span>
                  {s.origin === "worker" && (
                    <Badge variant="secondary">
                      {t("mainPanelTabs.hostingTab.secretOnWorker")}
                    </Badge>
                  )}
                  {/* One badge per row: waiting for a deploy says more than
                      "not on the worker", and is true of a new secret too. */}
                  {isPendingDeploy(s) ? (
                    <Tooltip>
                      <TooltipTrigger asChild>
                        <Badge variant="info">
                          {t("mainPanelTabs.hostingTab.secretPendingDeploy")}
                        </Badge>
                      </TooltipTrigger>
                      <TooltipContent className="max-w-xs">
                        {t("mainPanelTabs.hostingTab.secretPendingDeployHint")}
                      </TooltipContent>
                    </Tooltip>
                  ) : s.workerSync === "missing" ? (
                    <Tooltip>
                      <TooltipTrigger asChild>
                        <Badge variant="warning">
                          {t("mainPanelTabs.hostingTab.secretNotOnWorker")}
                        </Badge>
                      </TooltipTrigger>
                      <TooltipContent className="max-w-xs">
                        {t("mainPanelTabs.hostingTab.secretNotOnWorkerHint")}
                      </TooltipContent>
                    </Tooltip>
                  ) : null}
                </div>
                <span className="font-mono text-xs text-muted-foreground/60">
                  {t("mainPanelTabs.hostingTab.secretValueHidden")}
                </span>
                <IconButton
                  label={t("mainPanelTabs.hostingTab.deleteSecret")}
                  onClick={() => setDeleteTarget({ name: s.name, scope })}
                  disabled={deleteMutation.isPending}
                  className="text-muted-foreground"
                >
                  <Trash01 />
                </IconButton>
              </ListRow>
            );
          })}
        </ListCard>
      )}

      <Dialog open={addOpen} onOpenChange={setAddOpen}>
        <DialogContent className="sm:max-w-md">
          <DialogHeader>
            <DialogTitle>
              {t("mainPanelTabs.hostingTab.addSecretTitle")}
            </DialogTitle>
          </DialogHeader>
          <form
            className="flex flex-col gap-4"
            onSubmit={(e) => {
              e.preventDefault();
              handleAdd();
            }}
          >
            <div className="flex flex-col gap-2">
              <Label htmlFor="secret-name">
                {t("mainPanelTabs.hostingTab.colName")}
              </Label>
              <Input
                id="secret-name"
                placeholder={t(
                  "mainPanelTabs.hostingTab.secretNamePlaceholder",
                )}
                value={addName}
                onChange={(e) => setAddName(e.target.value)}
                className="font-mono text-xs"
                autoComplete="off"
                disabled={putMutation.isPending}
              />
            </div>
            <div className="flex flex-col gap-2">
              <Label htmlFor="secret-value">
                {t("mainPanelTabs.hostingTab.colValue")}
              </Label>
              <Input
                id="secret-value"
                type="password"
                placeholder={t(
                  "mainPanelTabs.hostingTab.secretValuePlaceholder",
                )}
                value={addValue}
                onChange={(e) => setAddValue(e.target.value)}
                className="font-mono text-xs"
                autoComplete="new-password"
                disabled={putMutation.isPending}
              />
            </div>
            <div className="flex flex-col gap-2">
              <Label>{t("mainPanelTabs.hostingTab.secretScope")}</Label>
              <Select
                value={addScope}
                onValueChange={(v) =>
                  setAddScope(v === "build" ? "build" : "runtime")
                }
                disabled={putMutation.isPending}
              >
                <SelectTrigger className="w-full">
                  <SelectValue />
                </SelectTrigger>
                <SelectContent>
                  <SelectItem value="runtime">
                    {t("mainPanelTabs.hostingTab.secretScopeRuntime")}
                  </SelectItem>
                  <SelectItem value="build">
                    {t("mainPanelTabs.hostingTab.secretScopeBuild")}
                  </SelectItem>
                </SelectContent>
              </Select>
              <p className="text-xs text-muted-foreground">
                {addScope === "build"
                  ? t("mainPanelTabs.hostingTab.secretScopeBuildHint")
                  : t("mainPanelTabs.hostingTab.secretScopeRuntimeHint")}
              </p>
            </div>
            <DialogFooter>
              <Button
                variant="outline"
                type="button"
                onClick={() => setAddOpen(false)}
                disabled={putMutation.isPending}
              >
                {t("mainPanelTabs.hostingTab.cancel")}
              </Button>
              <Button
                type="submit"
                disabled={putMutation.isPending || !addName.trim() || !addValue}
              >
                {putMutation.isPending
                  ? t("mainPanelTabs.hostingTab.saving")
                  : t("mainPanelTabs.hostingTab.add")}
              </Button>
            </DialogFooter>
          </form>
        </DialogContent>
      </Dialog>

      <ConfirmDeleteDialog
        open={deleteTarget != null}
        onOpenChange={(open) => {
          if (!open) setDeleteTarget(null);
        }}
        title={t("mainPanelTabs.hostingTab.confirmDeleteSecretTitle")}
        description={t(
          "mainPanelTabs.hostingTab.confirmDeleteSecretDescription",
          { name: deleteTarget?.name ?? "" },
        )}
        confirmLabel={t("mainPanelTabs.hostingTab.deleteSecret")}
        pending={deleteMutation.isPending}
        onConfirm={() => {
          if (deleteTarget) deleteMutation.mutate(deleteTarget);
        }}
      />
    </HostingSection>
  );
}

/**
 * Why the Cloudflare worker is behind on some secrets, with the one action
 * that catches it up: a production code deploy. `pendingDeploy` names are the
 * ones the list says that deploy applies; with none, the list reported secrets
 * as out without saying why, so the advice is the general one.
 */
function WorkerDeployNotice({
  base,
  orgSlug,
  site,
  pendingDeploy,
  onRedeployQueued,
}: {
  base: string;
  orgSlug: string;
  site: string;
  pendingDeploy: string[];
  onRedeployQueued: () => void;
}) {
  const t = useT();
  const waiting = pendingDeploy.length > 0;
  return (
    <Alert variant={waiting ? "info" : "warning"} className="items-center">
      {waiting ? <Clock /> : <AlertCircle />}
      <div className="flex min-w-0 flex-1 flex-col gap-1">
        <AlertTitle>
          {waiting
            ? t("mainPanelTabs.hostingTab.secretsPendingDeployTitle")
            : t("mainPanelTabs.hostingTab.secretsNotOnWorkerTitle")}
        </AlertTitle>
        <AlertDescription>
          {waiting
            ? t("mainPanelTabs.hostingTab.secretsPendingDeployDescription", {
                names: pendingDeploy.join(", "),
              })
            : t("mainPanelTabs.hostingTab.secretsNotOnWorkerDescription")}
        </AlertDescription>
      </div>
      <DeployButton
        base={base}
        orgSlug={orgSlug}
        site={site}
        variant="outline"
        label={t("mainPanelTabs.hostingTab.actionRedeploy")}
        onQueued={onRedeployQueued}
      />
    </Alert>
  );
}
