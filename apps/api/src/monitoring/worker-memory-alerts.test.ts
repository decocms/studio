import { describe, expect, it } from "bun:test";
import {
  memoryAlertBody,
  memoryAlertLink,
  memoryAlertTitle,
} from "./worker-memory-alerts";

describe("memoryAlertTitle", () => {
  it("names the site, the overflow count and the hour", () => {
    expect(
      memoryAlertTitle("memory_overflow", "shop-01", {
        hour: 9,
        overflows: 1234,
        requests: 50_000,
      }),
    ).toBe("1,234 memory overflows on shop-01 since 09:00");
  });

  it("marks the critical rule", () => {
    expect(
      memoryAlertTitle("memory_overflow_critical", "shop-01", {
        hour: 14,
        overflows: 60,
        requests: 20_000,
      }),
    ).toBe("60 critical memory overflows on shop-01 since 14:00");
  });
});

describe("memoryAlertBody", () => {
  it("spells the hour window and the requests judged", () => {
    expect(memoryAlertBody({ hour: 23, overflows: 72, requests: 12_345 })).toBe(
      "72 memory overflows between 23:00 and 00:00, over 12,345 requests.",
    );
  });
});

describe("memoryAlertLink", () => {
  it("opens the Monitor on the judged hour's local day, not the UTC one", () => {
    expect(
      memoryAlertLink(
        "acme",
        new Date("2026-12-11T02:00:00Z"),
        "America/Sao_Paulo",
      ),
    ).toBe("/acme/monitoring?date=2026-12-10");
  });
});
