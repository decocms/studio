/**
 * The fields of a Jira status starter: the status an issue enters (a
 * status of the board the org's Jira integration watches, or any status
 * where `anyStatus`), and which moves into it count: from any status, an
 * earlier or a later one, or named statuses. The "When a Jira issue enters
 * a status" dialog and the channel event dialog's `issue_transitioned`
 * share them.
 */

import { useJiraBoardColumns } from "@/hooks/use-jira-integration";
import { useT } from "@/i18n/use-t.ts";
import { MultiSelect } from "@decocms/ui/components/multi-select.tsx";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@decocms/ui/components/select.tsx";
import { Skeleton } from "@decocms/ui/components/skeleton.tsx";
import type { ReactNode } from "react";

const ORIGIN_KINDS = ["any", "earlier", "later", "statuses"] as const;
type OriginKind = (typeof ORIGIN_KINDS)[number];

const isOriginKind = (value: string): value is OriginKind =>
  ORIGIN_KINDS.some((kind) => kind === value);

/** The Select value standing for "any status". */
const ANY_STATUS = "__any_status__";

export interface TransitionChoice {
  /** The status picked; null until one is (the first, or any status). */
  status: string | null;
  kind: OriginKind;
  statuses: string[];
}

export const DEFAULT_TRANSITION_CHOICE: TransitionChoice = {
  status: null,
  kind: "any",
  statuses: [],
};

type TransitionOrigin =
  | { kind: "any" | "earlier" | "later" }
  | { kind: "statuses"; statuses: string[] };

/** What a choice makes: the status (null for any) and the origin. */
interface TransitionRuleChoice {
  status: string | null;
  from: TransitionOrigin;
}

/**
 * The board's statuses and what the choice makes of them; `rule` is null
 * while it isn't complete (no status where one is needed, or no status
 * named for "specific statuses").
 */
export function useTransitionChoice(
  boardId: string | null,
  choice: TransitionChoice,
  anyStatus: boolean,
) {
  const columns = useJiraBoardColumns(boardId);
  // A Jira column is a bucket of statuses; a starter names a status.
  const options = (columns.data ?? []).flatMap((column) =>
    column.statuses.map((status) => ({ column: column.name, status })),
  );
  const status =
    choice.status ?? (anyStatus ? null : (options[0]?.status ?? null));
  const otherStatuses = options
    .map((o) => o.status)
    .filter((s) => s !== status);
  const chosen = choice.statuses.filter((s) => s !== status);
  const complete =
    (anyStatus || status !== null) &&
    (choice.kind !== "statuses" || chosen.length > 0);
  const rule: TransitionRuleChoice | null = complete
    ? {
        status,
        from:
          choice.kind === "statuses"
            ? { kind: "statuses", statuses: chosen }
            : { kind: choice.kind },
      }
    : null;
  return { columns, options, status, otherStatuses, chosen, rule };
}

export function JiraTransitionFields({
  boardId,
  choice,
  onChange,
  anyStatus,
}: {
  boardId: string | null;
  choice: TransitionChoice;
  onChange: (choice: TransitionChoice) => void;
  /** Offer "any status" as the status, the default. */
  anyStatus: boolean;
}) {
  const t = useT();
  const { columns, options, status, otherStatuses, chosen } =
    useTransitionChoice(boardId, choice, anyStatus);

  const originLabel = (k: OriginKind) =>
    k === "any"
      ? t("automations.jiraTransitionDialog.fromAny")
      : k === "earlier"
        ? t("automations.jiraTransitionDialog.fromEarlier")
        : k === "later"
          ? t("automations.jiraTransitionDialog.fromLater")
          : t("automations.jiraTransitionDialog.fromStatuses");

  let statusField: ReactNode;
  if (boardId !== null && columns.isPending) {
    statusField = <Skeleton className="h-9 w-full" />;
  } else if (!anyStatus && (columns.isError || options.length === 0)) {
    statusField = (
      <p className="text-xs text-muted-foreground">
        {t("automations.jiraTransitionDialog.noStatuses")}
      </p>
    );
  } else {
    statusField = (
      <Select
        value={status ?? ANY_STATUS}
        onValueChange={(v) =>
          onChange({ ...choice, status: v === ANY_STATUS ? null : v })
        }
      >
        <SelectTrigger className="w-full">
          <SelectValue />
        </SelectTrigger>
        <SelectContent>
          {anyStatus && (
            <SelectItem value={ANY_STATUS}>
              {t("automations.jiraTransitionDialog.anyStatus")}
            </SelectItem>
          )}
          {options.map((o) => (
            <SelectItem key={o.status} value={o.status}>
              {o.status}
              {o.column !== o.status && (
                <span className="text-muted-foreground">{o.column}</span>
              )}
            </SelectItem>
          ))}
        </SelectContent>
      </Select>
    );
  }

  return (
    <>
      <div className="flex flex-col gap-1.5">
        <span className="text-xs font-semibold text-muted-foreground">
          {t("automations.jiraTransitionDialog.status")}
        </span>
        {statusField}
      </div>

      <div className="flex flex-col gap-1.5">
        <span className="text-xs font-semibold text-muted-foreground">
          {t("automations.jiraTransitionDialog.origin")}
        </span>
        <Select
          value={choice.kind}
          onValueChange={(v) => {
            if (isOriginKind(v)) onChange({ ...choice, kind: v });
          }}
        >
          <SelectTrigger className="w-full">
            <SelectValue />
          </SelectTrigger>
          <SelectContent>
            {ORIGIN_KINDS.map((k) => (
              <SelectItem key={k} value={k}>
                {originLabel(k)}
              </SelectItem>
            ))}
          </SelectContent>
        </Select>
        {choice.kind === "statuses" && (
          <MultiSelect
            key={status ?? ANY_STATUS}
            options={otherStatuses.map((s) => ({ label: s, value: s }))}
            defaultValue={chosen}
            onValueChange={(statuses) => onChange({ ...choice, statuses })}
            placeholder={t(
              "automations.jiraTransitionDialog.statusesPlaceholder",
            )}
            // Inside a modal dialog, a non-modal popover can't be clicked.
            modalPopover
            className="max-w-none"
          />
        )}
      </div>
    </>
  );
}
