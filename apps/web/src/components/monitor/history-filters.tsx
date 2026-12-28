/**
 * The history's filters: place, kind, level and a day range. Inline from
 * `sm`; on a phone one button opens them all in a drawer.
 */

import { useState } from "react";
import { Calendar, ChevronDown, FilterLines } from "@untitledui/icons";
import { Button } from "@decocms/ui/components/button.tsx";
import { Calendar as DayPickerCalendar } from "@decocms/ui/components/calendar.tsx";
import {
  Drawer,
  DrawerContent,
  DrawerFooter,
  DrawerHeader,
  DrawerTitle,
} from "@decocms/ui/components/drawer.tsx";
import {
  Popover,
  PopoverContent,
  PopoverTrigger,
} from "@decocms/ui/components/popover.tsx";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@decocms/ui/components/select.tsx";
import { cn } from "@decocms/ui/lib/utils.ts";
import { useDateFnsLocale } from "@/hooks/use-date-fns-locale.ts";
import { useT } from "@/i18n/use-t.ts";
import {
  ALL,
  activeFilters,
  type DayRange,
  type HistoryFilter,
  NO_FILTER,
  withChosen,
} from "./history-filter";
import { localDay } from "./parts";

/** A `YYYY-MM-DD` day as a local date at noon, clear of any DST edge. */
const dayDate = (day: string) => new Date(`${day}T12:00:00`);

function rangeText(range: DayRange, language: string) {
  const from = dayDate(range.from);
  const to = dayDate(range.to);
  const fmt = (d: Date, year: boolean) =>
    d.toLocaleDateString(language, {
      day: "numeric",
      month: "short",
      ...(year ? { year: "numeric" } : {}),
    });
  return range.from === range.to
    ? fmt(from, true)
    : `${fmt(from, from.getFullYear() !== to.getFullYear())} – ${fmt(to, true)}`;
}

/** Two clicks pick the first and last day; none after today. */
function RangeCalendar({
  value,
  months,
  onPick,
}: {
  value: DayRange | null;
  months: number;
  onPick: (range: DayRange) => void;
}) {
  // The first click of a pick, until the second closes it.
  const [start, setStart] = useState<Date | null>(null);
  const [today] = useState(() => new Date());
  const locale = useDateFnsLocale();
  const t = useT();
  const selected = start
    ? { from: start, to: undefined }
    : value
      ? { from: dayDate(value.from), to: dayDate(value.to) }
      : undefined;
  const last = value ? dayDate(value.to) : today;
  return (
    <DayPickerCalendar
      mode="range"
      locale={locale}
      labels={{
        labelPrevious: () => t("monitor.alerts.filter.prevMonth"),
        labelNext: () => t("monitor.alerts.filter.nextMonth"),
      }}
      numberOfMonths={months}
      showOutsideDays={false}
      defaultMonth={
        months > 1 ? new Date(last.getFullYear(), last.getMonth() - 1) : last
      }
      selected={selected}
      disabled={{ after: today }}
      onSelect={(_, day) => {
        if (!start) {
          setStart(day);
          return;
        }
        const [a, b] = day < start ? [day, start] : [start, day];
        setStart(null);
        onPick({ from: localDay(a), to: localDay(b) });
      }}
    />
  );
}

function Field({
  label,
  children,
}: {
  label: string;
  children: React.ReactNode;
}) {
  return (
    <div className="flex flex-col gap-1.5">
      <span className="text-meta">{label}</span>
      {children}
    </div>
  );
}

export function HistoryFilters({
  value,
  onChange,
  placeOptions,
  kindOptions,
  kindLabel,
  language,
}: {
  value: HistoryFilter;
  onChange: (next: HistoryFilter) => void;
  placeOptions: string[];
  kindOptions: string[];
  kindLabel: (rule: string) => string;
  language: string;
}) {
  const t = useT();
  const [dateOpen, setDateOpen] = useState(false);
  const [drawer, setDrawer] = useState(false);
  const set = (part: Partial<HistoryFilter>) => onChange({ ...value, ...part });
  const count = activeFilters(value);
  const places = withChosen(placeOptions, value.place);
  const kinds = withChosen(kindOptions, value.kind);

  // Inline they match the Monitor's other filters (pills); in the drawer
  // they stack as form fields.
  const selects = (wide: boolean) => {
    const trigger = wide ? "w-full" : "w-44";
    const variant = wide ? "outline" : "pill";
    return (
      <>
        {places.length > 1 && (
          <Select value={value.place} onValueChange={(place) => set({ place })}>
            <SelectTrigger
              variant={variant}
              size="sm"
              aria-label={t("monitor.alerts.filter.place")}
              className={trigger}
            >
              <SelectValue />
            </SelectTrigger>
            <SelectContent>
              <SelectItem value={ALL}>
                {t("monitor.alerts.filter.allPlaces")}
              </SelectItem>
              {places.map((p) => (
                <SelectItem key={p} value={p}>
                  {p}
                </SelectItem>
              ))}
            </SelectContent>
          </Select>
        )}
        {kinds.length > 1 && (
          <Select value={value.kind} onValueChange={(kind) => set({ kind })}>
            <SelectTrigger
              variant={variant}
              size="sm"
              aria-label={t("monitor.alerts.filter.kind")}
              className={trigger}
            >
              <SelectValue />
            </SelectTrigger>
            <SelectContent>
              <SelectItem value={ALL}>
                {t("monitor.alerts.filter.allKinds")}
              </SelectItem>
              {kinds.map((k) => (
                <SelectItem key={k} value={k}>
                  {kindLabel(k)}
                </SelectItem>
              ))}
            </SelectContent>
          </Select>
        )}
        <Select
          value={value.severity}
          onValueChange={(severity) => {
            if (
              severity === ALL ||
              severity === "critical" ||
              severity === "warning"
            ) {
              set({ severity });
            }
          }}
        >
          <SelectTrigger
            variant={variant}
            size="sm"
            aria-label={t("monitor.alerts.filter.level")}
            className={cn(wide ? "w-full" : "w-36")}
          >
            <SelectValue />
          </SelectTrigger>
          <SelectContent>
            <SelectItem value={ALL}>
              {t("monitor.alerts.filter.allLevels")}
            </SelectItem>
            <SelectItem value="critical">
              {t("monitor.alerts.severity.critical")}
            </SelectItem>
            <SelectItem value="warning">
              {t("monitor.alerts.severity.warning")}
            </SelectItem>
          </SelectContent>
        </Select>
      </>
    );
  };

  return (
    <>
      {/* From sm: every filter inline. */}
      <div className="hidden flex-wrap items-center gap-2 sm:flex">
        {selects(false)}
        <Popover open={dateOpen} onOpenChange={setDateOpen}>
          <PopoverTrigger asChild>
            <Button
              variant="outline"
              aria-label={t("monitor.alerts.filter.date")}
              className="tnum gap-1 font-normal"
            >
              <Calendar size={14} />
              {value.range
                ? rangeText(value.range, language)
                : t("monitor.alerts.filter.anyDate")}
              <ChevronDown size={14} className="text-muted-foreground" />
            </Button>
          </PopoverTrigger>
          <PopoverContent align="end" className="w-auto p-0">
            <RangeCalendar
              value={value.range}
              months={2}
              onPick={(range) => {
                set({ range });
                setDateOpen(false);
              }}
            />
            {value.range && (
              <div className="flex justify-end border-t border-border px-3 py-2">
                <Button
                  variant="ghost"
                  size="sm"
                  onClick={() => {
                    set({ range: null });
                    setDateOpen(false);
                  }}
                >
                  {t("monitor.alerts.filter.anyDate")}
                </Button>
              </div>
            )}
          </PopoverContent>
        </Popover>
        {count > 0 && (
          <Button variant="ghost" size="sm" onClick={() => onChange(NO_FILTER)}>
            {t("monitor.alerts.filter.clear")}
          </Button>
        )}
      </div>

      {/* Phones: one button, the filters in a drawer. */}
      <div className="flex sm:hidden">
        <Button
          variant="outline"
          size="sm"
          className="gap-1.5"
          onClick={() => setDrawer(true)}
        >
          <FilterLines size={14} />
          {t("monitor.alerts.filter.button")}
          {count > 0 && (
            <span className="tnum flex size-4 items-center justify-center rounded-full bg-primary text-[0.625rem] text-primary-foreground">
              {count}
            </span>
          )}
        </Button>
        <Drawer open={drawer} onOpenChange={setDrawer}>
          <DrawerContent>
            <DrawerHeader className="text-left">
              <DrawerTitle>{t("monitor.alerts.filter.button")}</DrawerTitle>
            </DrawerHeader>
            <div className="flex flex-col gap-4 overflow-y-auto px-4">
              <div className="flex flex-col gap-3">{selects(true)}</div>
              <Field
                label={
                  value.range
                    ? `${t("monitor.alerts.filter.date")} · ${rangeText(value.range, language)}`
                    : t("monitor.alerts.filter.date")
                }
              >
                <div className="surface flex justify-center">
                  <RangeCalendar
                    value={value.range}
                    months={1}
                    onPick={(range) => set({ range })}
                  />
                </div>
              </Field>
            </div>
            <DrawerFooter className="flex-row">
              <Button
                variant="outline"
                className="flex-1"
                disabled={count === 0}
                onClick={() => onChange(NO_FILTER)}
              >
                {t("monitor.alerts.filter.clear")}
              </Button>
              <Button className="flex-1" onClick={() => setDrawer(false)}>
                {t("monitor.alerts.filter.done")}
              </Button>
            </DrawerFooter>
          </DrawerContent>
        </Drawer>
      </div>
    </>
  );
}
