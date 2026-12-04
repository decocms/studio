/**
 * What the conversation list does about sharing: narrow itself by visibility
 * and label, and change several conversations at once.
 */
import { useMutation, useQueryClient } from "@tanstack/react-query";
import { FilterLines, Tag01, XClose } from "@untitledui/icons";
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
import { useT } from "@/i18n/use-t.ts";
import { KEYS } from "@/lib/query-keys";
import { useStudioTools } from "@/lib/studio-tools";
import { useProjectContext } from "@/sdk";
import {
  type Conversation,
  invalidateConversations,
  LabelChecklist,
  type LabelChange,
  labelOptions,
  labelText,
  useChannelLabels,
  useHubLinked,
  type Visibility,
} from "./sharing.tsx";

export interface ConversationFilter {
  visibility: Visibility | null;
  /** Any of these label values. */
  labelValueIds: string[];
}

export const NO_FILTER: ConversationFilter = {
  visibility: null,
  labelValueIds: [],
};

export const filterCount = (f: ConversationFilter) =>
  (f.visibility ? 1 : 0) + f.labelValueIds.length;

const toggled = (ids: string[], id: string) =>
  ids.includes(id) ? ids.filter((x) => x !== id) : [...ids, id];

export function ConversationFilterButton({
  filter,
  onChange,
}: {
  filter: ConversationFilter;
  onChange: (filter: ConversationFilter) => void;
}) {
  const t = useT();
  const labels = useChannelLabels();
  const count = filterCount(filter);
  return (
    <Popover>
      <PopoverTrigger asChild>
        <Button
          variant="outline"
          size={count ? "sm" : "icon-sm"}
          aria-label={t("channelsSharing.filter")}
          className="shrink-0"
        >
          <FilterLines size={14} />
          {count > 0 && (
            <Badge variant="info" size="sm">
              {count}
            </Badge>
          )}
        </Button>
      </PopoverTrigger>
      <PopoverContent align="end" className="w-72 p-0">
        <div className="flex flex-col gap-2 p-3">
          <span className="text-xs font-medium text-muted-foreground">
            {t("channelsSharing.visibility")}
          </span>
          <ToggleGroup
            type="single"
            variant="segmented"
            size="sm"
            value={filter.visibility ?? "all"}
            onValueChange={(value) =>
              onChange({
                ...filter,
                visibility:
                  value === "internal" || value === "external" ? value : null,
              })
            }
            className="w-full *:data-[slot=toggle-group-item]:flex-1"
          >
            <ToggleGroupItem value="all">
              {t("channelsSharing.filterAll")}
            </ToggleGroupItem>
            <ToggleGroupItem value="internal">
              {t("channelsSharing.internal")}
            </ToggleGroupItem>
            <ToggleGroupItem value="external">
              {t("channelsSharing.external")}
            </ToggleGroupItem>
          </ToggleGroup>
        </div>
        <div className="border-t">
          <LabelChecklist
            keys={labels.data?.keys ?? []}
            stateOf={(id) => filter.labelValueIds.includes(id)}
            onToggle={(id) =>
              onChange({
                ...filter,
                labelValueIds: toggled(filter.labelValueIds, id),
              })
            }
          />
        </div>
        {count > 0 && (
          <div className="border-t p-1">
            <Button
              variant="ghost"
              size="sm"
              className="w-full justify-start"
              onClick={() => onChange(NO_FILTER)}
            >
              {t("channelsSharing.clearFilters")}
            </Button>
          </div>
        )}
      </PopoverContent>
    </Popover>
  );
}

/** What the list is narrowed to, each piece removable where it is read. */
export function ActiveFilters({
  filter,
  onChange,
}: {
  filter: ConversationFilter;
  onChange: (filter: ConversationFilter) => void;
}) {
  const t = useT();
  const labels = useChannelLabels();
  if (filterCount(filter) === 0) return null;
  const options = labelOptions(labels.data?.keys ?? []);
  const pieces = [
    ...(filter.visibility
      ? [
          {
            id: "visibility",
            text:
              filter.visibility === "external"
                ? t("channelsSharing.external")
                : t("channelsSharing.internal"),
            without: { ...filter, visibility: null },
          },
        ]
      : []),
    ...filter.labelValueIds.map((id) => {
      const option = options.find((o) => o.value_id === id);
      return {
        id,
        text: option ? labelText(option) : id,
        without: {
          ...filter,
          labelValueIds: filter.labelValueIds.filter((x) => x !== id),
        },
      };
    }),
  ];
  return (
    <ul className="flex shrink-0 flex-wrap gap-1 px-2.5 pb-1.5">
      {pieces.map((p) => (
        <li key={p.id} className="max-w-full min-w-0">
          <Badge variant="outline" className="max-w-full pr-1">
            <span className="truncate">{p.text}</span>
            <button
              type="button"
              aria-label={t("channelsSharing.removeLabel", { label: p.text })}
              onClick={() => onChange(p.without)}
              className="focus-ring flex size-4 shrink-0 items-center justify-center rounded-full text-muted-foreground hover:bg-accent hover:text-foreground"
            >
              <XClose className="size-3" />
            </button>
          </Badge>
        </li>
      ))}
    </ul>
  );
}

/** A few at a time: each conversation is its own call. */
const PARALLEL = 4;

async function applyAll(
  changes: LabelChange[],
  run: (change: LabelChange) => Promise<unknown>,
) {
  const queue = [...changes];
  const errors: string[] = [];
  const worker = async () => {
    for (let next = queue.shift(); next; next = queue.shift()) {
      try {
        await run(next);
      } catch (error) {
        errors.push(error instanceof Error ? error.message : String(error));
      }
    }
  };
  await Promise.all(Array.from({ length: PARALLEL }, worker));
  return errors;
}

/**
 * The selection's actions. Visibility goes to every selected conversation;
 * labels are picked first (checked = on all, dash = on some) and applied
 * together. A label the channel's source keeps is left where it is.
 */
export function BulkBar({
  connectionId,
  selected,
  onDone,
}: {
  connectionId: string;
  selected: Conversation[];
  onDone: () => void;
}) {
  const t = useT();
  const { org } = useProjectContext();
  const studio = useStudioTools();
  const queryClient = useQueryClient();
  const hubLinked = useHubLinked(connectionId);
  const labels = useChannelLabels();
  const [picking, setPicking] = useState(false);
  /** Label value id → put it on all (true) or take it off all (false). */
  const [wanted, setWanted] = useState<Record<string, boolean>>({});

  const apply = useMutation({
    mutationFn: async (input: { changes: LabelChange[]; kept: number }) => {
      const errors = await applyAll(input.changes, (change) =>
        studio.call("CHANNELS_CONVERSATION_LABEL", {
          connection_id: connectionId,
          conversation_id: change.conversationId,
          add: change.add ?? [],
          remove: change.remove ?? [],
          visibility: change.visibility,
        }),
      );
      return { errors, total: input.changes.length, kept: input.kept };
    },
    onSuccess: async ({ errors, total, kept }) => {
      await Promise.all([
        invalidateConversations(queryClient, org.id, connectionId),
        queryClient.invalidateQueries({
          queryKey: KEYS.channelsConversationDetails(org.id, connectionId),
        }),
        queryClient.invalidateQueries({
          queryKey: KEYS.channelsLabels(org.id),
        }),
      ]);
      const done = total - errors.length;
      if (errors.length > 0) {
        toast.error(
          t("channelsSharing.bulkFailed", {
            failed: errors.length,
            count: total,
            error: errors[0] ?? "",
          }),
        );
      } else {
        toast.success(
          done === 1
            ? t("channelsSharing.bulkDoneOne")
            : t("channelsSharing.bulkDone", { count: done }),
        );
      }
      if (kept > 0) toast.info(t("channelsSharing.bulkKept", { count: kept }));
      setWanted({});
      setPicking(false);
      if (errors.length === 0) onDone();
    },
  });

  const carrying = (id: string) =>
    selected.filter((c) => c.labels.some((l) => l.value_id === id)).length;
  const stateOf = (id: string): boolean | "indeterminate" => {
    const want = wanted[id];
    if (want !== undefined) return want;
    const n = carrying(id);
    if (n === 0) return false;
    return n === selected.length ? true : "indeterminate";
  };
  const toggle = (id: string) => {
    const next = stateOf(id) !== true;
    const { [id]: _, ...rest } = wanted;
    const n = carrying(id);
    const asItIs = next ? n === selected.length : n === 0;
    setWanted(asItIs ? rest : { ...rest, [id]: next });
  };

  const setVisibility = (visibility: Visibility) =>
    apply.mutate({
      changes: selected
        .filter((c) => c.visibility !== visibility)
        .map((c) => ({ conversationId: c.id, visibility })),
      kept: 0,
    });

  const applyLabels = () => {
    let kept = 0;
    const changes = selected.flatMap((c) => {
      const add: string[] = [];
      const remove: string[] = [];
      for (const [id, want] of Object.entries(wanted)) {
        const has = c.labels.find((l) => l.value_id === id);
        if (want && !has) add.push(id);
        if (!want && has) {
          if (has.source === "ingest") kept += 1;
          else remove.push(id);
        }
      }
      return add.length || remove.length
        ? [{ conversationId: c.id, add, remove }]
        : [];
    });
    apply.mutate({ changes, kept });
  };

  const busy = apply.isPending;
  const none = selected.length === 0;
  const pending = Object.keys(wanted).length;

  return (
    <div className="flex shrink-0 flex-col gap-1.5 border-t bg-background p-2.5">
      <div className="flex flex-wrap items-center gap-1.5">
        <Button
          variant="outline"
          size="sm"
          disabled={none || busy || hubLinked}
          onClick={() => setVisibility("external")}
        >
          {t("channelsSharing.makeExternal")}
        </Button>
        <Button
          variant="outline"
          size="sm"
          disabled={none || busy || hubLinked}
          onClick={() => setVisibility("internal")}
        >
          {t("channelsSharing.makeInternal")}
        </Button>
        <Popover
          open={picking}
          onOpenChange={(open) => {
            setPicking(open);
            if (!open) setWanted({});
          }}
        >
          <PopoverTrigger asChild>
            <Button variant="outline" size="sm" disabled={none || busy}>
              <Tag01 size={14} />
              {t("channelsSharing.bulkLabels")}
            </Button>
          </PopoverTrigger>
          <PopoverContent align="start" side="top" className="w-64 p-0">
            <LabelChecklist
              keys={labels.data?.keys ?? []}
              stateOf={stateOf}
              onToggle={toggle}
              disabled={busy}
            />
            <div className="border-t p-2">
              <Button
                variant="brand"
                size="sm"
                className="w-full"
                disabled={pending === 0 || busy}
                onClick={applyLabels}
              >
                {t("channelsSharing.bulkApply", { count: selected.length })}
              </Button>
            </div>
          </PopoverContent>
        </Popover>
      </div>
      {hubLinked && (
        <p className="text-xs text-muted-foreground">
          {t("channelsSharing.bulkHubVisibility")}
        </p>
      )}
    </div>
  );
}
