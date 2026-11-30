import { useState } from "react";
import { XClose } from "@untitledui/icons";
import { Button } from "@decocms/ui/components/button.tsx";
import { Input } from "@decocms/ui/components/input.tsx";
import { Spinner } from "@decocms/ui/components/spinner.tsx";
import { useT } from "@/i18n/use-t.ts";
import { MAX_GOAL_LENGTH, MAX_GOALS, normalizeGoals } from "./experiment-goals";

function sameGoals(a: readonly string[], b: readonly string[]): boolean {
  return a.length === b.length && a.every((g, i) => g === b[i]);
}

/**
 * Edits an experiment's goals as a draft saved in one go, so two quick edits
 * never race each other's write. Remount it (`key`) when the saved goals change.
 */
export function ExperimentGoalsEditor({
  goals,
  saving,
  onSave,
}: {
  goals: readonly string[];
  saving: boolean;
  onSave: (goals: string[]) => void;
}) {
  const t = useT();
  const [draft, setDraft] = useState(() => normalizeGoals(goals));
  const full = draft.length >= MAX_GOALS;

  return (
    <div className="flex flex-col gap-2">
      <p className="text-xs text-muted-foreground">
        {t("experiments.goals.hint")}
      </p>
      {draft.length > 0 && (
        <ul className="flex flex-wrap gap-1">
          {draft.map((goal, i) => (
            <li
              key={goal}
              className="flex items-center gap-1 rounded bg-muted py-0.5 pl-1.5 pr-0.5 font-mono text-2xs text-muted-foreground"
            >
              {goal}
              {i === 0 && (
                <span className="font-sans text-foreground">
                  {t("experiments.goals.primary")}
                </span>
              )}
              <button
                type="button"
                className="rounded p-0.5 hover:bg-background hover:text-foreground"
                aria-label={t("experiments.goals.remove", { goal })}
                onClick={() => setDraft(draft.filter((g) => g !== goal))}
              >
                <XClose size={12} />
              </button>
            </li>
          ))}
        </ul>
      )}
      <form
        className="flex flex-wrap items-center gap-2"
        onSubmit={(e) => {
          e.preventDefault();
          const form = e.currentTarget;
          const goal = new FormData(form).get("goal");
          if (typeof goal === "string") {
            setDraft(normalizeGoals([...draft, goal]));
          }
          form.reset();
        }}
      >
        <Input
          name="goal"
          className="h-8 w-56 font-mono text-xs"
          maxLength={MAX_GOAL_LENGTH}
          disabled={full}
          aria-label={t("experiments.goals.input")}
          placeholder={t("experiments.goals.placeholder")}
        />
        <Button type="submit" variant="outline" size="sm" disabled={full}>
          {t("experiments.goals.add")}
        </Button>
        <Button
          type="button"
          size="sm"
          disabled={saving || sameGoals(draft, goals)}
          onClick={() => onSave(draft)}
        >
          {saving && <Spinner size="xs" />}
          {t("experiments.goals.save")}
        </Button>
      </form>
    </div>
  );
}
