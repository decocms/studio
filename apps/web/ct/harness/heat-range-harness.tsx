import { useState } from "react";
import { HeatRangeInput } from "../../src/layouts/main-panel-tabs/analytics-heatmap-range.tsx";

/** The heatmap's custom period picker, holding its own value so a test can read it back. */
export function HeatRangeHarness({
  from,
  to,
  today,
}: {
  from: string;
  to: string;
  today: string;
}) {
  const [value, setValue] = useState({ from, to });
  const [open, setOpen] = useState(false);
  return (
    <div className="p-4">
      <HeatRangeInput
        value={value}
        today={today}
        locale="en-US"
        label="Pick the period"
        open={open}
        onOpenChange={setOpen}
        onChange={setValue}
      />
      <output data-testid="value">{`${value.from}..${value.to}`}</output>
    </div>
  );
}
