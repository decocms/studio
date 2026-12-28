/**
 * Trigger Card for automation triggers.
 * Displays and allows inline editing of cron-based triggers.
 */

import { GitHubIcon } from "@/components/icons/github-icon";
import {
  useAutomationActions,
  useDexChannels,
  type AutomationTrigger,
} from "@/hooks/use-automations";
import { useT } from "@/i18n/use-t.ts";
import { Spinner } from "@decocms/ui/components/spinner.tsx";
import { WebhookSecretDialog } from "@/components/automations/webhook-secret-dialog";
import {
  buildCronFromInterval,
  humanReadableCron,
  isValidCron,
  parseCronToInterval,
  unitLabel,
} from "@/lib/cron-utils.ts";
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
  Clock,
  Columns01,
  Edit01,
  Globe01,
  RefreshCw01,
  XClose,
  Zap,
} from "@untitledui/icons";
import { useState } from "react";
import { toast } from "sonner";
import { laneHeader } from "@/layouts/task-board/config";
import {
  useChannelConnections,
  useChannelEvents,
} from "@/hooks/use-channel-triggers";
import { channelConnectionLabel, channelName } from "@/lib/channel-accounts";
import { ChannelMark } from "@/views/channels/channel-mark.tsx";
import {
  type DexChannelEntry,
  summarizeChannelParams,
  summarizeDexChannels,
} from "./channel-trigger-params.ts";

/**
 * Cron triggers have no update endpoint: a new schedule is added, then the
 * old trigger row is removed. If the removal fails after the add succeeded,
 * roll the add back instead of leaving two live cron triggers for the same
 * automation, each firing on its own schedule.
 */
export async function swapCronTrigger(args: {
  cronExpression: string;
  automationId: string;
  oldTriggerId: string;
  addTrigger: (
    input: Record<string, unknown>,
  ) => Promise<{ id: string; automation_id: string }>;
  removeTrigger: (input: {
    trigger_id: string;
    automation_id: string;
  }) => Promise<unknown>;
}): Promise<void> {
  const {
    cronExpression,
    automationId,
    oldTriggerId,
    addTrigger,
    removeTrigger,
  } = args;
  const added = await addTrigger({
    automation_id: automationId,
    type: "cron",
    cron_expression: cronExpression,
  });
  try {
    await removeTrigger({
      trigger_id: oldTriggerId,
      automation_id: automationId,
    });
  } catch (err) {
    await removeTrigger({
      trigger_id: added.id,
      automation_id: automationId,
    }).catch(() => {});
    throw err;
  }
}

export function TriggerCard({
  trigger,
  automationId,
  connectionName,
  readOnly = false,
}: {
  trigger: AutomationTrigger;
  automationId: string;
  connectionName?: string;
  /** A built-in's starter: shown, never changed. */
  readOnly?: boolean;
}) {
  const t = useT();
  const {
    triggerAdd: addTrigger,
    triggerRemove: removeTrigger,
    triggerRotateToken: rotateToken,
  } = useAutomationActions();
  const [confirmDelete, setConfirmDelete] = useState(false);
  const [confirmRotate, setConfirmRotate] = useState(false);
  const [rotatedSecret, setRotatedSecret] = useState<{
    url: string;
    token: string;
  } | null>(null);

  const interval = trigger.cron_expression
    ? parseCronToInterval(trigger.cron_expression)
    : null;
  const [count, setCount] = useState(interval?.count ?? 1);
  const [isEditing, setIsEditing] = useState(false);
  const [editValue, setEditValue] = useState(trigger.cron_expression ?? "");

  const isSaving =
    removeTrigger.isPending || addTrigger.isPending || rotateToken.isPending;
  const isCron = trigger.type === "cron";
  const isWebhook = trigger.type === "webhook";
  const isColumnTransition = trigger.type === "board_column_transition";
  const prStarter =
    trigger.type === "board_pr_ready"
      ? t("automations.triggerCard.prReady")
      : trigger.type === "linked_chat_run"
        ? t("automations.triggerCard.linkedChatRun")
        : trigger.type === "board_pr_merged"
          ? t("automations.triggerCard.prMerged")
          : trigger.type === "chat_pr_opened"
            ? t("automations.triggerCard.chatPrOpened")
            : trigger.type === "card_mention"
              ? t("automations.triggerCard.cardMention")
              : null;
  const isGithubPullRequest = trigger.type === "github_pull_request";
  const isAlertOpened = trigger.type === "alert_opened";
  const isChannelTrigger = trigger.type === "channel_trigger";

  const handleRemove = async () => {
    try {
      await removeTrigger.mutateAsync({
        trigger_id: trigger.id,
        automation_id: automationId,
      });
      toast.success(t("automations.triggerCard.starterRemoved"));
    } catch {
      toast.error(t("automations.triggerCard.failedToRemoveStarter"));
    }
    setConfirmDelete(false);
  };

  const replaceCronTrigger = (cronExpression: string) =>
    swapCronTrigger({
      cronExpression,
      automationId,
      oldTriggerId: trigger.id,
      addTrigger: (input) => addTrigger.mutateAsync(input),
      removeTrigger: (input) => removeTrigger.mutateAsync(input),
    });

  const handleEditSave = async () => {
    const val = editValue.trim();
    if (!val || !isValidCron(val) || val === trigger.cron_expression) {
      setIsEditing(false);
      setEditValue(trigger.cron_expression ?? "");
      return;
    }
    try {
      await replaceCronTrigger(val);
      setIsEditing(false);
    } catch {
      toast.error(t("automations.triggerCard.failedToUpdateStarter"));
      setEditValue(trigger.cron_expression ?? "");
      setIsEditing(false);
    }
  };

  const handleRotate = async () => {
    setConfirmRotate(false);
    try {
      const result = await rotateToken.mutateAsync({
        trigger_id: trigger.id,
        automation_id: automationId,
      });
      setRotatedSecret({ url: result.url, token: result.token });
    } catch {
      toast.error(t("automations.triggerCard.failedToRotateToken"));
    }
  };

  const handleCountSave = async (newCount: number) => {
    if (!interval) return;
    const minCount = interval.unit === "minutes" ? 5 : 1;
    const clamped = Math.max(minCount, newCount);
    if (clamped !== newCount) setCount(clamped);
    const newCron = buildCronFromInterval(clamped, interval.unit);
    if (newCron === trigger.cron_expression) return;
    try {
      await replaceCronTrigger(newCron);
    } catch {
      toast.error(t("automations.triggerCard.failedToUpdateStarter"));
      setCount(interval.count);
    }
  };

  return (
    <>
      <div className="flex items-center gap-2.5 px-3 py-2.5 surface group">
        {isChannelTrigger ? null : isCron ? (
          <Clock size={14} className="text-muted-foreground shrink-0" />
        ) : isGithubPullRequest ? (
          <GitHubIcon size={14} className="text-muted-foreground shrink-0" />
        ) : isColumnTransition || prStarter ? (
          <Columns01 size={14} className="text-muted-foreground shrink-0" />
        ) : isWebhook ? (
          <Globe01 size={14} className="text-muted-foreground shrink-0" />
        ) : (
          <Zap size={14} className="text-muted-foreground shrink-0" />
        )}

        {interval && isCron ? (
          <>
            <span className="text-sm text-muted-foreground">
              {t("automations.triggerCard.every")}
            </span>
            <input
              type="number"
              min={interval.unit === "minutes" ? 5 : 1}
              value={count}
              onChange={(e) => setCount(parseInt(e.target.value) || 1)}
              onBlur={() => handleCountSave(count)}
              onKeyDown={(e) => {
                if (e.key === "Enter") (e.target as HTMLInputElement).blur();
                if (e.key === "Escape") setCount(interval.count);
              }}
              disabled={isSaving}
              className="w-12 text-center text-sm h-7 border border-border rounded-md bg-background px-1 focus-ring"
            />
            <span className="text-sm">{unitLabel(interval.unit, count)}</span>
          </>
        ) : isCron && isEditing ? (
          <>
            <input
              type="text"
              value={editValue}
              onChange={(e) => setEditValue(e.target.value)}
              onBlur={handleEditSave}
              onKeyDown={(e) => {
                if (e.key === "Enter") (e.target as HTMLInputElement).blur();
                if (e.key === "Escape") {
                  setIsEditing(false);
                  setEditValue(trigger.cron_expression ?? "");
                }
              }}
              className="flex-1 text-sm font-mono bg-transparent outline-none"
              autoFocus
            />
            {editValue && !isValidCron(editValue) && (
              <span className="text-xs text-muted-foreground/60 shrink-0">
                {t("automations.triggerCard.invalid")}
              </span>
            )}
          </>
        ) : isChannelTrigger ? (
          <ChannelTriggerSummary
            trigger={trigger}
            automationId={automationId}
          />
        ) : (
          <div className="flex flex-col gap-0.5 flex-1 min-w-0">
            <span className="text-sm font-mono text-xs text-muted-foreground truncate">
              {isCron
                ? humanReadableCron(trigger.cron_expression ?? "")
                : isColumnTransition
                  ? t("automations.triggerCard.cardEntersColumn", {
                      lane: laneHeader(trigger.column_key ?? "", t).label,
                    })
                  : prStarter
                    ? prStarter
                    : isWebhook
                      ? t("automations.triggerCard.webhookPostToFire")
                      : isAlertOpened
                        ? t("automations.triggerCard.alertOpened")
                        : `${trigger.event_type}${connectionName ? ` · ${connectionName}` : ""}`}
            </span>
            {isColumnTransition && <ColumnOrigin from={trigger.from} />}
            {!isCron &&
              !isWebhook &&
              !isColumnTransition &&
              !prStarter &&
              trigger.params &&
              Object.keys(trigger.params).length > 0 && (
                <span className="text-xs text-muted-foreground/60 truncate">
                  {Object.entries(trigger.params)
                    .map(
                      ([k, v]) =>
                        `${k}: ${typeof v === "string" ? v : JSON.stringify(v)}`,
                    )
                    .join(", ")}
                </span>
              )}
          </div>
        )}

        <div className="ml-auto flex items-center gap-1">
          {isSaving && (
            <Spinner className="size-[13px] text-muted-foreground" />
          )}
          {isCron && !interval && !isEditing && (
            <Button
              variant="ghost"
              size="icon-sm"
              className="opacity-0 group-hover:opacity-100 transition-opacity"
              aria-label={t("automations.triggerCard.editSchedule")}
              onClick={() => {
                setEditValue(trigger.cron_expression ?? "");
                setIsEditing(true);
              }}
            >
              <Edit01 size={13} className="text-muted-foreground" />
            </Button>
          )}
          {isWebhook && (
            <Button
              variant="ghost"
              size="icon-sm"
              className="opacity-0 group-hover:opacity-100 transition-opacity"
              title={t("automations.triggerCard.rotateToken")}
              aria-label={t("automations.triggerCard.rotateToken")}
              onClick={() => setConfirmRotate(true)}
            >
              <RefreshCw01 size={13} className="text-muted-foreground" />
            </Button>
          )}
          {!readOnly && (
            <Button
              variant="ghost"
              size="icon-sm"
              className="opacity-0 group-hover:opacity-100 transition-opacity"
              aria-label={t("automations.triggerCard.removeStarter")}
              onClick={() => setConfirmDelete(true)}
            >
              <XClose size={13} className="text-muted-foreground" />
            </Button>
          )}
        </div>
      </div>

      <AlertDialog open={confirmDelete} onOpenChange={setConfirmDelete}>
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>
              {t("automations.triggerCard.removeStarter")}
            </AlertDialogTitle>
            <AlertDialogDescription>
              {t("automations.triggerCard.confirmRemoveStarter")}
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel>
              {t("automations.triggerCard.cancel")}
            </AlertDialogCancel>
            <AlertDialogAction onClick={handleRemove} variant="destructive">
              {t("automations.triggerCard.remove")}
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>

      <AlertDialog open={confirmRotate} onOpenChange={setConfirmRotate}>
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>
              {t("automations.triggerCard.rotateWebhookToken")}
            </AlertDialogTitle>
            <AlertDialogDescription>
              {t("automations.triggerCard.rotateWebhookTokenDescription")}
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel>
              {t("automations.triggerCard.cancel")}
            </AlertDialogCancel>
            <AlertDialogAction onClick={handleRotate}>
              {t("automations.triggerCard.rotate")}
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>

      <WebhookSecretDialog
        open={rotatedSecret !== null}
        onOpenChange={(open) => {
          if (!open) setRotatedSecret(null);
        }}
        url={rotatedSecret?.url ?? null}
        token={rotatedSecret?.token ?? null}
        title={t("automations.triggerCard.newWebhookToken")}
        description={t("automations.triggerCard.newWebhookTokenDescription")}
      />
    </>
  );
}

/**
 * A `channel_trigger`: its channel's mark, the event and the connection by
 * name, and its settings in words rather than its raw params.
 */
function ChannelTriggerSummary({
  trigger,
  automationId,
}: {
  trigger: AutomationTrigger;
  automationId: string;
}) {
  const t = useT();
  const connections = useChannelConnections();
  const events = useChannelEvents(trigger.connection_id);
  const connection = connections.data?.find(
    (c) => c.id === trigger.connection_id,
  );
  const event = events.data?.find((e) => e.type === trigger.event_type);
  const summary = summarizeChannelParams(trigger.params);

  // None: every connection of the org (the built-in Dex's).
  const connectionText = !trigger.connection_id
    ? t("automations.triggerCard.channelEveryConnection")
    : connection
      ? channelConnectionLabel(connection)
      : connections.isSuccess
        ? t("automations.triggerCard.channelConnectionMissing")
        : null;
  // The built-in Dex's stored event only selects it: its events are listed
  // below (`DexEventsSummary`).
  const title = [
    trigger.connection_id ? (event?.label ?? trigger.event_type) : null,
    connectionText,
  ]
    .filter(Boolean)
    .join(" · ");
  const transition = trigger.event_type === "issue_transitioned";
  const details = [
    transition &&
      (summary.toStatus
        ? t("automations.triggerCard.channelEntersStatus", {
            status: summary.toStatus,
          })
        : t("automations.triggerCard.channelAnyStatus")),
    transition && jiraOriginText(trigger.params?.from, t),
    summary.conversation && t("automations.triggerCard.channelConversation"),
    !summary.conversation &&
      !transition &&
      t("automations.triggerCard.channelRunPerEvent"),
    summary.mentionsOnly && t("automations.triggerCard.channelMentionsOnly"),
    summary.everyMessage && t("automations.triggerCard.channelEveryMessage"),
    summary.conversationCount === 1 &&
      t("automations.triggerCard.channelConversationsOne"),
    summary.conversationCount > 1 &&
      t("automations.triggerCard.channelConversations", {
        count: summary.conversationCount,
      }),
  ]
    .filter(Boolean)
    .join(" · ");

  return (
    <>
      {connection ? (
        <ChannelMark source={connection.source} className="size-3.5" />
      ) : (
        <Zap size={14} className="text-muted-foreground shrink-0" />
      )}
      <div className="flex flex-col gap-0.5 flex-1 min-w-0">
        <span className="text-sm truncate">{title}</span>
        {details && (
          <span className="text-xs text-muted-foreground/60 truncate">
            {details}
          </span>
        )}
        {!trigger.connection_id && (
          <DexChannelsSummary automationId={automationId} />
        )}
      </div>
    </>
  );
}

/**
 * The built-in Dex's catch-all (no connection): where it answers and where
 * the org turned it off, as the server matches messages
 * (AUTOMATION_DEX_CHANNELS_GET: the default in code with the org's
 * overrides), each entry the org set marked; nowhere while Dex is off.
 * Read-only: AUTOMATION_DEX_CHANNELS_SET changes it.
 */
function DexChannelsSummary({ automationId }: { automationId: string }) {
  const t = useT();
  const view = useDexChannels(automationId);
  if (!view.data) return null;
  if (!view.data.active) {
    return (
      <span className="text-xs text-muted-foreground/60 truncate">
        {t("automations.triggerCard.dexOff")}
      </span>
    );
  }
  const { on, off } = summarizeDexChannels(view.data);
  const label = (e: DexChannelEntry) => {
    const name =
      e.connection ??
      (e.eventType && e.eventType !== "message"
        ? `${channelName(e.source ?? "")} (${e.eventType})`
        : channelName(e.source ?? ""));
    return e.overridden
      ? t("automations.triggerCard.dexEventOverridden", { name })
      : name;
  };
  return (
    <>
      <span className="text-xs text-muted-foreground/60 truncate">
        {on.length > 0
          ? t("automations.triggerCard.dexEventsOn", {
              list: on.map(label).join(", "),
            })
          : t("automations.triggerCard.dexEventsNone")}
      </span>
      {off.length > 0 && (
        <span className="text-xs text-muted-foreground/60 truncate">
          {t("automations.triggerCard.dexEventsOff", {
            list: off.map(label).join(", "),
          })}
        </span>
      )}
    </>
  );
}

/** Which cards the starter runs on: where they came from, and only ones
 *  nobody owns. */
function ColumnOrigin({ from }: { from: AutomationTrigger["from"] }) {
  const t = useT();
  const origin =
    !from || from.kind === "any"
      ? null
      : from.kind === "earlier"
        ? t("automations.triggerCard.fromEarlier")
        : from.kind === "later"
          ? t("automations.triggerCard.fromLater")
          : from.kind === "statuses"
            ? t("automations.triggerCard.fromColumns", {
                columns: from.statuses
                  .map((key) => laneHeader(key, t).label)
                  .join(", "),
              })
            : null;
  // A person's card is never taken over, whatever the origin.
  const text = [origin, t("automations.triggerCard.unownedOnly")]
    .filter(Boolean)
    .join(" · ");
  return (
    <span className="text-xs text-muted-foreground/60 truncate">{text}</span>
  );
}

/** Where a Jira trigger's issues come from, in words; null for any. */
function jiraOriginText(
  from: unknown,
  t: ReturnType<typeof useT>,
): string | null {
  if (!from || typeof from !== "object" || !("kind" in from)) return null;
  if (from.kind === "earlier") return t("automations.triggerCard.fromEarlier");
  if (from.kind === "later") return t("automations.triggerCard.fromLater");
  if (
    from.kind === "statuses" &&
    "statuses" in from &&
    Array.isArray(from.statuses)
  ) {
    return t("automations.triggerCard.fromColumns", {
      columns: from.statuses.join(", "),
    });
  }
  return null;
}
