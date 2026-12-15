import { type ReactNode, useState } from "react";
import { Button } from "@decocms/ui/components/button.tsx";
import { canonicalBlockJson } from "@decocms/shared/decofile";
import { useT } from "@/i18n/use-t.ts";
import { planNamedRuleSet } from "./named-rule-edits";
import { isoToLocalInput, windowFromInputs } from "./named-rule-picker";
import { CampaignWindowInputs } from "./named-rule-step";
import { type CampaignWindow, namedRuleKindInfo } from "./named-rules";
import type { NamedRuleChange } from "./use-apply-named-rule";

const CAMPAIGNS_BLOCK = namedRuleKindInfo("campaigns").blockKey;

/** Whether two copies of a block differ. */
const differs = (a: unknown, b: unknown) =>
  canonicalBlockJson(a ?? null) !== canonicalBlockJson(b ?? null);

/**
 * A campaign's start and end with their Save: the Calendar's open row and the
 * rule of a variant that uses the campaign. Each save is one change of the
 * `campaigns` block, in the draft.
 */
export function CampaignDatesForm({
  idPrefix,
  name,
  window: saved,
  decofile,
  pending,
  holdsCopy,
  onSave,
  notes,
  actions,
  inputsClassName,
}: {
  idPrefix: string;
  name: string;
  window: CampaignWindow;
  decofile: Record<string, unknown>;
  pending: boolean;
  /** The form keeps the copy it shows and saves on it (hosted v8). */
  holdsCopy: boolean;
  /** Writes the change; `false` when nothing was saved. */
  onSave: (change: NamedRuleChange | null) => Promise<boolean>;
  /** Shown between the dates and Save. */
  notes?: ReactNode;
  /** Beside Save, at the end. */
  actions?: ReactNode;
  inputsClassName?: string;
}) {
  const t = useT();
  const stored = {
    block: decofile[CAMPAIGNS_BLOCK],
    start: isoToLocalInput(saved.start),
    end: isoToLocalInput(saved.end),
  };
  // The copy the form shows (hosted v8): the campaigns as it was seeded
  // from them, or as its own last save left them. Its saves are built on it.
  const [shown, setShown] = useState(stored);
  const [start, setStart] = useState(stored.start);
  const [end, setEnd] = useState(stored.end);
  // Untouched, the form follows the draft (a poll brought someone else's
  // dates); a typed date stays the user's, and its save asks about theirs.
  if (
    holdsCopy &&
    start === shown.start &&
    end === shown.end &&
    differs(stored.block, shown.block)
  ) {
    setShown(stored);
    setStart(stored.start);
    setEnd(stored.end);
  }
  const window = windowFromInputs(start, end);
  const seeded = holdsCopy ? shown : stored;
  const windowChanged =
    "window" in window && (start !== seeded.start || end !== seeded.end);

  const saveWindow = () => {
    if (!("window" in window)) return;
    const change = planNamedRuleSet(decofile, "campaigns", name, window.window);
    if (!change || !holdsCopy) {
      void onSave(change);
      return;
    }
    void onSave({
      ...change,
      basis: { [CAMPAIGNS_BLOCK]: shown.block },
    }).then((ok) => {
      // Saved as typed: the next save is built on it. A reconcile that
      // ended elsewhere seeds the form again (the view's key).
      if (ok) setShown({ block: change.writes[CAMPAIGNS_BLOCK], start, end });
    });
  };

  return (
    <>
      <CampaignWindowInputs
        idPrefix={idPrefix}
        className={inputsClassName}
        start={start}
        end={end}
        onStartChange={setStart}
        onEndChange={setEnd}
      />
      {"problem" in window && (
        <p className="text-xs text-destructive">
          {t("sectionsEditor.namedRules.endBeforeStart")}
        </p>
      )}
      {notes}
      <div className="flex items-center gap-2">
        <Button
          type="button"
          size="sm"
          disabled={pending || !windowChanged}
          onClick={saveWindow}
        >
          {t("sandbox.dateCampaigns.saveDates")}
        </Button>
        {actions && <div className="ml-auto">{actions}</div>}
      </div>
    </>
  );
}
