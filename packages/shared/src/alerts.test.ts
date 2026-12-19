import { describe, expect, test } from "bun:test";
import {
  alertSeverity,
  WORKER_MEMORY_DEFAULT_THRESHOLDS,
  WORKER_MEMORY_RULES,
} from "./alerts";

describe("alertSeverity", () => {
  test("money and critical-memory rules are critical", () => {
    for (const rule of [
      "orders_drop",
      "card_failures",
      "checkout_failures",
      "denied_spike",
      "memory_overflow_critical",
    ]) {
      expect(alertSeverity(rule)).toBe("critical");
    }
  });
  test("traffic, cancellations, warning-memory and unknown rules are a warning", () => {
    for (const rule of [
      "visitors_drop",
      "pageviews_drop",
      "cancel_spike",
      "memory_overflow",
      "",
    ]) {
      expect(alertSeverity(rule)).toBe("warning");
    }
  });
});

describe("worker memory thresholds", () => {
  test("every rule has a default, and critical alerts at or above warning", () => {
    for (const rule of WORKER_MEMORY_RULES) {
      expect(WORKER_MEMORY_DEFAULT_THRESHOLDS[rule].threshold).toBeGreaterThan(
        0,
      );
    }
    expect(
      WORKER_MEMORY_DEFAULT_THRESHOLDS.memory_overflow_critical.threshold,
    ).toBeGreaterThanOrEqual(
      WORKER_MEMORY_DEFAULT_THRESHOLDS.memory_overflow.threshold,
    );
  });
});
