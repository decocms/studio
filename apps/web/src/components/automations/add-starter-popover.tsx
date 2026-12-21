/**
 * Add Starter Popover for automation triggers.
 * Provides quick schedule presets and custom cron input.
 */

import { useAutomationActions } from "@/hooks/use-automations";
import { useJiraIntegration } from "@/hooks/use-jira-integration";
import { GitHubIcon } from "@/components/icons/github-icon";
import { JiraIcon } from "@/components/icons/jira-icon";
import { SCHEDULE_UNITS } from "@/lib/cron-utils.ts";
import { Button } from "@decocms/ui/components/button.tsx";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuSub,
  DropdownMenuSubContent,
  DropdownMenuSubTrigger,
  DropdownMenuTrigger,
} from "@decocms/ui/components/dropdown-menu.tsx";
import {
  Clock,
  Columns01,
  Plus,
  Globe01,
  MessageChatSquare,
  Zap,
} from "@untitledui/icons";
import { ChannelTriggerDialog } from "./channel-trigger-dialog.tsx";
import { ColumnTransitionDialog } from "./column-transition-dialog.tsx";
import { GithubPullRequestDialog } from "./github-pull-request-dialog.tsx";
import { JiraTransitionDialog } from "./jira-transition-dialog.tsx";
import { useState } from "react";
import { toast } from "sonner";
import { useT } from "@/i18n/use-t.ts";

export function AddStarterPopover({
  automationId,
  open,
  onOpenChange,
  onCustomSelect,
  onEventSelect,
  onWebhookCreated,
  channelEvents = true,
}: {
  automationId: string;
  /** Off for a tool-call automation: a channel event needs an agent to
   *  answer it, and AUTOMATION_TRIGGER_ADD refuses it there. */
  channelEvents?: boolean;
  open?: boolean;
  onOpenChange?: (open: boolean) => void;
  onCustomSelect?: () => void;
  onEventSelect?: () => void;
  // Called after a webhook trigger is created — receives the one-time
  // URL + token so the parent can show the reveal dialog.
  onWebhookCreated?: (secret: { url: string; token: string }) => void;
}) {
  const t = useT();
  const { triggerAdd: addTrigger } = useAutomationActions();
  const [internalOpen, setInternalOpen] = useState(false);
  const [columnDialogOpen, setColumnDialogOpen] = useState(false);
  const [jiraDialogOpen, setJiraDialogOpen] = useState(false);
  const [githubDialogOpen, setGithubDialogOpen] = useState(false);
  const [channelDialogOpen, setChannelDialogOpen] = useState(false);
  // Offered once the org's Jira integration watches a board.
  const jiraBoardId = useJiraIntegration().data?.boardId ?? null;

  const isOpen = open ?? internalOpen;

  const handleOpenChange = (newOpen: boolean) => {
    onOpenChange ? onOpenChange(newOpen) : setInternalOpen(newOpen);
  };

  const submitCron = async (cron: string) => {
    try {
      await addTrigger.mutateAsync({
        automation_id: automationId,
        type: "cron",
        cron_expression: cron,
      });
      toast.success(t("automations.addStarterPopover.starterAdded"));
      handleOpenChange(false);
    } catch (err) {
      const message =
        err instanceof Error
          ? err.message
          : t("automations.addStarterPopover.failedAddStarter");
      toast.error(message);
    }
  };

  const submitWebhook = async () => {
    try {
      const result = await addTrigger.mutateAsync({
        automation_id: automationId,
        type: "webhook",
      });
      handleOpenChange(false);
      if (result.webhook) {
        onWebhookCreated?.(result.webhook);
      } else {
        toast.success(t("automations.addStarterPopover.webhookStarterAdded"));
      }
    } catch (err) {
      const message =
        err instanceof Error
          ? err.message
          : t("automations.addStarterPopover.failedAddWebhookStarter");
      toast.error(message);
    }
  };

  return (
    <>
      <DropdownMenu open={isOpen} onOpenChange={handleOpenChange}>
        <DropdownMenuTrigger asChild>
          <Button variant="outline" size="sm">
            <Plus size={14} />
            {t("automations.addStarterPopover.addStarter")}
          </Button>
        </DropdownMenuTrigger>
        <DropdownMenuContent align="end" className="w-[240px]">
          <DropdownMenuSub>
            <DropdownMenuSubTrigger className="gap-2.5">
              <Clock size={14} className="text-muted-foreground shrink-0" />
              {t("automations.addStarterPopover.every")}
            </DropdownMenuSubTrigger>
            <DropdownMenuSubContent className="w-[160px]">
              {SCHEDULE_UNITS.map((unit) => (
                <DropdownMenuItem
                  key={unit.cron}
                  className="gap-2.5"
                  onSelect={() => submitCron(unit.cron)}
                  disabled={addTrigger.isPending}
                >
                  <Clock size={14} className="text-muted-foreground shrink-0" />
                  {t("automations.addStarterPopover.everyUnit", {
                    unit: unit.label,
                  })}
                </DropdownMenuItem>
              ))}
            </DropdownMenuSubContent>
          </DropdownMenuSub>

          <DropdownMenuItem
            className="gap-2.5"
            onSelect={() => {
              handleOpenChange(false);
              onCustomSelect?.();
            }}
          >
            <Clock size={14} className="text-muted-foreground shrink-0" />
            {t("automations.addStarterPopover.customCron")}
          </DropdownMenuItem>

          <DropdownMenuItem
            className="gap-2.5"
            onSelect={() => {
              handleOpenChange(false);
              onEventSelect?.();
            }}
          >
            <Zap size={14} className="text-muted-foreground shrink-0" />
            {t("automations.addStarterPopover.event")}
          </DropdownMenuItem>

          <DropdownMenuItem
            className="gap-2.5"
            onSelect={() => {
              handleOpenChange(false);
              setColumnDialogOpen(true);
            }}
          >
            <Columns01 size={14} className="text-muted-foreground shrink-0" />
            {t("automations.addStarterPopover.cardEntersColumn")}
          </DropdownMenuItem>

          {jiraBoardId && (
            <DropdownMenuItem
              className="gap-2.5"
              onSelect={() => {
                handleOpenChange(false);
                setJiraDialogOpen(true);
              }}
            >
              <JiraIcon size={14} className="shrink-0" />
              {t("automations.addStarterPopover.jiraIssueEntersStatus")}
            </DropdownMenuItem>
          )}

          {channelEvents && (
            <DropdownMenuItem
              className="gap-2.5"
              onSelect={() => {
                handleOpenChange(false);
                setChannelDialogOpen(true);
              }}
            >
              <MessageChatSquare
                size={14}
                className="text-muted-foreground shrink-0"
              />
              {t("automations.addStarterPopover.channelEvent")}
            </DropdownMenuItem>
          )}

          <DropdownMenuItem
            className="gap-2.5"
            onSelect={() => {
              handleOpenChange(false);
              setGithubDialogOpen(true);
            }}
          >
            <GitHubIcon size={14} className="text-muted-foreground shrink-0" />
            {t("automations.addStarterPopover.githubPullRequest")}
          </DropdownMenuItem>

          <DropdownMenuItem
            className="gap-2.5"
            onSelect={() => {
              // Don't close the popover synchronously — we want the toast/
              // dialog flow to be driven by submitWebhook.
              submitWebhook();
            }}
            disabled={addTrigger.isPending}
          >
            <Globe01 size={14} className="text-muted-foreground shrink-0" />
            {t("automations.addStarterPopover.webhook")}
          </DropdownMenuItem>
        </DropdownMenuContent>
      </DropdownMenu>
      <ColumnTransitionDialog
        automationId={automationId}
        open={columnDialogOpen}
        onOpenChange={setColumnDialogOpen}
      />
      <GithubPullRequestDialog
        automationId={automationId}
        open={githubDialogOpen}
        onOpenChange={setGithubDialogOpen}
      />
      <ChannelTriggerDialog
        automationId={automationId}
        open={channelDialogOpen}
        onOpenChange={setChannelDialogOpen}
      />
      {jiraBoardId && (
        <JiraTransitionDialog
          automationId={automationId}
          boardId={jiraBoardId}
          open={jiraDialogOpen}
          onOpenChange={setJiraDialogOpen}
        />
      )}
    </>
  );
}
