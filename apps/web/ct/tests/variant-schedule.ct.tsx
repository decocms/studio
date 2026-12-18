import { expect, test } from "@playwright/experimental-ct-react";
import {
  PageVariantTabsHarness,
  VariantSelectHarness,
} from "../harness/variant-harnesses";
import { readEvents } from "../harness/ct-utils";
import type { PageVariant } from "@/components/sections-editor/page-variants";
import {
  resolveScheduleOverlaps,
  variantSchedule,
  type VariantSchedule,
} from "@/components/sections-editor/variant-schedule";

/**
 * Dated variants (campaigns) show whether they are running and their whole
 * dates: in the header select's menu and in the variant list, where a long
 * campaign label used to be cut off.
 */
const LONG_NAME = "Window 2026-11-27T03:00 to 2026-12-02T12:00";
const LONG_DATES = "Nov 27, 2026, 12:00 AM – Dec 2, 2026, 9:00 AM";

const VARIANTS: PageVariant[] = [
  {
    label: `Campaign: ${LONG_NAME} (${LONG_DATES})`,
    sections: [],
    rule: { __resolveType: "campaign", name: LONG_NAME },
  },
  {
    label: "Campaign: Holidays (Dec 2 – Dec 16)",
    sections: [],
    rule: { __resolveType: "campaign", name: "Holidays" },
  },
  { label: "Default", sections: [] },
];

const SCHEDULES: Array<VariantSchedule | null> = [
  {
    kind: "dated",
    name: LONG_NAME,
    dates: LONG_DATES,
    end: Date.parse("2026-12-02T12:00:00Z"),
    status: "ended",
  },
  {
    kind: "dated",
    name: "Holidays",
    dates: "Dec 2 – Dec 16",
    end: Date.parse("2026-12-16T03:00:00Z"),
    status: "live",
  },
  null,
];

test("the select names the open campaign and lists every variant's dates and status", async ({
  mount,
  page,
}) => {
  const component = await mount(
    <VariantSelectHarness
      variants={VARIANTS}
      schedules={SCHEDULES}
      activeIndex={1}
    />,
  );
  const trigger = component.getByRole("button", { name: /Holidays/ });
  await expect(trigger).toHaveAttribute(
    "title",
    "Campaign: Holidays (Dec 2 – Dec 16) · Live now",
  );
  await trigger.click();

  const ended = page.getByRole("menuitem", { name: new RegExp(LONG_NAME) });
  await expect(ended).toContainText(`Ended · ${LONG_DATES}`);
  // The dates wrap instead of being cut off.
  await expect(ended.getByText(`Ended · ${LONG_DATES}`)).toBeVisible();
  await expect(page.getByRole("menuitem", { name: /Holidays/ })).toContainText(
    "Live now · Dec 2 – Dec 16",
  );
  await expect(
    page.getByRole("menuitem", { name: "Default", exact: true }),
  ).toBeVisible();

  await page.getByRole("menuitem", { name: new RegExp(LONG_NAME) }).click();
  await expect
    .poll(() => readEvents(component))
    .toEqual([{ type: "select", index: 0 }]);
});

test("without schedules the select reads as before", async ({ mount }) => {
  const component = await mount(
    <VariantSelectHarness
      variants={[{ label: "Default" }, { label: "Mobile" }]}
      activeIndex={1}
    />,
  );
  await expect(
    component.getByRole("button", { name: "Mobile" }),
  ).toHaveAttribute("title", "Mobile");
});

test("the variant list shows a campaign's name, status and whole dates", async ({
  mount,
}) => {
  const component = await mount(
    <PageVariantTabsHarness
      variants={VARIANTS}
      schedules={SCHEDULES}
      activeIndex={1}
    />,
  );
  await expect(component.getByText("Holidays", { exact: true })).toBeVisible();
  await expect(component.getByText("Live now · Dec 2 – Dec 16")).toBeVisible();
  await expect(component.getByText(`Ended · ${LONG_DATES}`)).toBeVisible();
  await expect(component.getByText("Default", { exact: true })).toBeVisible();
});

const TEST_VARIANTS: PageVariant[] = [
  {
    label: "A/B test: Hero headline (30%)",
    sections: [],
    rule: { __resolveType: "experiment", name: "Hero headline" },
  },
  {
    label: "A/B test: Old banner (0%)",
    sections: [],
    rule: { __resolveType: "experiment", name: "Old banner" },
  },
  { label: "Default", sections: [] },
];

const TEST_SCHEDULES: Array<VariantSchedule | null> = [
  { kind: "experiment", name: "Hero headline", share: 30, status: "running" },
  { kind: "experiment", name: "Old banner", share: 0, status: "off" },
  null,
];

test("an A/B test variant shows its name, status and share", async ({
  mount,
  page,
}) => {
  const component = await mount(
    <VariantSelectHarness
      variants={TEST_VARIANTS}
      schedules={TEST_SCHEDULES}
      activeIndex={0}
    />,
  );
  const trigger = component.getByRole("button", { name: /Hero headline/ });
  await expect(trigger).toHaveAttribute(
    "title",
    "A/B test: Hero headline (30%) · Running",
  );
  await trigger.click();
  await expect(
    page.getByRole("menuitem", { name: /Hero headline/ }),
  ).toContainText("Running · 30% of visitors");
  await expect(
    page.getByRole("menuitem", { name: /Old banner/ }),
  ).toContainText("Off");
});

test("the variant list shows an A/B test's status and share", async ({
  mount,
}) => {
  const component = await mount(
    <PageVariantTabsHarness
      variants={TEST_VARIANTS}
      schedules={TEST_SCHEDULES}
      activeIndex={0}
    />,
  );
  await expect(
    component.getByText("A/B test: Hero headline", { exact: true }),
  ).toBeVisible();
  await expect(component.getByText("Running · 30% of visitors")).toBeVisible();
  await expect(component.getByText("Off", { exact: true })).toBeVisible();
});

/**
 * Stacked "from <date>" rules with no end: every one is inside its own
 * window, but the runtime serves the first, so only it shows a status.
 */
const NOW = Date.parse("2026-12-18T19:00:00Z");
const NO_NAMED = { campaigns: {}, experiments: {} };
const FROM_DATE_RULES = [
  "2026-12-15T22:00:00.000Z",
  "2026-12-13T14:00:00.000Z",
  "2026-12-13T02:59:00.000Z",
].map((start) => ({
  __resolveType: "website/matchers/date.ts",
  start,
  end: "",
}));
const FROM_DATE_VARIANTS: PageVariant[] = [
  ...[
    "From Dec 15, 2026, 7:00 PM",
    "From Dec 13, 2026, 11:00 AM",
    "From Dec 12, 2026",
  ].map((label, index) => ({
    label,
    sections: [],
    rule: FROM_DATE_RULES[index],
  })),
  { label: "Default", sections: [] },
];
const FROM_DATE_SCHEDULES = resolveScheduleOverlaps(
  FROM_DATE_VARIANTS.map((variant) =>
    variantSchedule(variant.rule, NO_NAMED, false, NOW),
  ),
  FROM_DATE_VARIANTS.map((variant) => variant.rule),
  false,
);

test("only the first of overlapping running variants shows a status", async ({
  mount,
}) => {
  const component = await mount(
    <PageVariantTabsHarness
      variants={FROM_DATE_VARIANTS}
      schedules={FROM_DATE_SCHEDULES}
      activeIndex={0}
    />,
  );
  await expect(component.getByText("Live now", { exact: true })).toHaveCount(1);
  for (const label of ["From Dec 13, 2026, 11:00 AM", "From Dec 12, 2026"]) {
    await expect(component.getByText(label, { exact: true })).toBeVisible();
  }
  await expect(component.getByText(/Live now|Ended|Scheduled/)).toHaveCount(1);
});

test("a covered campaign keeps its dates, without a status", async ({
  mount,
}) => {
  const named = {
    experiments: {},
    campaigns: {
      Holidays: { start: "2026-12-01T03:00:00Z" },
      Sale: { start: "2026-12-10T03:00:00Z", end: "2026-12-20T03:00:00Z" },
    },
  };
  const rules = [
    { __resolveType: "campaign", name: "Holidays" },
    { __resolveType: "campaign", name: "Sale" },
  ];
  const schedules = resolveScheduleOverlaps(
    rules.map((rule) => variantSchedule(rule, named, true, NOW)),
    rules,
    true,
  );
  const sale = schedules[1];
  const component = await mount(
    <PageVariantTabsHarness
      variants={[
        { label: "Campaign: Holidays", sections: [], rule: rules[0] },
        { label: "Campaign: Sale", sections: [], rule: rules[1] },
      ]}
      schedules={schedules}
      activeIndex={0}
    />,
  );
  await expect(component.getByText("Sale", { exact: true })).toBeVisible();
  await expect(component.getByText(/^Live now/)).toHaveCount(1);
  // The covered one's second line is its dates alone.
  expect(sale?.kind === "dated" && sale.dates).toBeTruthy();
  if (sale?.kind === "dated" && sale.dates) {
    await expect(
      component.getByText(sale.dates, { exact: true }),
    ).toBeVisible();
  }
});
