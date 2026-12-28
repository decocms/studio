/**
 * The org's consent to ingest its store data, decided by any member: asked in
 * an overlay only a decision closes, told once to orgs ingesting since before
 * it was asked, and kept in Settings › General.
 */

import { useState } from "react";
import { Link } from "@tanstack/react-router";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { toast } from "sonner";
import { Database01, XClose } from "@untitledui/icons";
import { Button } from "@decocms/ui/components/button.tsx";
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
import { Switch } from "@decocms/ui/components/switch.tsx";
import {
  SettingsCard,
  SettingsCardItem,
  SettingsSection,
} from "@/components/settings/settings-section";
import { useLocalStorage } from "@/hooks/use-local-storage";
import { useT } from "@/i18n/use-t.ts";
import { useStudioTools } from "@/lib/studio-tools";
import { useProjectContext } from "@/sdk";

function useIngestionConsent() {
  const { org } = useProjectContext();
  const studio = useStudioTools();
  const queryClient = useQueryClient();
  const t = useT();
  const queryKey = ["ingestion-consent", org.id];
  const { data } = useQuery({
    queryKey,
    queryFn: () => studio.call("ORGANIZATION_INGESTION_CONSENT_GET", {}),
  });
  const decide = useMutation({
    mutationFn: (granted: boolean) =>
      studio.call("ORGANIZATION_INGESTION_CONSENT_SET", { granted }),
    onSuccess: (state) => queryClient.setQueryData(queryKey, state),
    onError: () => toast.error(t("ingestionConsent.saveError")),
  });
  return { data, decide };
}

export function IngestionConsentPrompt() {
  const t = useT();
  const { data, decide } = useIngestionConsent();
  return (
    <AlertDialog open={!!data?.store_connected && !data.consent}>
      <AlertDialogContent>
        <AlertDialogHeader>
          <AlertDialogTitle>
            {t("ingestionConsent.promptTitle")}
          </AlertDialogTitle>
          <AlertDialogDescription>
            {t("ingestionConsent.promptBody")}
          </AlertDialogDescription>
        </AlertDialogHeader>
        <AlertDialogFooter>
          <Button
            variant="outline"
            disabled={decide.isPending}
            onClick={() => decide.mutate(false)}
          >
            {t("ingestionConsent.decline")}
          </Button>
          <Button
            disabled={decide.isPending}
            onClick={() => decide.mutate(true)}
          >
            {t("ingestionConsent.allow")}
          </Button>
        </AlertDialogFooter>
      </AlertDialogContent>
    </AlertDialog>
  );
}

export function IngestionConsentNotice() {
  const t = useT();
  const { org } = useProjectContext();
  const { data } = useIngestionConsent();
  const [dismissed, setDismissed] = useLocalStorage(
    `ingestion-consent-notice-dismissed:${org.id}`,
    false,
  );
  if (dismissed || !data?.consent?.granted || data.consent.by) return null;
  return (
    <div className="flex shrink-0 flex-wrap items-center gap-x-3 gap-y-1 border-b px-4 py-2 text-sm">
      <span className="min-w-0 flex-1 text-muted-foreground">
        {t("ingestionConsent.noticeBody")}
      </span>
      <Button size="sm" variant="outline" asChild>
        <Link to="/$org/settings/general" params={{ org: org.slug }}>
          {t("ingestionConsent.noticeManage")}
        </Link>
      </Button>
      <Button
        size="icon"
        variant="ghost"
        className="size-7"
        aria-label={t("ingestionConsent.noticeDismiss")}
        onClick={() => setDismissed(true)}
      >
        <XClose className="size-4" />
      </Button>
    </div>
  );
}

export function IngestionConsentSettings() {
  const t = useT();
  const { data, decide } = useIngestionConsent();
  const [confirmingStop, setConfirmingStop] = useState(false);
  if (!data || (!data.store_connected && !data.consent)) return null;
  const { consent, decided_by } = data;
  const decision = {
    name: decided_by ?? t("ingestionConsent.formerMember"),
    date: consent ? new Date(consent.at).toLocaleDateString() : "",
  };
  return (
    <SettingsSection title={t("ingestionConsent.settingsTitle")}>
      <SettingsCard>
        <SettingsCardItem
          icon={<Database01 size={16} />}
          title={t("ingestionConsent.switchTitle")}
          description={
            !consent
              ? t("ingestionConsent.undecided")
              : !consent.by
                ? t("ingestionConsent.since")
                : consent.granted
                  ? t("ingestionConsent.allowedBy", decision)
                  : t("ingestionConsent.stoppedBy", decision)
          }
          action={
            <Switch
              checked={!!consent?.granted}
              disabled={decide.isPending}
              aria-label={t("ingestionConsent.switchTitle")}
              onCheckedChange={(on) =>
                on ? decide.mutate(true) : setConfirmingStop(true)
              }
            />
          }
        />
      </SettingsCard>
      <AlertDialog open={confirmingStop} onOpenChange={setConfirmingStop}>
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>
              {t("ingestionConsent.stopTitle")}
            </AlertDialogTitle>
            <AlertDialogDescription>
              {t("ingestionConsent.stopBody")}
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel>
              {t("ingestionConsent.stopCancel")}
            </AlertDialogCancel>
            <AlertDialogAction
              variant="destructive"
              onClick={() => decide.mutate(false)}
            >
              {t("ingestionConsent.stopConfirm")}
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </SettingsSection>
  );
}
