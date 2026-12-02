import { useState } from "react";
import { Calendar, ChevronDown } from "@untitledui/icons";
import { Button } from "@decocms/ui/components/button.tsx";
import { Calendar as DayPickerCalendar } from "@decocms/ui/components/calendar.tsx";
import {
  Popover,
  PopoverContent,
  PopoverTrigger,
} from "@decocms/ui/components/popover.tsx";
import { HEAT_MAX_DAYS } from "./analytics-heatmap-model.ts";

/** A `YYYY-MM-DD` day as a local date at noon, clear of any DST edge. */
const dayDate = (day: string) => new Date(`${day}T12:00:00`);
const dayKey = (d: Date) =>
  `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;
const addDays = (d: Date, n: number) =>
  new Date(d.getFullYear(), d.getMonth(), d.getDate() + n, 12);

/** The custom period, drawn like the order monitor's day picker: two clicks
 *  pick the first and last day, at most `HEAT_MAX_DAYS` apart, none after today. */
export function HeatRangeInput({
  value,
  today,
  locale,
  label,
  open,
  onOpenChange,
  onChange,
}: {
  value: { from: string; to: string };
  /** `YYYY-MM-DD`, the last day that can be picked. */
  today: string;
  locale: string;
  label: string;
  open: boolean;
  onOpenChange: (open: boolean) => void;
  onChange: (value: { from: string; to: string }) => void;
}) {
  // The first click of a pick, until the second closes it.
  const [start, setStart] = useState<Date | null>(null);
  const from = dayDate(value.from);
  const to = dayDate(value.to);
  const fmt = (d: Date, year: boolean) =>
    d.toLocaleDateString(locale, {
      day: "numeric",
      month: "short",
      ...(year ? { year: "numeric" } : {}),
    });
  const text =
    value.from === value.to
      ? fmt(from, true)
      : `${fmt(from, from.getFullYear() !== to.getFullYear())} – ${fmt(to, true)}`;
  const span = HEAT_MAX_DAYS - 1;
  return (
    <Popover
      open={open}
      onOpenChange={(next) => {
        setStart(null);
        onOpenChange(next);
      }}
    >
      <PopoverTrigger asChild>
        <Button
          variant="outline"
          size="sm"
          aria-label={label}
          className="tnum gap-1 font-normal"
        >
          <Calendar size={14} />
          {text}
          <ChevronDown size={14} className="text-muted-foreground" />
        </Button>
      </PopoverTrigger>
      <PopoverContent align="end" className="w-auto p-0">
        <DayPickerCalendar
          mode="range"
          numberOfMonths={2}
          showOutsideDays={false}
          defaultMonth={addDays(to, -31)}
          selected={start ? { from: start, to: undefined } : { from, to }}
          disabled={[
            { after: dayDate(today) },
            ...(start
              ? [
                  { before: addDays(start, -span) },
                  { after: addDays(start, span) },
                ]
              : []),
          ]}
          onSelect={(_, day) => {
            if (!start) {
              setStart(day);
              return;
            }
            const [a, b] = day < start ? [day, start] : [start, day];
            onChange({ from: dayKey(a), to: dayKey(b) });
            setStart(null);
            onOpenChange(false);
          }}
          initialFocus
        />
      </PopoverContent>
    </Popover>
  );
}
