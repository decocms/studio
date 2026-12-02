import { expect, test } from "@playwright/experimental-ct-react";
import { HeatRangeHarness } from "../harness/heat-range-harness";

import type { Page } from "@playwright/test";

const cell = (page: Page, month: string, day: string) =>
  page
    .getByRole("grid", { name: month })
    .getByRole("gridcell", { name: day, exact: true });

test("shows the period and picks a new one in two clicks", async ({
  mount,
  page,
}) => {
  const c = await mount(
    <HeatRangeHarness from="2026-11-24" to="2026-11-30" today="2026-12-02" />,
  );
  const trigger = c.getByLabel("Pick the period");
  await expect(trigger).toHaveText("Nov 24 – Nov 30, 2026");

  await trigger.click();
  const grids = page.getByRole("grid");
  await expect(grids).toHaveCount(2);
  await cell(page, "November 2026", "10").click();
  await cell(page, "November 2026", "3").click();

  await expect(c.getByTestId("value")).toHaveText("2026-11-03..2026-11-10");
  await expect(trigger).toHaveText("Nov 3 – Nov 10, 2026");
  await expect(grids).toHaveCount(0);
});

test("refuses days after today and more than 31 days from the first click", async ({
  mount,
  page,
}) => {
  const c = await mount(
    <HeatRangeHarness from="2026-11-24" to="2026-11-30" today="2026-12-02" />,
  );
  await c.getByLabel("Pick the period").click();
  await page.getByRole("button", { name: "Go to next month" }).click();
  await expect(cell(page, "December 2026", "2")).toBeEnabled();
  await expect(cell(page, "December 2026", "3")).toBeDisabled();
  await page.getByRole("button", { name: "Go to previous month" }).click();

  await cell(page, "October 2026", "15").click();
  // 15 Oct + 30 days = 14 Nov is the last day a 31-day window can reach.
  await expect(cell(page, "November 2026", "14")).toBeEnabled();
  await expect(cell(page, "November 2026", "15")).toBeDisabled();
});
