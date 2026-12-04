/**
 * What the sharing screens have in common: the org's labels, who may change
 * what, and how a conversation's visibility and labels are drawn.
 *
 * Two permissions decide it. "Share channels" labels a conversation, sets its
 * visibility and makes share keys; "Manage connections" keeps the vocabulary
 * of labels. A share key itself can do none of it: the API refuses.
 */
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { Globe01, Lock01, XClose } from "@untitledui/icons";
import type { ReactNode } from "react";
import { Badge } from "@decocms/ui/components/badge.tsx";
import { Checkbox } from "@decocms/ui/components/checkbox.tsx";
import {
  Command,
  CommandEmpty,
  CommandGroup,
  CommandInput,
  CommandItem,
  CommandList,
} from "@decocms/ui/components/command.tsx";
import {
  Tooltip,
  TooltipContent,
  TooltipTrigger,
} from "@decocms/ui/components/tooltip.tsx";
import { cn } from "@decocms/ui/lib/utils.ts";
import type { StudioToolIO } from "@decocms/shared/tools/tool-io";
import { useCapability } from "@/hooks/use-capability.ts";
import { useT } from "@/i18n/use-t.ts";
import { KEYS } from "@/lib/query-keys";
import { useStudioTools } from "@/lib/studio-tools";
import { useProjectContext } from "@/sdk";

export type Conversation =
  StudioToolIO["CHANNELS_CONVERSATION_LIST"]["output"]["conversations"][number];
export type ConversationLabel = Conversation["labels"][number];
export type Visibility = Conversation["visibility"];
export type LabelKey =
  StudioToolIO["CHANNELS_LABEL_LIST"]["output"]["keys"][number];
export type ShareKey =
  StudioToolIO["CHANNELS_SHARE_KEY_LIST"]["output"]["keys"][number];

/** A label value with the key it sits under. */
export interface LabelOption {
  value_id: string;
  key: string;
  value: string;
}

export const labelText = (l: { key: string; value: string }) =>
  `${l.key}: ${l.value}`;

export const labelOptions = (keys: LabelKey[]): LabelOption[] =>
  keys.flatMap((k) =>
    k.values.map((v) => ({ value_id: v.id, key: k.key, value: v.value })),
  );

export function useSharingAccess() {
  return {
    /** Label conversations, set visibility, make and revoke share keys. */
    canShare: useCapability("channels:share").granted,
    /** Create and delete the org's label keys and values. */
    canManageLabels: useCapability("connections:manage").granted,
  };
}

export function useChannelLabels() {
  const { org } = useProjectContext();
  const studio = useStudioTools();
  return useQuery({
    queryKey: KEYS.channelsLabels(org.id),
    queryFn: () => studio.call("CHANNELS_LABEL_LIST", {}),
  });
}

/** The caller's own share keys; only asked for when they may share. */
export function useShareKeys(enabled: boolean) {
  const { org } = useProjectContext();
  const studio = useStudioTools();
  return useQuery({
    queryKey: KEYS.channelsShareKeys(org.id),
    queryFn: () => studio.call("CHANNELS_SHARE_KEY_LIST", {}),
    enabled,
  });
}

/**
 * Whether the channels hub keeps this connection: a deployment admin linked
 * it, and the forwarder then writes every conversation's visibility and
 * `account` labels on each pass, over whatever a person set here.
 */
export function useHubLinked(connectionId: string): boolean {
  const { org } = useProjectContext();
  const studio = useStudioTools();
  const detail = useQuery({
    queryKey: KEYS.channelsConnection(org.id, connectionId),
    queryFn: () => studio.call("CHANNELS_CONNECTION_GET", { id: connectionId }),
  });
  return !!detail.data?.sync.linked_at;
}

export interface LabelChange {
  conversationId: string;
  add?: string[];
  remove?: string[];
  visibility?: Visibility;
}

/** One conversation's labels and visibility, changed; its lists follow. */
export function useLabelConversation(connectionId: string) {
  const { org } = useProjectContext();
  const studio = useStudioTools();
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: (change: LabelChange) =>
      studio.call("CHANNELS_CONVERSATION_LABEL", {
        connection_id: connectionId,
        conversation_id: change.conversationId,
        add: change.add ?? [],
        remove: change.remove ?? [],
        visibility: change.visibility,
      }),
    onSuccess: (result, change) => {
      queryClient.setQueryData<Conversation | null>(
        KEYS.channelsConversation(org.id, connectionId, change.conversationId),
        (old) => (old ? { ...old, ...result } : old),
      );
      return invalidateConversations(queryClient, org.id, connectionId);
    },
  });
}

export const invalidateConversations = (
  queryClient: ReturnType<typeof useQueryClient>,
  orgId: string,
  connectionId: string,
) =>
  queryClient.invalidateQueries({
    queryKey: KEYS.channelsConversationLists(orgId, connectionId),
  });

/** External is the state worth seeing at a glance; internal is the default. */
export function ExternalMark({ className }: { className?: string }) {
  const t = useT();
  return (
    <Badge variant="info" size="sm" className={className}>
      <Globe01 />
      {t("channelsSharing.external")}
    </Badge>
  );
}

/**
 * A label as `key: value`. `locked` is one the channel's source keeps: it
 * can't be removed here, and says why. `onRemove` makes it removable.
 */
export function LabelChip({
  label,
  locked,
  compact,
  onRemove,
  disabled,
}: {
  label: { key: string; value: string };
  locked?: boolean;
  /** The value alone, for a list row; the key stays in its title. */
  compact?: boolean;
  onRemove?: () => void;
  disabled?: boolean;
}) {
  const t = useT();
  const chip = (
    <Badge
      variant="muted"
      size={compact ? "sm" : "lg"}
      title={compact ? labelText(label) : undefined}
      className={cn("max-w-full min-w-0", !compact && "pr-1.5")}
    >
      <span className="truncate">
        {!compact && (
          <span className="text-subtle-foreground">{label.key}: </span>
        )}
        <span className={cn(!compact && "text-foreground")}>{label.value}</span>
      </span>
      {locked && <Lock01 aria-hidden />}
      {onRemove && !locked && (
        <button
          type="button"
          disabled={disabled}
          aria-label={t("channelsSharing.removeLabel", {
            label: labelText(label),
          })}
          onClick={onRemove}
          className="focus-ring -mr-0.5 flex size-4 shrink-0 items-center justify-center rounded-full text-muted-foreground hover:bg-secondary-hover hover:text-foreground disabled:opacity-50"
        >
          <XClose className="size-3" />
        </button>
      )}
    </Badge>
  );
  if (!locked || compact) return chip;
  return (
    <Tooltip>
      <TooltipTrigger asChild>
        <span tabIndex={0} className="focus-ring inline-flex rounded-full">
          {chip}
        </span>
      </TooltipTrigger>
      <TooltipContent className="max-w-64">
        {t("channelsSharing.keptBySource")}
      </TooltipContent>
    </Tooltip>
  );
}

/**
 * The org's label values, grouped by key, each a checkbox. The caller says
 * what is checked (or half-checked, across a selection) and what a click does.
 */
export function LabelChecklist({
  keys,
  stateOf,
  onToggle,
  lockedIds,
  disabled,
  className,
  empty,
}: {
  keys: LabelKey[];
  stateOf: (valueId: string) => boolean | "indeterminate";
  onToggle: (valueId: string) => void;
  /** Values the channel's source keeps on what is being edited. */
  lockedIds?: Set<string>;
  disabled?: boolean;
  className?: string;
  empty?: ReactNode;
}) {
  const t = useT();
  const withValues = keys.filter((k) => k.values.length > 0);
  if (withValues.length === 0) {
    return (
      <div className="p-3 text-sm text-muted-foreground">
        {empty ?? t("channelsSharing.noLabelsYet")}
      </div>
    );
  }
  return (
    <Command className={className}>
      <CommandInput size="sm" placeholder={t("channelsSharing.searchLabels")} />
      <CommandList>
        <CommandEmpty>{t("channelsSharing.noLabelsMatch")}</CommandEmpty>
        {withValues.map((k) => (
          <CommandGroup key={k.id} heading={k.key}>
            {k.values.map((v) => {
              const locked = lockedIds?.has(v.id) ?? false;
              return (
                <CommandItem
                  key={v.id}
                  value={`${k.key}: ${v.value}`}
                  disabled={disabled || locked}
                  onSelect={() => onToggle(v.id)}
                  className="cursor-pointer gap-2"
                >
                  {/* Drawn only: the item is what is clicked. Inside a form the
                      checkbox echoes each change as a click of its own, which
                      must not reach the item and toggle it again. */}
                  <span
                    aria-hidden
                    className="pointer-events-none flex"
                    onClick={(e) => e.stopPropagation()}
                  >
                    <Checkbox checked={stateOf(v.id)} tabIndex={-1} />
                  </span>
                  <span className="min-w-0 flex-1 truncate">{v.value}</span>
                  {locked && (
                    <Lock01
                      aria-label={t("channelsSharing.keptBySource")}
                      className="size-3 text-muted-foreground"
                    />
                  )}
                </CommandItem>
              );
            })}
          </CommandGroup>
        ))}
      </CommandList>
    </Command>
  );
}
