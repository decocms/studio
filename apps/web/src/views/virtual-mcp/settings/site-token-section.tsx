/**
 * Site tokens of a hosted v8 site: what the site passes as
 * `createCMS({ site, token })` to send telemetry, next to the site id (the
 * only place settings show it; hover the row to copy it). A token is shown
 * once, in a dialog with its copy button; issuing always works, and the list
 * shows every token issued (their key ids, never the tokens). Keyed by the
 * site on the hosted CMS (`/api/cms/:site/site-tokens`). "Connect to Monitor"
 * issues a token and wires it into the hosted site, then redeploys it.
 */

import { useId, useState } from "react";
import { Activity, Key01, Plus } from "@untitledui/icons";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { toast } from "sonner";
import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
} from "@decocms/ui/components/alert-dialog.tsx";
import { Button } from "@decocms/ui/components/button.tsx";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@decocms/ui/components/dialog.tsx";
import { Input } from "@decocms/ui/components/input.tsx";
import { Spinner } from "@decocms/ui/components/spinner.tsx";
import {
  SettingsCard,
  SettingsCardRow,
  SettingsSection,
} from "@/components/settings/settings-section";
import { useT } from "@/i18n/use-t.ts";
import { formatTimeAgo } from "@/lib/format-time.ts";
import { KEYS } from "@/lib/query-keys";
import { cmsRequest } from "@/cms/cms-api";
import { CopyableField, CopyValueButton } from "./copy-value-button";

interface SiteTokenRecord {
  kid: string;
  iat: number;
}

export function SiteTokenSection({
  orgSlug,
  virtualMcpId,
  site: projectSite,
}: {
  orgSlug: string;
  virtualMcpId: string;
  /** The project's site id (`metadata.siteSlug`). */
  site: string;
}) {
  const t = useT();
  const queryClient = useQueryClient();
  const key = KEYS.hostedSiteTokens(orgSlug, virtualMcpId);
  const [created, setCreated] = useState<string | null>(null);
  const [confirmConnect, setConfirmConnect] = useState(false);
  const siteIdField = useId();

  const list = useQuery({
    queryKey: key,
    queryFn: async () =>
      cmsRequest<{ site: string; tokens: SiteTokenRecord[] }>(
        projectSite,
        "site-tokens",
      ),
  });
  const issue = useMutation({
    mutationFn: async () =>
      cmsRequest<{ token: string }>(projectSite, "site-tokens", {
        method: "POST",
      }),
    onSuccess: ({ token }) => setCreated(token),
    onError: (error) => toast.error(error.message),
    onSettled: () => queryClient.invalidateQueries({ queryKey: key }),
  });
  const connect = useMutation({
    mutationFn: async () =>
      cmsRequest<{ deploymentId: string | null }>(
        projectSite,
        "site-tokens/provision",
        { method: "POST" },
      ),
    onSuccess: ({ deploymentId }) =>
      toast.success(
        deploymentId
          ? t("siteTokens.connectMonitorRedeploying")
          : t("siteTokens.connectMonitorLive"),
      ),
    onError: (error) => toast.error(error.message),
    onSettled: () => queryClient.invalidateQueries({ queryKey: key }),
  });
  const tokens = list.data?.tokens ?? [];
  const site = list.data?.site;

  return (
    <SettingsSection
      title={t("siteTokens.title")}
      description={t("siteTokens.description")}
    >
      <SettingsCard>
        <SettingsCardRow className="group">
          <label htmlFor={siteIdField} className="text-sm font-medium">
            {t("siteTokens.siteId")}
          </label>
          <p className="mt-1 text-xs text-muted-foreground">
            {t("siteTokens.siteIdDescription")}
          </p>
          <div className="mt-3 flex items-center gap-2">
            {site ? (
              <CopyableField
                id={siteIdField}
                value={site}
                copyLabel={t("siteTokens.copySiteId")}
                copiedLabel={t("siteTokens.siteIdCopied")}
                className="min-w-0 flex-1"
              />
            ) : (
              <p className="min-w-0 flex-1 font-mono text-xs text-muted-foreground">
                —
              </p>
            )}
            <Button
              type="button"
              size="sm"
              className="shrink-0"
              disabled={!list.data || issue.isPending}
              onClick={() => issue.mutate()}
            >
              {issue.isPending ? (
                <Spinner className="size-3.5" />
              ) : (
                <Plus size={14} />
              )}
              {t("siteTokens.issue")}
            </Button>
          </div>
        </SettingsCardRow>
        <SettingsCardRow>
          <div className="flex items-center gap-3">
            <div className="min-w-0 flex-1">
              <p className="text-sm font-medium">
                {t("siteTokens.connectMonitor")}
              </p>
              <p className="mt-1 text-xs text-muted-foreground">
                {t("siteTokens.connectMonitorDescription")}
              </p>
            </div>
            <Button
              type="button"
              size="sm"
              variant="outline"
              className="shrink-0"
              disabled={!list.data || connect.isPending}
              onClick={() => setConfirmConnect(true)}
            >
              {connect.isPending ? (
                <Spinner className="size-3.5" />
              ) : (
                <Activity size={14} />
              )}
              {t("siteTokens.connectMonitor")}
            </Button>
          </div>
        </SettingsCardRow>
        {list.isError ? (
          <SettingsCardRow>
            <p className="text-xs text-destructive">{list.error.message}</p>
          </SettingsCardRow>
        ) : null}
        {tokens.map((token) => (
          <SettingsCardRow key={token.kid}>
            <div className="flex min-w-0 items-center gap-3">
              <Key01 size={16} className="shrink-0 text-muted-foreground" />
              <div className="min-w-0">
                <p className="truncate font-mono text-xs">{token.kid}</p>
                <p className="text-xs text-muted-foreground">
                  {t("siteTokens.issuedAgo", {
                    when: formatTimeAgo(new Date(token.iat * 1000)),
                  })}
                </p>
              </div>
            </div>
          </SettingsCardRow>
        ))}
      </SettingsCard>

      <AlertDialog open={confirmConnect} onOpenChange={setConfirmConnect}>
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>
              {t("siteTokens.connectMonitorConfirmTitle")}
            </AlertDialogTitle>
            <AlertDialogDescription>
              {t("siteTokens.connectMonitorConfirmDescription")}
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel>{t("siteTokens.cancel")}</AlertDialogCancel>
            <AlertDialogAction onClick={() => connect.mutate()}>
              {t("siteTokens.connectMonitorConfirm")}
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>

      <Dialog
        open={created !== null}
        onOpenChange={(o) => !o && setCreated(null)}
      >
        <DialogContent className="sm:max-w-lg">
          <DialogHeader>
            <DialogTitle>{t("siteTokens.createdTitle")}</DialogTitle>
            <DialogDescription>
              {t("siteTokens.createdDescription")}
            </DialogDescription>
          </DialogHeader>
          <div className="flex items-center gap-2">
            <Input
              readOnly
              aria-label={t("siteTokens.createdTitle")}
              value={created ?? ""}
              className="font-mono text-xs"
            />
            {created ? (
              <CopyValueButton
                value={created}
                label={t("siteTokens.copy")}
                copiedLabel={t("siteTokens.copied")}
                variant="outline"
                size="icon"
                className="shrink-0"
              />
            ) : null}
          </div>
          <DialogFooter>
            <Button onClick={() => setCreated(null)}>
              {t("siteTokens.done")}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </SettingsSection>
  );
}
