/**
 * The open conversation's sharing, beside its messages: whether it is internal
 * or external, the labels it carries, and which of the viewer's share keys
 * read it as a result. Each change is saved as it is made.
 *
 * Visibility is Studio's on every connection, so it is always offered. A
 * label the channel's source keeps (the hub's `account` links) or a label rule
 * gives comes back, so it is shown locked; labels a person adds are theirs.
 */
import { useQuery } from "@tanstack/react-query";
import { Key01, Plus, XClose } from "@untitledui/icons";
import { useState } from "react";
import { Badge } from "@decocms/ui/components/badge.tsx";
import { Button } from "@decocms/ui/components/button.tsx";
import {
  Popover,
  PopoverContent,
  PopoverTrigger,
} from "@decocms/ui/components/popover.tsx";
import { toast } from "@decocms/ui/components/sonner.tsx";
import {
  ToggleGroup,
  ToggleGroupItem,
} from "@decocms/ui/components/toggle-group.tsx";
import { cn } from "@decocms/ui/lib/utils.ts";
import { useT } from "@/i18n/use-t.ts";
import { KEYS } from "@/lib/query-keys";
import { useStudioTools } from "@/lib/studio-tools";
import { useProjectContext } from "@/sdk";
import {
  type Conversation,
  LabelChecklist,
  LabelChip,
  labelText,
  useChannelLabels,
  useLabelConversation,
  useShareKeys,
  useSharingAccess,
  type Visibility,
} from "./sharing.tsx";

/**
 * The conversation itself, asked for by id: the list beside it may not hold
 * it (a link to an old one, or one the list's filters leave out).
 */
export function useConversation(
  connectionId: string,
  conversationId: string,
  fromList: Conversation | undefined,
) {
  const { org } = useProjectContext();
  const studio = useStudioTools();
  return useQuery({
    queryKey: KEYS.channelsConversation(org.id, connectionId, conversationId),
    queryFn: async (): Promise<Conversation | null> => {
      const page = await studio.call("CHANNELS_CONVERSATION_LIST", {
        connection_id: connectionId,
        conversation_id: conversationId,
        limit: 1,
      });
      return page.conversations[0] ?? null;
    },
    placeholderData: fromList,
  });
}

export function ConversationSharing({
  connectionId,
  conversation,
  onClose,
  onManageLabels,
  className,
}: {
  connectionId: string;
  conversation: Conversation;
  onClose: () => void;
  onManageLabels: () => void;
  className?: string;
}) {
  const t = useT();
  const { canShare } = useSharingAccess();
  const labels = useChannelLabels();
  const shareKeys = useShareKeys(canShare);
  const change = useLabelConversation(connectionId);
  const [picking, setPicking] = useState(false);

  const save = (next: {
    add?: string[];
    remove?: string[];
    visibility?: Visibility;
  }) =>
    change.mutate(
      { conversationId: conversation.id, ...next },
      { onError: (error) => toast.error(error.message) },
    );

  const carried = new Set(conversation.labels.map((l) => l.value_id));
  const kept = new Set(
    conversation.labels
      .filter((l) => l.source !== "manual" || l.by_rule)
      .map((l) => l.value_id),
  );
  const external = conversation.visibility === "external";
  // Made external by a rule alone, it is shared through the rules' labels only.
  const byRule = conversation.external_by_rule;
  const sharing = new Set(
    conversation.labels
      .filter((l) => !byRule || l.by_rule)
      .map((l) => l.value_id),
  );
  const readers = external
    ? (shareKeys.data?.keys ?? []).filter((k) =>
        k.label_value_ids.some((id) => sharing.has(id)),
      )
    : [];

  return (
    <aside
      aria-label={t("channelsSharing.panel")}
      className={cn(
        "flex min-h-0 flex-col gap-5 overflow-y-auto border-l bg-background p-4",
        className,
      )}
    >
      <div className="flex items-center justify-between gap-2">
        <h3 className="text-sm font-semibold text-foreground">
          {t("channelsSharing.panel")}
        </h3>
        <Button
          variant="ghost"
          size="icon-xs"
          aria-label={t("channelsSharing.closePanel")}
          className="text-muted-foreground"
          onClick={onClose}
        >
          <XClose size={14} />
        </Button>
      </div>

      <section className="flex flex-col gap-2">
        <h4 className="text-xs font-medium text-muted-foreground">
          {t("channelsSharing.visibility")}
        </h4>
        <ToggleGroup
          type="single"
          variant="segmented"
          size="sm"
          value={conversation.visibility}
          disabled={!canShare || change.isPending}
          onValueChange={(value) => {
            if (value === "internal" || value === "external") {
              save({ visibility: value });
            } else if (!external) {
              // Internal pressed again: kept so by a person, not by default.
              save({ visibility: "internal" });
            }
          }}
        >
          <ToggleGroupItem value="internal">
            {t("channelsSharing.internal")}
          </ToggleGroupItem>
          <ToggleGroupItem value="external">
            {t("channelsSharing.external")}
          </ToggleGroupItem>
        </ToggleGroup>
        <p className="text-xs text-muted-foreground">
          {byRule
            ? t("channelsSharing.externalByRuleHint")
            : external
              ? t("channelsSharing.externalHint")
              : t("channelsSharing.internalHint")}
        </p>
        {!external && !conversation.visibility_by_person && canShare && (
          <p className="text-xs text-muted-foreground">
            {t("channelsSharing.internalByDefault")}
          </p>
        )}
        {byRule && canShare && sharing.size < carried.size && (
          <Button
            variant="outline"
            size="sm"
            className="w-fit"
            disabled={change.isPending}
            onClick={() => save({ visibility: "external" })}
          >
            {t("channelsSharing.shareAllLabels")}
          </Button>
        )}
        {external && conversation.labels.length === 0 && (
          <p className="text-xs text-warning">
            {t("channelsSharing.externalNoLabels")}
          </p>
        )}
        {!external && conversation.labels.length > 0 && (
          <p className="text-xs text-muted-foreground">
            {t("channelsSharing.internalWithLabels")}
          </p>
        )}
      </section>

      <section className="flex flex-col gap-2">
        <h4 className="text-xs font-medium text-muted-foreground">
          {t("channelsSharing.labels")}
        </h4>
        {conversation.labels.length === 0 ? (
          <p className="text-sm text-muted-foreground">
            {t("channelsSharing.noLabels")}
          </p>
        ) : (
          <ul className="flex flex-wrap gap-1.5">
            {conversation.labels.map((l) => (
              <li key={l.value_id} className="max-w-full min-w-0">
                <LabelChip
                  label={l}
                  locked={kept.has(l.value_id)}
                  disabled={change.isPending}
                  onRemove={
                    canShare ? () => save({ remove: [l.value_id] }) : undefined
                  }
                />
              </li>
            ))}
          </ul>
        )}
        {canShare && (
          <Popover open={picking} onOpenChange={setPicking}>
            <PopoverTrigger asChild>
              <Button variant="outline" size="sm" className="w-fit">
                <Plus size={14} />
                {t("channelsSharing.addLabel")}
              </Button>
            </PopoverTrigger>
            <PopoverContent align="start" className="w-64 p-0">
              <LabelChecklist
                keys={labels.data?.keys ?? []}
                stateOf={(id) => carried.has(id)}
                lockedIds={kept}
                disabled={change.isPending}
                onToggle={(id) =>
                  save(carried.has(id) ? { remove: [id] } : { add: [id] })
                }
              />
              <div className="border-t p-1">
                <Button
                  variant="ghost"
                  size="sm"
                  className="w-full justify-start"
                  onClick={() => {
                    setPicking(false);
                    onManageLabels();
                  }}
                >
                  {t("channelsSharing.manageLabels")}
                </Button>
              </div>
            </PopoverContent>
          </Popover>
        )}
      </section>

      {canShare ? (
        <section className="flex flex-col gap-2">
          <h4 className="text-xs font-medium text-muted-foreground">
            {t("channelsSharing.readBy")}
          </h4>
          {readers.length === 0 ? (
            <p className="text-sm text-muted-foreground">
              {t("channelsSharing.readByNone")}
            </p>
          ) : (
            <ul className="flex flex-col gap-1.5">
              {readers.map((k) => (
                <li
                  key={k.id}
                  className="flex min-w-0 items-center gap-2 text-sm text-foreground"
                >
                  <Key01 className="size-3.5 shrink-0 text-muted-foreground" />
                  <span className="min-w-0 flex-1 truncate">{k.name}</span>
                  <Badge variant={k.can_send ? "warning" : "muted"} size="sm">
                    {k.can_send
                      ? t("channelsSharing.readAndSend")
                      : t("channelsSharing.readOnly")}
                  </Badge>
                  {k.events && (
                    <Badge variant="info" size="sm">
                      {t("channelsSharing.events")}
                    </Badge>
                  )}
                </li>
              ))}
            </ul>
          )}
        </section>
      ) : (
        <p className="text-xs text-muted-foreground">
          {t("channelsSharing.needShare")}
        </p>
      )}
    </aside>
  );
}

/** The header's summary of the same thing, and the way into the panel. */
export function SharingSummary({
  conversation,
  onOpen,
}: {
  conversation: Conversation;
  onOpen: () => void;
}) {
  const t = useT();
  const external = conversation.visibility === "external";
  const names = conversation.labels.map(labelText).join(", ");
  return (
    <Button
      variant="outline"
      size="sm"
      onClick={onOpen}
      title={names || undefined}
      className="shrink-0"
    >
      <span
        aria-hidden
        className={cn(
          "size-1.5 rounded-full",
          external ? "bg-brand-blue" : "bg-muted-foreground/40",
        )}
      />
      {external ? t("channelsSharing.external") : t("channelsSharing.internal")}
      {conversation.labels.length > 0 && (
        <Badge variant="muted" size="sm">
          {conversation.labels.length}
        </Badge>
      )}
    </Button>
  );
}
