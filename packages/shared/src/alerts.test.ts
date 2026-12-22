import { describe, expect, test } from "bun:test";
import {
  alertSeverity,
  memorySaveOrder,
  memoryThresholdsInOrder,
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
  test("every rule has a default, and critical alerts above warning", () => {
    for (const rule of WORKER_MEMORY_RULES) {
      expect(WORKER_MEMORY_DEFAULT_THRESHOLDS[rule].threshold).toBeGreaterThan(
        0,
      );
    }
    expect(
      WORKER_MEMORY_DEFAULT_THRESHOLDS.memory_overflow_critical.threshold,
    ).toBeGreaterThan(
      WORKER_MEMORY_DEFAULT_THRESHOLDS.memory_overflow.threshold,
    );
  });
});

describe("memoryThresholdsInOrder", () => {
  test("the warning must stay strictly below the critical", () => {
    expect(
      memoryThresholdsInOrder({
        memory_overflow: 20,
        memory_overflow_critical: 50,
      }),
    ).toBe(true);
    expect(
      memoryThresholdsInOrder({
        memory_overflow: 50,
        memory_overflow_critical: 50,
      }),
    ).toBe(false);
    expect(
      memoryThresholdsInOrder({
        memory_overflow: 60,
        memory_overflow_critical: 50,
      }),
    ).toBe(false);
  });
});

describe("memorySaveOrder", () => {
  const saved = { memory_overflow: 20, memory_overflow_critical: 50 };
  const rules = (cs: { rule: string }[]) => cs.map((c) => c.rule);

  test("raising both saves the critical first", () => {
    expect(
      rules(
        memorySaveOrder(
          [
            { rule: "memory_overflow", threshold: 80 },
            { rule: "memory_overflow_critical", threshold: 100 },
          ],
          saved,
        ),
      ),
    ).toEqual(["memory_overflow_critical", "memory_overflow"]);
  });

  test("lowering both saves the warning first, other rules ahead", () => {
    expect(
      rules(
        memorySaveOrder(
          [
            { rule: "memory_overflow_critical", threshold: 10 },
            { rule: "orders_drop", threshold: 30 },
            { rule: "memory_overflow", threshold: 5 },
          ],
          saved,
        ),
      ),
    ).toEqual(["orders_drop", "memory_overflow", "memory_overflow_critical"]);
  });

  test("every intermediate step stays in order", () => {
    for (const [w, c] of [
      [80, 100],
      [5, 10],
      [49, 51],
      [10, 200],
    ] as const) {
      const state = { ...saved };
      for (const ch of memorySaveOrder(
        [
          { rule: "memory_overflow" as const, threshold: w },
          { rule: "memory_overflow_critical" as const, threshold: c },
        ],
        saved,
      )) {
        state[ch.rule] = ch.threshold;
        expect(memoryThresholdsInOrder(state)).toBe(true);
      }
    }
  });
});
