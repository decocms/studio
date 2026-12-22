/**
 * Add a `channel_trigger` starter: a channel connection, one of the events
 * it emits (CHANNELS_EVENT_LIST), and, on an event that carries a
 * conversation, the conversation's message settings.
 */

import {
  useChannelConnections,
  useChannelEvents,
  useChannelTriggerConversations,
} from "@/hooks/use-channel-triggers";
import { useAutomationActions } from "@/hooks/use-automations";
import { useT } from "@/i18n/use-t.ts";
import { channelConnectionLabel, channelName } from "@/lib/channel-accounts";
import { track } from "@/lib/posthog-client";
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
import { MultiSelect } from "@decocms/ui/components/multi-select.tsx";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@decocms/ui/components/select.tsx";
import { Skeleton } from "@decocms/ui/components/skeleton.tsx";
import { Switch } from "@decocms/ui/components/switch.tsx";
import { type ReactNode, useState } from "react";
import { toast } from "sonner";
import {
  type Addressed,
  CHANNEL_TRIGGER_DEFAULTS,
  type ChannelTriggerSettings,
  conversationParams,
  DEFAULT_CHANNEL_TRIGGER_SETTINGS,
  parseSetting,
} from "./channel-trigger-params.ts";

const ADDRESSED: readonly Addressed[] = ["addressed", "mention_or_reply"];

const isAddressed = (value: string): value is Addressed =>
  ADDRESSED.some((a) => a === value);

export function ChannelTriggerDialog({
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
  const connections = useChannelConnections({ enabled: open });
  const [connectionId, setConnectionId] = useState<string | null>(null);
  const events = useChannelEvents(open ? connectionId : null);
  const [picked, setPicked] = useState<string | null>(null);
  const [settings, setSettings] = useState<ChannelTriggerSettings>(
    DEFAULT_CHANNEL_TRIGGER_SETTINGS,
  );

  const eventList = events.data ?? [];
  const event =
    eventList.find((e) => e.type === picked) ?? eventList[0] ?? null;
  const conversational = event?.conversational ?? false;
  const result = conversational ? conversationParams(settings) : null;
  const ready =
    connectionId !== null && event !== null && (result === null || result.ok);

  const reset = () => {
    setPicked(null);
    setSettings(DEFAULT_CHANNEL_TRIGGER_SETTINGS);
  };

  const close = (next: boolean) => {
    if (!next) {
      setConnectionId(null);
      reset();
    }
    onOpenChange(next);
  };

  const set = <K extends keyof ChannelTriggerSettings>(
    key: K,
    value: ChannelTriggerSettings[K],
  ) => setSettings((s) => ({ ...s, [key]: value }));

  const submit = async () => {
    if (!connectionId || !event) return;
    if (result && !result.ok) return;
    try {
      await triggerAdd.mutateAsync({
        automation_id: automationId,
        type: "channel_trigger",
        connection_id: connectionId,
        event_type: event.type,
        params: result?.params ?? {},
      });
      track("automation_trigger_added", {
        automation_id: automationId,
        trigger_type: "channel_trigger",
        connection_id: connectionId,
        event_type: event.type,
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

  const list = connections.data ?? [];
  let connectionField: ReactNode;
  if (connections.isPending) {
    connectionField = <Skeleton className="h-9 w-full" />;
  } else if (connections.isError || list.length === 0) {
    connectionField = (
      <p className="text-xs text-muted-foreground">
        {connections.isError
          ? t("automations.channelTriggerDialog.connectionsFailed")
          : t("automations.channelTriggerDialog.noConnections")}
      </p>
    );
  } else {
    connectionField = (
      <Select
        value={connectionId ?? undefined}
        onValueChange={(id) => {
          setConnectionId(id);
          reset();
        }}
      >
        <SelectTrigger className="w-full">
          <SelectValue
            placeholder={t(
              "automations.channelTriggerDialog.connectionPlaceholder",
            )}
          />
        </SelectTrigger>
        <SelectContent>
          {list.map((c) => (
            <SelectItem key={c.id} value={c.id}>
              {channelConnectionLabel(c)}
              <span className="text-muted-foreground">
                {channelName(c.source)}
              </span>
            </SelectItem>
          ))}
        </SelectContent>
      </Select>
    );
  }

  let eventField: ReactNode = null;
  if (connectionId) {
    if (events.isPending) {
      eventField = <Skeleton className="h-9 w-full" />;
    } else if (events.isError || eventList.length === 0) {
      eventField = (
        <p className="text-xs text-muted-foreground">
          {t("automations.channelTriggerDialog.noEvents")}
        </p>
      );
    } else {
      eventField = (
        <Select value={event?.type} onValueChange={setPicked}>
          <SelectTrigger className="w-full">
            <SelectValue>{event?.label}</SelectValue>
          </SelectTrigger>
          <SelectContent>
            {eventList.map((e) => (
              <SelectItem
                key={e.type}
                value={e.type}
                description={e.description}
              >
                {e.label}
              </SelectItem>
            ))}
          </SelectContent>
        </Select>
      );
    }
  }

  return (
    <Dialog open={open} onOpenChange={close}>
      <DialogContent className="max-w-md">
        <DialogHeader>
          <DialogTitle>
            {t("automations.channelTriggerDialog.title")}
          </DialogTitle>
          <DialogDescription>
            {t("automations.channelTriggerDialog.description")}
          </DialogDescription>
        </DialogHeader>

        <div className="flex flex-col gap-4">
          <div className="flex flex-col gap-1.5">
            <span className="text-xs font-semibold text-muted-foreground">
              {t("automations.channelTriggerDialog.connection")}
            </span>
            {connectionField}
          </div>

          {eventField && (
            <div className="flex flex-col gap-1.5">
              <span className="text-xs font-semibold text-muted-foreground">
                {t("automations.channelTriggerDialog.event")}
              </span>
              {eventField}
            </div>
          )}

          {connectionId && conversational && (
            <ConversationSettings
              connectionId={connectionId}
              settings={settings}
              set={set}
            />
          )}
        </div>

        <DialogFooter>
          <Button variant="ghost" onClick={() => close(false)}>
            {t("automations.channelTriggerDialog.cancel")}
          </Button>
          <Button disabled={!ready || triggerAdd.isPending} onClick={submit}>
            {t("automations.channelTriggerDialog.add")}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}

/**
 * The conversation switch and, under it, the message settings. The switch
 * stays on: a trigger without a conversation (one run per event) has no run
 * path yet, and AUTOMATION_TRIGGER_ADD refuses it.
 */
function ConversationSettings({
  connectionId,
  settings,
  set,
}: {
  connectionId: string;
  settings: ChannelTriggerSettings;
  set: <K extends keyof ChannelTriggerSettings>(
    key: K,
    value: ChannelTriggerSettings[K],
  ) => void;
}) {
  const t = useT();
  const conversations = useChannelTriggerConversations(connectionId);
  const options = (conversations.data ?? []).map((c) => ({
    label: c.display_title,
    value: c.id,
  }));

  return (
    <div className="flex flex-col gap-4 rounded-lg border border-border p-3">
      <div className="flex items-start gap-3">
        <div className="flex flex-1 flex-col gap-0.5">
          <span className="text-sm font-medium">
            {t("automations.channelTriggerDialog.conversation")}
          </span>
          <span className="text-xs text-muted-foreground">
            {t("automations.channelTriggerDialog.conversationHelp")}
          </span>
          <span className="text-xs text-muted-foreground/70">
            {t("automations.channelTriggerDialog.conversationAlwaysOn")}
          </span>
        </div>
        <Switch
          checked
          disabled
          aria-label={t("automations.channelTriggerDialog.conversation")}
        />
      </div>

      <div className="flex flex-col gap-1.5">
        <span className="text-xs font-semibold text-muted-foreground">
          {t("automations.channelTriggerDialog.addressed")}
        </span>
        <Select
          value={settings.addressed}
          onValueChange={(v) => {
            if (isAddressed(v)) set("addressed", v);
          }}
        >
          <SelectTrigger className="w-full">
            <SelectValue />
          </SelectTrigger>
          <SelectContent>
            <SelectItem value="addressed">
              {t("automations.channelTriggerDialog.addressedAll")}
            </SelectItem>
            <SelectItem value="mention_or_reply">
              {t("automations.channelTriggerDialog.addressedMentions")}
            </SelectItem>
          </SelectContent>
        </Select>
      </div>

      {options.length > 0 && (
        <div className="flex flex-col gap-1.5">
          <span className="text-xs font-semibold text-muted-foreground">
            {t("automations.channelTriggerDialog.conversations")}
          </span>
          <MultiSelect
            key={connectionId}
            options={options}
            defaultValue={settings.conversationIds}
            onValueChange={(ids) => set("conversationIds", ids)}
            placeholder={t(
              "automations.channelTriggerDialog.conversationsPlaceholder",
            )}
            // Inside a modal dialog, a non-modal popover can't be clicked.
            modalPopover
            className="max-w-none"
          />
        </div>
      )}

      <div className="flex flex-col gap-2">
        <NumberSetting
          label={t("automations.channelTriggerDialog.quiet")}
          unit={t("automations.channelTriggerDialog.seconds")}
          value={settings.quietSeconds}
          placeholder={String(CHANNEL_TRIGGER_DEFAULTS.quietSeconds)}
          invalid={parseSetting("quietSeconds", settings.quietSeconds) === null}
          onChange={(v) => set("quietSeconds", v)}
        />
        <NumberSetting
          label={t("automations.channelTriggerDialog.perMinute")}
          value={settings.perMinute}
          placeholder={String(CHANNEL_TRIGGER_DEFAULTS.perMinute)}
          invalid={parseSetting("perMinute", settings.perMinute) === null}
          onChange={(v) => set("perMinute", v)}
        />
        <NumberSetting
          label={t("automations.channelTriggerDialog.maxAge")}
          unit={t("automations.channelTriggerDialog.minutes")}
          value={settings.maxAgeMinutes}
          placeholder={String(CHANNEL_TRIGGER_DEFAULTS.maxAgeMinutes)}
          invalid={
            parseSetting("maxAgeMinutes", settings.maxAgeMinutes) === null
          }
          onChange={(v) => set("maxAgeMinutes", v)}
        />
      </div>
    </div>
  );
}

function NumberSetting({
  label,
  unit,
  value,
  placeholder,
  invalid,
  onChange,
}: {
  label: string;
  unit?: string;
  value: string;
  placeholder: string;
  invalid: boolean;
  onChange: (value: string) => void;
}) {
  return (
    <label className="flex items-center gap-2 text-sm">
      <span className="flex-1 text-muted-foreground">{label}</span>
      {/* Text, not number: a number input hands over "" for what it can't
          parse, which would read as the default. */}
      <Input
        type="text"
        size="sm"
        inputMode="decimal"
        value={value}
        placeholder={placeholder}
        aria-invalid={invalid || undefined}
        onChange={(e) => onChange(e.target.value)}
        className="w-20 text-right"
      />
      <span className="w-14 text-xs text-muted-foreground">{unit}</span>
    </label>
  );
}
