import { describe, expect, test } from "bun:test";
import type { AlertRule } from "@/hooks/use-alerts";
import { memoryDraftInOrder, saveInOrder } from "./alerts-settings";

const rule = (
  name: AlertRule["rule"],
  threshold: number,
  minVolume = 1000,
): AlertRule =>
  ({
    source: "worker_memory",
    rule: name,
    threshold,
    minVolume,
    defaults: { threshold, minVolume },
  }) as AlertRule;

const rules = [
  rule("orders_drop", 30, 20),
  rule("memory_overflow", 20),
  rule("memory_overflow_critical", 50),
];
const draft = (warning: string, critical: string) => ({
  memory_overflow: { threshold: warning, minVolume: "1000" },
  memory_overflow_critical: { threshold: critical, minVolume: "1000" },
});

describe("memoryDraftInOrder", () => {
  test("a warning below the critical is in order", () => {
    expect(memoryDraftInOrder(rules, draft("20", "50"))).toBe(true);
  });

  test("a warning at or above the critical is not", () => {
    expect(memoryDraftInOrder(rules, draft("50", "50"))).toBe(false);
    expect(memoryDraftInOrder(rules, draft("80", "50"))).toBe(false);
  });

  test("a blank field is left to its own check", () => {
    expect(memoryDraftInOrder(rules, draft("", "50"))).toBe(true);
  });

  test("nothing to check when the memory rules aren't listed", () => {
    expect(memoryDraftInOrder([rules[0]!], {})).toBe(true);
  });
});

describe("saveInOrder", () => {
  test("saves one at a time, raising the critical before the warning", async () => {
    const saved: string[] = [];
    await saveInOrder(
      [
        { rule: "memory_overflow", threshold: 80, minVolume: 1000 },
        { rule: "memory_overflow_critical", threshold: 100, minVolume: 1000 },
      ],
      rules,
      async (c) => {
        saved.push(c.rule);
      },
    );
    expect(saved).toEqual(["memory_overflow_critical", "memory_overflow"]);
  });
});
