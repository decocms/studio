/**
 * What a linked connection ingests: its worker's picker of conversations,
 * ticked or not, run through CHANNELS_ACTION_LIST / CHANNELS_ACTION_CALL as
 * the caller. Changes stay a draft until saved, and saving sends the whole
 * ticked set, so what is unticked stops being ingested.
 */
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import {
  AlertCircle,
  AlertTriangle,
  ChevronDown,
  Globe01,
  Lock01,
  RefreshCw01,
} from "@untitledui/icons";
import { useState } from "react";
import { Alert, AlertDescription } from "@decocms/ui/components/alert.tsx";
import { Badge } from "@decocms/ui/components/badge.tsx";
import { Button } from "@decocms/ui/components/button.tsx";
import { Checkbox } from "@decocms/ui/components/checkbox.tsx";
import {
  Collapsible,
  CollapsibleContent,
  CollapsibleTrigger,
} from "@decocms/ui/components/collapsible.tsx";
import { SearchInput } from "@decocms/ui/components/search-input.tsx";
import { Skeleton } from "@decocms/ui/components/skeleton.tsx";
import { toast } from "@decocms/ui/components/sonner.tsx";
import {
  ToggleGroup,
  ToggleGroupItem,
} from "@decocms/ui/components/toggle-group.tsx";
import { cn } from "@decocms/ui/lib/utils.ts";
import { usePreferences } from "@/hooks/use-preferences.ts";
import type { TranslationKey } from "@/i18n/use-t.ts";
import { useT } from "@/i18n/use-t.ts";
import { channelName } from "@/lib/channel-accounts";
import { formatRelativeTime } from "@/lib/format-time";
import { KEYS } from "@/lib/query-keys";
import { useStudioTools } from "@/lib/studio-tools";
import { useProjectContext } from "@/sdk";
import type { Connection } from "./connection-dialogs.tsx";
import {
  autoTickOf,
  changeSummary,
  type Picker,
  type PickerAccess,
  pickerAccess,
  type PickerRow,
  pickerOf,
  PRIVATE_KINDS,
  type RowKind,
  tickedIds,
} from "./ingest-picker.ts";

/** Rows drawn at first; a long picker shows more on request. */
const PAGE = 200;

type Show = "all" | "ticked" | "external";

const KIND_LABEL: Record<RowKind, TranslationKey> = {
  space: "channelsIngest.kind.space",
  channel: "channelsIngest.kind.channel",
  private: "channelsIngest.kind.private",
  group: "channelsIngest.kind.group",
  meeting: "channelsIngest.kind.meeting",
  dm: "channelsIngest.kind.dm",
  voice: "channelsIngest.kind.voice",
  announcement: "channelsIngest.kind.announcement",
  forum: "channelsIngest.kind.forum",
};

const KINDS_LABEL: Record<RowKind, TranslationKey> = {
  space: "channelsIngest.kinds.space",
  channel: "channelsIngest.kinds.channel",
  private: "channelsIngest.kinds.private",
  group: "channelsIngest.kinds.group",
  meeting: "channelsIngest.kinds.meeting",
  dm: "channelsIngest.kinds.dm",
  voice: "channelsIngest.kinds.voice",
  announcement: "channelsIngest.kinds.announcement",
  forum: "channelsIngest.kinds.forum",
};

/**
 * The panel for a connection linked to the channels hub, for someone with
 * `channels:manage`; the caller checks both. Nothing shows when its worker
 * offers no picker. On a person's own account only the person who connected
 * it changes the picker; anyone else sees it read-only.
 */
export function IngestPanel({ connection }: { connection: Connection }) {
  const t = useT();
  const { org } = useProjectContext();
  const studio = useStudioTools();
  const actions = useQuery({
    queryKey: KEYS.channelsActions(org.id, connection.id),
    queryFn: () =>
      studio.call("CHANNELS_ACTION_LIST", { connection_id: connection.id }),
    staleTime: 5 * 60_000,
  });

  if (actions.isPending) {
    return (
      <Frame>
        <Skeleton className="h-9 w-full" />
        <Skeleton className="h-40 w-full" />
      </Frame>
    );
  }
  if (actions.isError) {
    return (
      <Frame>
        <LoadError
          message={actions.error.message}
          onRetry={() => void actions.refetch()}
          retry={t("channels.retry")}
        />
      </Frame>
    );
  }
  const picker = pickerOf(
    connection.source,
    actions.data.actions
      .filter((a) => a.scope === "channels:manage")
      .map((a) => a.name),
  );
  if (!picker) return null;
  return (
    <PickerPanel
      connection={connection}
      picker={picker}
      access={pickerAccess(picker, actions.data.actions, actions.data.owner)}
    />
  );
}

function Frame({
  children,
  actions,
  copy,
}: {
  children: React.ReactNode;
  actions?: React.ReactNode;
  copy?: Picker["copy"];
}) {
  const t = useT();
  return (
    <section
      aria-labelledby="channels-ingest-title"
      className="flex flex-col gap-3"
    >
      <div className="flex items-start gap-3">
        <div className="min-w-0 flex-1">
          <h3
            id="channels-ingest-title"
            className="text-sm font-medium text-foreground"
          >
            {t(copy?.title ?? "channelsIngest.title")}
          </h3>
          <p className="text-sm text-muted-foreground">
            {t(copy?.description ?? "channelsIngest.description")}
          </p>
        </div>
        {actions}
      </div>
      {children}
    </section>
  );
}

function LoadError({
  message,
  retry,
  onRetry,
}: {
  message: string;
  retry: string;
  onRetry: () => void;
}) {
  return (
    <Alert variant="destructive">
      <AlertCircle />
      <AlertDescription className="flex flex-wrap items-center gap-x-2 break-words">
        <span>{message}</span>
        <button
          type="button"
          className="underline underline-offset-2"
          onClick={onRetry}
        >
          {retry}
        </button>
      </AlertDescription>
    </Alert>
  );
}

function PickerPanel({
  connection,
  picker,
  access,
}: {
  connection: Connection;
  picker: Picker;
  access: PickerAccess;
}) {
  const locked = access.kind === "locked";
  const t = useT();
  const { org } = useProjectContext();
  const studio = useStudioTools();
  const queryClient = useQueryClient();
  const [{ language }] = usePreferences();
  const key = KEYS.channelsPicker(org.id, connection.id);
  const run = (tool: string, args: Record<string, unknown>) =>
    studio.call("CHANNELS_ACTION_CALL", {
      connection_id: connection.id,
      tool,
      arguments: args,
    });
  const listed = async (refresh: boolean) => {
    const { result } = await run(
      picker.list,
      refresh && picker.refreshable ? { refresh: true } : {},
    );
    const rows = picker.rows(result);
    if (!rows) throw new Error(t("channelsIngest.unreadable"));
    return rows;
  };

  const list = useQuery({ queryKey: key, queryFn: () => listed(false) });
  const refresh = useMutation({
    mutationFn: () => listed(true),
    onSuccess: (rows) => queryClient.setQueryData(key, rows),
    onError: (error: Error) => toast.error(error.message),
  });

  // The draft: a row's tick as changed here, over what the worker says.
  const [changes, setChanges] = useState<Record<string, boolean>>({});
  const [search, setSearch] = useState("");
  const [show, setShow] = useState<Show>("all");
  const [limit, setLimit] = useState(PAGE);

  const rows = list.data ?? [];
  const tickedOf = (r: PickerRow) => changes[r.id] ?? r.ticked;
  const needle = search.trim().toLocaleLowerCase();
  const shown = rows.filter(
    (r) =>
      (!needle || r.name.toLocaleLowerCase().includes(needle)) &&
      (show !== "ticked" || tickedOf(r)) &&
      (show !== "external" || (r.externalMembers ?? 0) > 0),
  );
  const { added, removed } = changeSummary(rows, changes);
  const dirty = added + removed > 0;
  const ticked = tickedIds(rows, changes).length;
  const shownTicked = shown.filter(tickedOf).length;
  const addsPrivate = rows.some(
    (r) =>
      r.kind !== null &&
      PRIVATE_KINDS.has(r.kind) &&
      changes[r.id] === true &&
      !r.ticked,
  );
  const hasPrivate = rows.some((r) => r.kind && PRIVATE_KINDS.has(r.kind));

  const setTick = (ids: string[], value: boolean) => {
    const next = { ...changes };
    for (const id of ids) {
      const row = rows.find((r) => r.id === id);
      if (row && row.ticked === value) delete next[id];
      else next[id] = value;
    }
    setChanges(next);
  };

  const save = useMutation({
    mutationFn: (ids: string[]) => run(picker.save, picker.saveArguments(ids)),
    onSuccess: async ({ result }, ids) => {
      toast.success(t("channelsIngest.saved", { count: ids.length }));
      const backfills = picker.backfills?.(result) ?? 0;
      if (backfills > 0) {
        toast.info(
          backfills === 1
            ? t("channelsIngest.backfillStartedOne")
            : t("channelsIngest.backfillStarted", { count: backfills }),
        );
      }
      // Show the saved set at once; the refetch below confirms it.
      const saved = new Set(ids);
      queryClient.setQueryData(
        key,
        rows.map((r) => ({ ...r, ticked: saved.has(r.id) })),
      );
      setChanges({});
      await Promise.all([
        queryClient.invalidateQueries({ queryKey: key }),
        queryClient.invalidateQueries({
          queryKey: KEYS.channelsConnection(org.id, connection.id),
        }),
        // A native source makes the picked rows its conversations at once.
        queryClient.invalidateQueries({
          queryKey: KEYS.channelsConversationLists(org.id, connection.id),
        }),
      ]);
    },
    onError: (error: Error) => toast.error(error.message),
  });

  return (
    <Frame
      copy={picker.copy}
      actions={
        <Button
          variant="outline"
          size="sm"
          className="shrink-0"
          disabled={list.isPending || refresh.isPending}
          title={t("channelsIngest.refreshHint", {
            channel: channelName(connection.source),
          })}
          onClick={() =>
            picker.refreshable ? refresh.mutate() : void list.refetch()
          }
        >
          <RefreshCw01
            size={14}
            className={cn(
              (refresh.isPending || (list.isFetching && !list.isPending)) &&
                "animate-spin motion-reduce:animate-none",
            )}
          />
          {refresh.isPending
            ? t("channelsIngest.refreshing")
            : t("channelsIngest.refresh")}
        </Button>
      }
    >
      {access.kind === "locked" ? (
        <Alert variant="info">
          <Lock01 />
          <AlertDescription>
            {access.owner
              ? t("channelsIngest.owner.locked", { name: access.owner })
              : t("channelsIngest.owner.unknown")}
          </AlertDescription>
        </Alert>
      ) : access.kind === "owner" ? (
        <p className="flex items-center gap-1.5 text-xs text-muted-foreground">
          <Lock01 size={14} className="shrink-0" />
          {t("channelsIngest.owner.you")}
        </p>
      ) : null}

      {list.isPending ? (
        <div className="space-y-2 rounded-xl border p-3">
          {["a", "b", "c", "d"].map((k, i) => (
            <div key={k} className="flex items-center gap-3">
              <Skeleton className="size-4 shrink-0 rounded" />
              <Skeleton
                className="h-3.5"
                style={{ width: `${[50, 35, 62, 44][i]}%` }}
              />
            </div>
          ))}
        </div>
      ) : list.isError ? (
        <LoadError
          message={list.error.message}
          retry={t("channels.retry")}
          onRetry={() => void list.refetch()}
        />
      ) : rows.length === 0 ? (
        <p className="rounded-xl border px-4 py-8 text-center text-sm text-muted-foreground">
          {t(
            picker.copy?.empty ??
              (picker.source === "slack"
                ? "channelsIngest.emptySlack"
                : "channelsIngest.empty"),
          )}
        </p>
      ) : (
        <div className="flex flex-col rounded-xl border">
          <div className="flex flex-wrap items-center gap-2 border-b p-2.5">
            <SearchInput
              value={search}
              onChange={(value) => {
                setSearch(value);
                setLimit(PAGE);
              }}
              placeholder={t(picker.copy?.search ?? "channelsIngest.search")}
              className="min-w-40 flex-1"
            />
            <ToggleGroup
              type="single"
              variant="segmented"
              size="sm"
              value={show}
              onValueChange={(value) => {
                if (
                  value === "all" ||
                  value === "ticked" ||
                  value === "external"
                ) {
                  setShow(value);
                  setLimit(PAGE);
                }
              }}
            >
              <ToggleGroupItem value="all">
                {t("channelsIngest.show.all")}
              </ToggleGroupItem>
              <ToggleGroupItem value="ticked">
                {t("channelsIngest.show.ticked")}
              </ToggleGroupItem>
              {picker.external && (
                <ToggleGroupItem value="external">
                  {t("channelsIngest.show.external")}
                </ToggleGroupItem>
              )}
            </ToggleGroup>
          </div>
          <div className="flex items-center gap-2.5 border-b px-3 py-2">
            <Checkbox
              aria-label={t("channelsIngest.tickShown")}
              disabled={shown.length === 0 || save.isPending || locked}
              checked={
                shown.length > 0 && shownTicked === shown.length
                  ? true
                  : shownTicked > 0
                    ? "indeterminate"
                    : false
              }
              onCheckedChange={(checked) =>
                setTick(
                  shown.map((r) => r.id),
                  checked === true,
                )
              }
            />
            <span className="text-xs text-muted-foreground">
              {t("channelsIngest.tickedCount", {
                ticked: ticked.toLocaleString(language),
                total: rows.length.toLocaleString(language),
              })}
            </span>
          </div>
          <ul className="max-h-[26rem] overflow-y-auto">
            {shown.length === 0 ? (
              <li className="px-4 py-6 text-center text-sm text-muted-foreground">
                {t("channelsIngest.noMatch")}
              </li>
            ) : (
              shown
                .slice(0, limit)
                .map((r) => (
                  <PickerItem
                    key={r.id}
                    row={r}
                    ticked={tickedOf(r)}
                    changed={changes[r.id] !== undefined}
                    disabled={save.isPending || locked}
                    language={language}
                    onToggle={(value) => setTick([r.id], value)}
                  />
                ))
            )}
            {shown.length > limit && (
              <li className="flex justify-center py-2">
                <Button
                  variant="ghost"
                  size="sm"
                  onClick={() => setLimit(limit + PAGE)}
                >
                  {t("channelsIngest.showMore", {
                    count: (shown.length - limit).toLocaleString(language),
                  })}
                </Button>
              </li>
            )}
          </ul>
          {dirty && !locked && (
            <div className="flex flex-col gap-2 border-t bg-muted/40 p-3">
              <div className="flex flex-wrap items-center gap-2">
                <span className="min-w-0 flex-1 text-sm text-foreground">
                  {t("channelsIngest.pending", { added, removed })}
                </span>
                <Button
                  variant="ghost"
                  size="sm"
                  disabled={save.isPending}
                  onClick={() => setChanges({})}
                >
                  {t("channelsIngest.discard")}
                </Button>
                <Button
                  size="sm"
                  disabled={save.isPending}
                  onClick={() => save.mutate(tickedIds(rows, changes))}
                >
                  {save.isPending
                    ? t("channelsIngest.saving")
                    : t("channelsIngest.save")}
                </Button>
              </div>
              {removed > 0 && (
                <p className="flex items-start gap-1.5 text-xs text-warning">
                  <AlertTriangle size={14} className="mt-px shrink-0" />
                  {t("channelsIngest.stopWarning")}
                </p>
              )}
            </div>
          )}
        </div>
      )}

      {hasPrivate &&
        (addsPrivate ? (
          <Alert variant="warning">
            <AlertTriangle />
            <AlertDescription>
              {t("channelsIngest.privateNote")}
            </AlertDescription>
          </Alert>
        ) : (
          <p className="text-xs text-muted-foreground">
            {t("channelsIngest.privateNote")}
          </p>
        ))}

      {/* Studio can't read the setting, so there is nothing to show read-only. */}
      {picker.autoTick && !locked && (
        <AutoTick picker={picker} types={picker.autoTick} run={run} />
      )}
    </Frame>
  );
}

function PickerItem({
  row,
  ticked,
  changed,
  disabled,
  language,
  onToggle,
}: {
  row: PickerRow;
  ticked: boolean;
  changed: boolean;
  disabled: boolean;
  language: string;
  onToggle: (ticked: boolean) => void;
}) {
  const t = useT();
  const id = `ingest-row-${row.id}`;
  const meta = [
    row.kind ? t(KIND_LABEL[row.kind]) : null,
    row.place,
    row.members !== null && row.members > 0
      ? t("channelsIngest.members", {
          count: row.members.toLocaleString(language),
        })
      : null,
    row.lastActiveAt
      ? t("channelsIngest.lastActive", {
          time: formatRelativeTime(new Date(row.lastActiveAt), language),
        })
      : null,
  ].filter((part): part is string => !!part);
  return (
    <li
      className={cn(
        "flex items-center gap-2.5 border-b px-3 py-2 last:border-b-0",
        changed && "bg-accent/40",
      )}
    >
      <Checkbox
        id={id}
        checked={ticked}
        disabled={disabled}
        onCheckedChange={(checked) => onToggle(checked === true)}
      />
      {/* Narrow, the badges wrap under the name instead of squeezing it. */}
      <div className="flex min-w-0 flex-1 flex-wrap items-center gap-x-3 gap-y-1">
        <label htmlFor={id} className="min-w-0 flex-1 basis-56 cursor-pointer">
          <span className="block truncate text-sm text-foreground">
            {row.name}
          </span>
          {meta.length > 0 && (
            <span className="text-meta block truncate">{meta.join(" · ")}</span>
          )}
        </label>
        <span className="flex min-w-0 flex-wrap gap-1">
          {row.indexedElsewhere && (
            <Badge variant="muted" size="sm">
              {t("channelsIngest.indexedElsewhere")}
            </Badge>
          )}
          {row.externalMembers !== null && row.externalMembers > 0 && (
            <Badge variant="info" size="sm">
              <Globe01 />
              {t("channelsIngest.external", {
                count: row.externalMembers.toLocaleString(language),
              })}
            </Badge>
          )}
          {!row.readable && (
            <Badge variant="warning" size="sm">
              {t("channelsIngest.noHistory")}
            </Badge>
          )}
        </span>
      </div>
    </li>
  );
}

/**
 * Which kinds of new conversations the account ticks by itself. The worker
 * keeps the setting but Studio has no read of it, so this only replaces it,
 * and says what it became.
 */
function AutoTick({
  picker,
  types,
  run,
}: {
  picker: Picker;
  types: NonNullable<Picker["autoTick"]>;
  run: (
    tool: string,
    args: Record<string, unknown>,
  ) => Promise<{ result: unknown }>;
}) {
  const t = useT();
  const [draft, setDraft] = useState<string[]>([]);
  const [applied, setApplied] = useState<string[] | null>(null);
  const apply = useMutation({
    mutationFn: async () => {
      const { result } = await run("set_auto_tick", { types: draft });
      const now = autoTickOf(result);
      if (!now) throw new Error(t("channelsIngest.unreadable"));
      return now;
    },
    onSuccess: (now) => {
      setApplied(now);
      toast.success(t("channelsIngest.autoTick.done"));
    },
    onError: (error: Error) => toast.error(error.message),
  });
  const nameOf = (value: string) => {
    const type = types.find((x) => x.value === value);
    return type ? t(KINDS_LABEL[type.kind]) : value;
  };

  return (
    <Collapsible className="rounded-xl border">
      <CollapsibleTrigger className="focus-ring group flex w-full items-center gap-2 rounded-xl px-4 py-3 text-left">
        <span className="min-w-0 flex-1 text-sm font-medium text-foreground">
          {t("channelsIngest.autoTick.title")}
        </span>
        <ChevronDown
          size={16}
          className="shrink-0 text-muted-foreground transition-transform group-data-[state=open]:rotate-180"
        />
      </CollapsibleTrigger>
      <CollapsibleContent>
        <div className="flex flex-col gap-3 border-t px-4 py-3">
          <p className="text-sm text-muted-foreground">
            {t("channelsIngest.autoTick.description")}
          </p>
          <div className="flex flex-wrap gap-x-5 gap-y-2">
            {types.map((type) => {
              const id = `ingest-auto-${picker.source}-${type.value}`;
              return (
                <div key={type.value} className="flex items-center gap-2">
                  <Checkbox
                    id={id}
                    checked={draft.includes(type.value)}
                    onCheckedChange={(checked) =>
                      setDraft(
                        checked === true
                          ? [...draft, type.value]
                          : draft.filter((v) => v !== type.value),
                      )
                    }
                  />
                  <label htmlFor={id} className="text-sm text-foreground">
                    {t(KINDS_LABEL[type.kind])}
                  </label>
                </div>
              );
            })}
          </div>
          <div className="flex flex-wrap items-center gap-3">
            <Button
              size="sm"
              variant="outline"
              disabled={apply.isPending}
              onClick={() => apply.mutate()}
            >
              {t("channelsIngest.autoTick.apply")}
            </Button>
            {applied && (
              <span className="text-xs text-muted-foreground">
                {applied.length > 0
                  ? t("channelsIngest.autoTick.now", {
                      kinds: applied.map(nameOf).join(", "),
                    })
                  : t("channelsIngest.autoTick.nowNone")}
              </span>
            )}
          </div>
        </div>
      </CollapsibleContent>
    </Collapsible>
  );
}
