import { describe, expect, it } from "bun:test";
import type { OrderMonitorDay } from "@decocms/shared/order-monitor";
import { en } from "@/i18n/en/index.ts";
import { interpolate } from "@/i18n/interpolate.ts";
import type { TFunction } from "@/i18n/use-t.ts";
import { salesHeadline } from "./sales-status";

const noHours = Array.from({ length: 24 }, () => 0);

describe("salesHeadline", () => {
  const t: TFunction = (key, vars) => interpolate(en[key], vars);
  const today = new Date().toLocaleDateString("en-CA", { timeZone: "UTC" });

  /** A store that sold `sold`, against `lastWeek`, projected to close at `close`. */
  const day = (o: {
    sold: number;
    lastWeek: number | null;
    close?: number;
    currency?: string;
    past?: boolean;
  }) => {
    const pair = (n: number) => ({ orders: n, revenue: n, items: n });
    return {
      date: o.past ? "2020-01-01" : today,
      timezone: "UTC",
      now: o.past ? 96 : 40,
      forecast: {
        orders: noHours,
        currency: o.currency ?? "USD",
        soFar: {
          today: pair(o.sold),
          w1: o.lastWeek === null ? null : pair(o.lastWeek),
          m1: null,
          y1: null,
        },
        projection:
          o.close === undefined
            ? null
            : {
                orders: noHours,
                revenue: noHours,
                close: pair(o.close),
                initial: pair(o.close),
                paths: [],
              },
      },
    } as unknown as OrderMonitorDay;
  };
  const said = (days: OrderMonitorDay[], unread = 0) =>
    salesHeadline(days, unread, t)
      ?.map((part) => part.text)
      .join("");

  it("says how today compares and where it should close", () => {
    expect(said([day({ sold: 80, lastWeek: 100, close: 900 })])).toBe(
      "Today's sales are 20% below the same day and time last week and should close at $900.",
    );
  });

  it("adds every store up before comparing", () => {
    expect(
      said([
        day({ sold: 80, lastWeek: 100, close: 400 }),
        day({ sold: 140, lastWeek: 100, close: 500 }),
      ]),
    ).toBe(
      "Today's sales are 10% above the same day and time last week and should close at $900.",
    );
  });

  it("marks the change with its direction and the amount as a figure", () => {
    const parts = salesHeadline(
      [day({ sold: 120, lastWeek: 100, close: 900 })],
      0,
      t,
    )!;
    expect(parts.filter((p) => p.tone)).toEqual([
      { text: "20%", tone: "up" },
      { text: "$900", tone: "figure" },
    ]);
  });

  it("says a past day closed, with no projection", () => {
    expect(
      said([day({ sold: 90, lastWeek: 100, close: 900, past: true })]),
    ).toBe("The day's sales closed 10% below the same day the week before.");
  });

  it("gives only the close without a last week to compare", () => {
    expect(said([day({ sold: 80, lastWeek: null, close: 900 })])).toBe(
      "Today's sales should close at $900.",
    );
  });

  it("counts orders when the stores' currencies differ", () => {
    expect(
      said([
        day({ sold: 50, lastWeek: 50, close: 100 }),
        day({ sold: 50, lastWeek: 50, close: 100, currency: "BRL" }),
      ]),
    ).toBe(
      "Today's sales match the same day and time last week and should close at 200 orders.",
    );
  });

  it("says the sum is partial when a store didn't load", () => {
    const loaded = [day({ sold: 80, lastWeek: 100, close: 900 })];
    expect(said(loaded, 1)).toBe(
      "Today's sales are 20% below the same day and time last week and should close at $900. This leaves out 1 store that didn't load.",
    );
    expect(said(loaded, 2)).toEndWith(
      "This leaves out 2 stores that didn't load.",
    );
  });

  it("says nothing without stores or numbers to read", () => {
    expect(salesHeadline([], 0, t)).toBeNull();
    expect(salesHeadline([day({ sold: 0, lastWeek: null })], 0, t)).toBeNull();
  });
});
