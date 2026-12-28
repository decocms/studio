import { useState, type ReactNode } from "react";
import { AlertCircle, Calendar as CalendarIcon } from "@untitledui/icons";
import { Button } from "@decocms/ui/components/button.tsx";
import { Calendar } from "@decocms/ui/components/calendar.tsx";
import { Input } from "@decocms/ui/components/input.tsx";
import { Label } from "@decocms/ui/components/label.tsx";
import {
  Popover,
  PopoverContent,
  PopoverTrigger,
} from "@decocms/ui/components/popover.tsx";
import { useT } from "@/i18n/use-t.ts";
import {
  formatPostDay,
  localDay,
  maskPostDayInput,
  parsePostDay,
  toPostDay,
} from "./post-dates";

/**
 * A post date typed as DD/MM/YYYY or picked on a calendar, and stored as the
 * bare day "YYYY-MM-DD" (see `post-dates.ts`). The text is committed when it
 * is a whole real day or empty, so a half-typed date never autosaves.
 */
export function PostDateField({
  id,
  label,
  value,
  onChange,
  error,
  footer,
}: {
  id: string;
  label: string;
  value: unknown;
  onChange: (day: string) => void;
  error?: string | null;
  footer?: ReactNode;
}) {
  const t = useT();
  const [open, setOpen] = useState(false);
  const shown = formatPostDay(value);
  const [text, setText] = useState(shown);
  const [seen, setSeen] = useState(shown);
  // Re-seed on a change from outside the field (calendar, "today", another session).
  if (seen !== shown) {
    setSeen(shown);
    setText(shown);
  }
  const typedInvalid = text !== "" && text.length === 10 && !parsePostDay(text);

  const commit = (next: string) => {
    setText(next);
    if (next === "") {
      if (str(value) !== "") onChange("");
      return;
    }
    const day = parsePostDay(next);
    if (day && day !== value) onChange(day);
  };

  const day = toPostDay(value);
  const selected = day
    ? new Date(+day.slice(0, 4), +day.slice(5, 7) - 1, +day.slice(8, 10))
    : undefined;
  const message =
    error ?? (typedInvalid ? t("sandbox.postEditor.dateInvalid") : null);

  return (
    <div className="space-y-2">
      <Label htmlFor={id}>{label}</Label>
      <div className="flex gap-1">
        <Input
          id={id}
          inputMode="numeric"
          placeholder={t("sandbox.postEditor.datePlaceholder")}
          value={text}
          onChange={(e) => commit(maskPostDayInput(e.target.value))}
          // A partial or impossible date reverts to the stored one.
          onBlur={() => setText(shown)}
          aria-invalid={message ? true : undefined}
          className="h-10 flex-1"
        />
        <Popover open={open} onOpenChange={setOpen}>
          <PopoverTrigger asChild>
            <Button
              type="button"
              variant="outline"
              size="icon"
              className="h-10 w-10 shrink-0"
              aria-label={t("sectionsEditor.stringField.openCalendar")}
            >
              <CalendarIcon className="h-4 w-4" />
            </Button>
          </PopoverTrigger>
          <PopoverContent
            className="w-auto p-0"
            align="end"
            onCloseAutoFocus={(e) => e.preventDefault()}
          >
            <Calendar
              mode="single"
              selected={selected}
              defaultMonth={selected}
              onSelect={(next) => {
                if (!next) return;
                onChange(localDay(next));
                setOpen(false);
              }}
              initialFocus
            />
          </PopoverContent>
        </Popover>
      </div>
      {message && (
        <p className="flex items-start gap-1.5 text-xs text-destructive">
          <AlertCircle size={14} className="mt-px shrink-0" />
          {message}
        </p>
      )}
      {footer}
    </div>
  );
}

const str = (v: unknown) => (typeof v === "string" ? v : "");
