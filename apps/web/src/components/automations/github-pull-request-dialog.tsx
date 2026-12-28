/**
 * Add a `github_pull_request` starter: a pull request event on one of the
 * org's GitHub repositories, from the GitHub App webhook. No connection.
 */

import { useAutomationActions } from "@/hooks/use-automations";
import { useRepositories } from "@/hooks/use-git-providers";
import { useT } from "@/i18n/use-t.ts";
import { Button } from "@decocms/ui/components/button.tsx";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@decocms/ui/components/dialog.tsx";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@decocms/ui/components/select.tsx";
import { Skeleton } from "@decocms/ui/components/skeleton.tsx";
import { type ReactNode, useState } from "react";
import { toast } from "sonner";

const PR_EVENTS = [
  "opened",
  "synchronize",
  "merged",
  "closed",
  "reopened",
  "ready_for_review",
] as const;
type PrEvent = (typeof PR_EVENTS)[number];

const isPrEvent = (value: string): value is PrEvent =>
  PR_EVENTS.some((event) => event === value);

export function GithubPullRequestDialog({
  automationId,
  open,
  onOpenChange,
}: {
  automationId: string;
  open: boolean;
  onOpenChange: (open: boolean) => void;
}) {
  const t = useT();
  const { triggerAdd } = useAutomationActions();
  const repositories = useRepositories();
  const [picked, setPicked] = useState<string | null>(null);
  const [event, setEvent] = useState<PrEvent>("opened");

  const options = (repositories.data ?? []).filter(
    (r) => r.provider === "github" && r.host === "github.com",
  );
  const repo = picked ?? options[0]?.path ?? null;

  const close = (next: boolean) => {
    if (!next) {
      setPicked(null);
      setEvent("opened");
    }
    onOpenChange(next);
  };

  const submit = async () => {
    if (!repo) return;
    try {
      await triggerAdd.mutateAsync({
        automation_id: automationId,
        type: "github_pull_request",
        event_type: `github.pull_request.${event}`,
        params: { repo },
      });
      toast.success(t("automations.addStarterPopover.starterAdded"));
      close(false);
    } catch (err) {
      toast.error(
        err instanceof Error
          ? err.message
          : t("automations.addStarterPopover.failedAddStarter"),
      );
    }
  };

  const eventLabel = (e: PrEvent) =>
    e === "opened"
      ? t("automations.githubPullRequestDialog.opened")
      : e === "synchronize"
        ? t("automations.githubPullRequestDialog.synchronize")
        : e === "merged"
          ? t("automations.githubPullRequestDialog.merged")
          : e === "closed"
            ? t("automations.githubPullRequestDialog.closed")
            : e === "reopened"
              ? t("automations.githubPullRequestDialog.reopened")
              : t("automations.githubPullRequestDialog.readyForReview");

  let repoField: ReactNode;
  if (repositories.isPending) {
    repoField = <Skeleton className="h-9 w-full" />;
  } else if (repositories.isError || options.length === 0) {
    repoField = (
      <p className="text-xs text-muted-foreground">
        {t("automations.githubPullRequestDialog.noRepositories")}
      </p>
    );
  } else {
    repoField = (
      <Select value={repo ?? undefined} onValueChange={setPicked}>
        <SelectTrigger className="w-full">
          <SelectValue />
        </SelectTrigger>
        <SelectContent>
          {options.map((r) => (
            <SelectItem key={r.id} value={r.path}>
              {r.path}
            </SelectItem>
          ))}
        </SelectContent>
      </Select>
    );
  }

  return (
    <Dialog open={open} onOpenChange={close}>
      <DialogContent className="max-w-md">
        <DialogHeader>
          <DialogTitle>
            {t("automations.githubPullRequestDialog.title")}
          </DialogTitle>
          <DialogDescription>
            {t("automations.githubPullRequestDialog.description")}
          </DialogDescription>
        </DialogHeader>

        <div className="flex flex-col gap-4">
          <div className="flex flex-col gap-1.5">
            <span className="text-xs font-semibold text-muted-foreground">
              {t("automations.githubPullRequestDialog.repository")}
            </span>
            {repoField}
          </div>

          <div className="flex flex-col gap-1.5">
            <span className="text-xs font-semibold text-muted-foreground">
              {t("automations.githubPullRequestDialog.event")}
            </span>
            <Select
              value={event}
              onValueChange={(v) => {
                if (isPrEvent(v)) setEvent(v);
              }}
            >
              <SelectTrigger className="w-full">
                <SelectValue />
              </SelectTrigger>
              <SelectContent>
                {PR_EVENTS.map((e) => (
                  <SelectItem key={e} value={e}>
                    {eventLabel(e)}
                  </SelectItem>
                ))}
              </SelectContent>
            </Select>
          </div>

          <p className="text-xs text-muted-foreground">
            {t("automations.githubPullRequestDialog.help")}
          </p>
        </div>

        <DialogFooter>
          <Button variant="ghost" onClick={() => close(false)}>
            {t("automations.githubPullRequestDialog.cancel")}
          </Button>
          <Button disabled={!repo || triggerAdd.isPending} onClick={submit}>
            {t("automations.githubPullRequestDialog.add")}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
