/**
 * Add a `channel_trigger` starter: a channel connection, one of the events
 * it emits (CHANNELS_EVENT_LIST), and its settings. On an event that carries
 * a conversation: the conversation switch (locked on where the event allows
 * no plain runs) and the message settings, the debounce and per-minute rate
 * only with it on. On a new Jira issue: the boards. On a Jira status
 * change: the status and where the issue came from.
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
  issueCreatedParams,
  parseSetting,
} from "./channel-trigger-params.ts";
import {
  DEFAULT_TRANSITION_CHOICE,
  JiraTransitionFields,
  type TransitionChoice,
  useTransitionChoice,
} from "./jira-transition-fields.tsx";

/** Jira's events with settings of their own (`trigger-events.ts`). */
const ISSUE_CREATED = "issue_created";
const ISSUE_TRANSITIONED = "issue_transitioned";

const ADDRESSED: readonly Addressed[] = [
  "addressed",
  "mention_or_reply",
  "any",
];

const isAddressed = (value: string): value is Addressed =>
  ADDRESSED.some((a) => a === value);

export function ChannelTriggerDialog({
  automationId,
  open,
  onOpenChange,
  dex = false,
}: {
  automationId: string;
  open: boolean;
  onOpenChange: (open: boolean) => void;
  /** The built-in Dex's: only events that carry a conversation, always run
   *  as one, in the conversations picked (`isAddedDexTrigger`). */
  dex?: boolean;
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
  const [transition, setTransition] = useState<TransitionChoice>(
    DEFAULT_TRANSITION_CHOICE,
  );

  const eventList = (events.data ?? []).filter((e) => e.conversational || !dex);
  const event =
    eventList.find((e) => e.type === picked) ?? eventList[0] ?? null;
  const conversational = event?.conversational ?? false;
  const onTransition = event?.type === ISSUE_TRANSITIONED;
  // The statuses of the boards selected on the Jira connection.
  const { rule } = useTransitionChoice(
    open && onTransition ? connectionId : null,
    transition,
  );
  // "any" only where the event allows it.
  const shown: ChannelTriggerSettings =
    settings.addressed === "any" && !event?.addressed_any
      ? { ...settings, addressed: "addressed" }
      : settings;
  const result = conversational
    ? conversationParams({
        ...shown,
        // Off only where the event allows it.
        conversation: shown.conversation || !event?.conversation_optional,
      })
    : null;
  const params: Record<string, unknown> | null = result
    ? result.ok
      ? result.params
      : null
    : event?.type === ISSUE_CREATED
      ? issueCreatedParams(settings.conversationIds)
      : onTransition
        ? rule && {
            ...(rule.status ? { to_status: rule.status } : {}),
            ...(rule.from.kind === "any" ? {} : { from: rule.from }),
          }
        : {};
  const ready =
    connectionId !== null &&
    event !== null &&
    params !== null &&
    (!dex || settings.conversationIds.length > 0);

  const reset = () => {
    setPicked(null);
    setSettings(DEFAULT_CHANNEL_TRIGGER_SETTINGS);
    setTransition(DEFAULT_TRANSITION_CHOICE);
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
    if (!connectionId || !event || !params) return;
    try {
      await triggerAdd.mutateAsync({
        automation_id: automationId,
        type: "channel_trigger",
        connection_id: connectionId,
        event_type: event.type,
        params,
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
        <Select
          value={event?.type}
          onValueChange={(type) => {
            setPicked(type);
            setTransition(DEFAULT_TRANSITION_CHOICE);
          }}
        >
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
              optional={event?.conversation_optional ?? false}
              dex={dex}
              addressedAny={event?.addressed_any ?? false}
              settings={shown}
              set={set}
            />
          )}

          {connectionId && event?.type === ISSUE_CREATED && (
            <ConversationPicker
              connectionId={connectionId}
              value={settings.conversationIds}
              onChange={(ids) => set("conversationIds", ids)}
            />
          )}

          {connectionId && onTransition && (
            <JiraTransitionFields
              connectionId={open ? connectionId : null}
              choice={transition}
              onChange={setTransition}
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

/** The connection's conversations a trigger may be narrowed to; none
 *  picked is all of them. Hidden when the connection has none listed.
 *  `required`: some must be picked, so with none listed it says why. */
function ConversationPicker({
  connectionId,
  value,
  onChange,
  required = false,
}: {
  connectionId: string;
  value: string[];
  onChange: (ids: string[]) => void;
  required?: boolean;
}) {
  const t = useT();
  const conversations = useChannelTriggerConversations(connectionId);
  const options = (conversations.data ?? []).map((c) => ({
    label:
      c.visibility === "external"
        ? `${c.display_title} · ${t("channelsSharing.external")}`
        : c.display_title,
    value: c.id,
  }));
  if (options.length === 0 && !required) return null;
  return (
    <div className="flex flex-col gap-1.5">
      <span className="text-xs font-semibold text-muted-foreground">
        {t("automations.channelTriggerDialog.conversations")}
      </span>
      {conversations.isPending ? (
        <Skeleton className="h-9 w-full" />
      ) : options.length === 0 ? (
        <p className="text-xs text-muted-foreground">
          {conversations.isError
            ? t("automations.channelTriggerDialog.conversationsFailed")
            : t("channels.noConversations")}
        </p>
      ) : (
        <MultiSelect
          key={connectionId}
          options={options}
          defaultValue={value}
          onValueChange={onChange}
          placeholder={
            required
              ? t("channelsSharing.select")
              : t("automations.channelTriggerDialog.conversationsPlaceholder")
          }
          // Inside a modal dialog, a non-modal popover can't be clicked.
          modalPopover
          className="max-w-none"
        />
      )}
    </div>
  );
}

/**
 * The conversation switch and, under it, the message settings. The switch
 * is locked on where the event allows no plain runs (`optional`); off, each
 * message starts a run of its own, and the wait and the per-minute rate,
 * which are a conversation's, are hidden. Every message but the
 * connection's own is offered only where the event allows it
 * (`addressedAny`). For the built-in Dex the switch is always on, so it isn't
 * shown, and some conversations must be picked.
 */
function ConversationSettings({
  connectionId,
  optional,
  dex,
  addressedAny,
  settings,
  set,
}: {
  connectionId: string;
  optional: boolean;
  dex: boolean;
  addressedAny: boolean;
  settings: ChannelTriggerSettings;
  set: <K extends keyof ChannelTriggerSettings>(
    key: K,
    value: ChannelTriggerSettings[K],
  ) => void;
}) {
  const t = useT();
  const on = settings.conversation || !optional;

  return (
    <div className="flex flex-col gap-4 rounded-lg border border-border p-3">
      {!dex && (
        <div className="flex items-start gap-3">
          <div className="flex flex-1 flex-col gap-0.5">
            <span className="text-sm font-medium">
              {t("automations.channelTriggerDialog.conversation")}
            </span>
            <span className="text-xs text-muted-foreground">
              {on
                ? t("automations.channelTriggerDialog.conversationHelp")
                : t("automations.channelTriggerDialog.conversationOffHelp")}
            </span>
            {!optional && (
              <span className="text-xs text-muted-foreground/70">
                {t("automations.channelTriggerDialog.conversationAlwaysOn")}
              </span>
            )}
          </div>
          <Switch
            checked={on}
            disabled={!optional}
            onCheckedChange={(checked) => set("conversation", checked)}
            aria-label={t("automations.channelTriggerDialog.conversation")}
          />
        </div>
      )}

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
            {addressedAny && (
              <SelectItem value="any">
                {t("automations.channelTriggerDialog.addressedAny")}
              </SelectItem>
            )}
          </SelectContent>
        </Select>
      </div>

      <ConversationPicker
        connectionId={connectionId}
        value={settings.conversationIds}
        onChange={(ids) => set("conversationIds", ids)}
        required={dex}
      />

      <div className="flex flex-col gap-2">
        {on && (
          <>
            <NumberSetting
              label={t("automations.channelTriggerDialog.quiet")}
              unit={t("automations.channelTriggerDialog.seconds")}
              value={settings.quietSeconds}
              placeholder={String(CHANNEL_TRIGGER_DEFAULTS.quietSeconds)}
              invalid={
                parseSetting("quietSeconds", settings.quietSeconds) === null
              }
              onChange={(v) => set("quietSeconds", v)}
            />
            <NumberSetting
              label={t("automations.channelTriggerDialog.perMinute")}
              value={settings.perMinute}
              placeholder={String(CHANNEL_TRIGGER_DEFAULTS.perMinute)}
              invalid={parseSetting("perMinute", settings.perMinute) === null}
              onChange={(v) => set("perMinute", v)}
            />
          </>
        )}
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
