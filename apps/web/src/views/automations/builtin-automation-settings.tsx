/**
 * A built-in automation's settings: what it does, and whether it is on. It
 * can't be edited; its runs follow the board's column instructions, which is
 * where an org customizes it. Dex's also has where it answers: its channels,
 * and the starters added to it, for some conversations of a connection.
 */

import { isAddedDexTrigger } from "@decocms/shared/automations/channel-trigger";
import { Plus } from "@untitledui/icons";
import { useState } from "react";
import { ChannelTriggerDialog } from "@/components/automations/channel-trigger-dialog.tsx";
import { TriggerCard } from "@/components/automations/trigger-card.tsx";
import {
  type AutomationDetail,
  useAutomationActions,
} from "@/hooks/use-automations";
import { useT } from "@/i18n/use-t.ts";
import { Badge } from "@decocms/ui/components/badge.tsx";
import { Button } from "@decocms/ui/components/button.tsx";
import { Switch } from "@decocms/ui/components/switch.tsx";
import { DexChannelSwitches } from "./dex-channel-switches.tsx";

export function BuiltinAutomationSettings({
  automation,
}: {
  automation: AutomationDetail;
}) {
  const t = useT();
  const { update } = useAutomationActions();

  return (
    <div className="flex flex-col gap-8">
      <div className="flex flex-col gap-1.5">
        <div className="flex items-center gap-2">
          <h2 className="text-lg font-medium text-foreground">
            {automation.name}
          </h2>
          <Badge variant="muted">{t("automations.builtin.badge")}</Badge>
        </div>
        <div className="flex items-center gap-2">
          <Switch
            checked={automation.active}
            disabled={update.isPending}
            onCheckedChange={(active) =>
              update.mutate({ id: automation.id, active })
            }
            className="cursor-pointer"
          />
          <span className="text-sm text-muted-foreground">
            {automation.active
              ? t("automations.automationDetail.active")
              : t("automations.automationDetail.inactive")}
          </span>
        </div>
      </div>

      <div className="flex flex-col gap-2.5">
        <div className="flex items-center justify-between">
          <span className="text-xs font-semibold text-muted-foreground/60">
            {t("automations.automationDetail.starter")}
          </span>
          {automation.system_key === "dex" && (
            <AddDexStarter automationId={automation.id} />
          )}
        </div>
        {automation.triggers.map((trigger) =>
          // The built-in Dex's starter on every channel: no connection.
          trigger.type === "channel_trigger" && !trigger.connection_id ? (
            <DexChannelSwitches key={trigger.id} automationId={automation.id} />
          ) : (
            <TriggerCard
              key={trigger.id}
              trigger={trigger}
              automationId={automation.id}
              readOnly={!isAddedDexTrigger(trigger)}
            />
          ),
        )}
      </div>

      <div className="flex flex-col gap-2.5">
        <span className="text-xs font-semibold text-muted-foreground/60">
          {t("automations.automationDetail.instructions")}
        </span>
        <p className="text-sm text-muted-foreground">
          {automation.system_key === "implementer"
            ? t("automations.builtin.implementerDescription")
            : automation.system_key === "reviewer"
              ? t("automations.builtin.reviewerDescription")
              : automation.system_key === "linked_chats"
                ? t("automations.builtin.linkedChatsDescription")
                : automation.system_key === "pr_merged"
                  ? t("automations.builtin.prMergedDescription")
                  : automation.system_key === "chat_pr"
                    ? t("automations.builtin.chatPrDescription")
                    : automation.system_key === "agent_mentions"
                      ? t("automations.builtin.mentionsDescription")
                      : automation.system_key === "dex_alerts"
                        ? t("automations.builtin.dexAlertsDescription")
                        : automation.system_key === "dex"
                          ? t("automations.builtin.dexDescription")
                          : t("automations.builtin.description")}
        </p>
      </div>
    </div>
  );
}

/** One more starter for Dex: the conversations of a channel it answers in. */
function AddDexStarter({ automationId }: { automationId: string }) {
  const t = useT();
  const [open, setOpen] = useState(false);
  return (
    <>
      <Button variant="outline" size="sm" onClick={() => setOpen(true)}>
        <Plus size={14} />
        {t("automations.addStarterPopover.addStarter")}
      </Button>
      <ChannelTriggerDialog
        automationId={automationId}
        open={open}
        onOpenChange={setOpen}
        dex
      />
    </>
  );
}
