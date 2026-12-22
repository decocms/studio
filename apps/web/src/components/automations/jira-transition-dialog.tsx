/**
 * Add a Jira status starter: the Jira status an issue enters, on the board
 * the org's Jira integration watches, and which moves into it count — from
 * any status, from an earlier or a later one, or from named statuses. Sent
 * as `jira_transition`, which AUTOMATION_TRIGGER_ADD stores as a
 * `channel_trigger` on the Jira connection's `issue_transitioned`.
 */

import { useAutomationActions } from "@/hooks/use-automations";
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
import { useState } from "react";
import { toast } from "sonner";
import {
  DEFAULT_TRANSITION_CHOICE,
  JiraTransitionFields,
  type TransitionChoice,
  useTransitionChoice,
} from "./jira-transition-fields.tsx";

export function JiraTransitionDialog({
  automationId,
  boardId,
  open,
  onOpenChange,
}: {
  automationId: string;
  boardId: string;
  open: boolean;
  onOpenChange: (open: boolean) => void;
}) {
  const t = useT();
  const { triggerAdd } = useAutomationActions();
  const [choice, setChoice] = useState<TransitionChoice>(
    DEFAULT_TRANSITION_CHOICE,
  );
  const { rule } = useTransitionChoice(open ? boardId : null, choice, false);

  const close = (next: boolean) => {
    if (!next) setChoice(DEFAULT_TRANSITION_CHOICE);
    onOpenChange(next);
  };

  const submit = async () => {
    if (!rule?.status) return;
    try {
      await triggerAdd.mutateAsync({
        automation_id: automationId,
        type: "jira_transition",
        jira_status: rule.status,
        from: rule.from,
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

  return (
    <Dialog open={open} onOpenChange={close}>
      <DialogContent className="max-w-md">
        <DialogHeader>
          <DialogTitle>
            {t("automations.jiraTransitionDialog.title")}
          </DialogTitle>
          <DialogDescription>
            {t("automations.jiraTransitionDialog.description")}
          </DialogDescription>
        </DialogHeader>

        <div className="flex flex-col gap-4">
          <JiraTransitionFields
            boardId={open ? boardId : null}
            choice={choice}
            onChange={setChoice}
            anyStatus={false}
          />
          <p className="text-xs text-muted-foreground">
            {t("automations.jiraTransitionDialog.help")}
          </p>
        </div>

        <DialogFooter>
          <Button variant="ghost" onClick={() => close(false)}>
            {t("automations.jiraTransitionDialog.cancel")}
          </Button>
          <Button
            disabled={!rule?.status || triggerAdd.isPending}
            onClick={submit}
          >
            {t("automations.jiraTransitionDialog.add")}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
