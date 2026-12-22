import { afterEach, describe, expect, test } from "bun:test";
import { getSettings, setGlobalSettings } from "@/settings";
import type { Settings } from "@/settings/types";
import { ALERT_RULE_UPDATE, ALERT_RULES_LIST, memoryOrderError } from "./rules";

describe("ALERT_RULE_UPDATE input", () => {
  const parse = (input: object) =>
    ALERT_RULE_UPDATE.inputSchema.safeParse(input).success;

  test("takes orders_drop's threshold as a percentage", () => {
    expect(parse({ rule: "orders_drop", threshold: 30, minVolume: 20 })).toBe(
      true,
    );
    expect(parse({ rule: "orders_drop", threshold: 0.5, minVolume: 20 })).toBe(
      false,
    );
    expect(parse({ rule: "orders_drop", threshold: 100, minVolume: 20 })).toBe(
      false,
    );
  });

  test("takes a spike's threshold as a multiple above 1", () => {
    expect(parse({ rule: "cancel_spike", threshold: 2.5, minVolume: 10 })).toBe(
      true,
    );
    expect(parse({ rule: "denied_spike", threshold: 1, minVolume: 10 })).toBe(
      false,
    );
  });

  test("takes a traffic drop's threshold as a percentage", () => {
    expect(
      parse({ rule: "pageviews_drop", threshold: 30, minVolume: 300 }),
    ).toBe(true);
    expect(parse({ rule: "visitors_drop", threshold: 150, minVolume: 1 })).toBe(
      false,
    );
  });

  test("takes a memory rule's threshold as an absolute count of 1 or more", () => {
    expect(
      parse({ rule: "memory_overflow", threshold: 20, minVolume: 1000 }),
    ).toBe(true);
    expect(
      parse({ rule: "memory_overflow_critical", threshold: 1, minVolume: 0 }),
    ).toBe(true);
    expect(
      parse({ rule: "memory_overflow", threshold: 0, minVolume: 1000 }),
    ).toBe(false);
  });

  test("rejects a negative minimum and an unknown rule", () => {
    expect(parse({ rule: "cancel_spike", threshold: 3, minVolume: -1 })).toBe(
      false,
    );
    expect(parse({ rule: "conversion_drop", threshold: 3, minVolume: 1 })).toBe(
      false,
    );
  });
});

describe("memoryOrderError", () => {
  const saved = {
    memory_overflow: { threshold: 20 },
    memory_overflow_critical: { threshold: 50 },
  };

  test("takes a warning below the saved critical, and a critical above the saved warning", () => {
    expect(memoryOrderError("memory_overflow", 49, saved)).toBeNull();
    expect(memoryOrderError("memory_overflow_critical", 21, saved)).toBeNull();
  });

  test("rejects a warning at or above the saved critical", () => {
    expect(memoryOrderError("memory_overflow", 50, saved)).toContain(
      "must stay below",
    );
    expect(memoryOrderError("memory_overflow", 80, saved)).not.toBeNull();
  });

  test("rejects a critical at or below the saved warning", () => {
    expect(
      memoryOrderError("memory_overflow_critical", 20, saved),
    ).not.toBeNull();
    expect(
      memoryOrderError("memory_overflow_critical", 5, saved),
    ).not.toBeNull();
  });
});

describe("ALERT_RULES_LIST memory rules", () => {
  const originalSettings = getSettings();
  afterEach(() => setGlobalSettings(originalSettings));

  const list = async (enabled: boolean) => {
    setGlobalSettings({
      ...getSettings(),
      workerMemoryMonitorEnabled: enabled,
    } as Settings);
    const ctx = {
      auth: { user: { id: "u1" } },
      organization: { id: "org1", slug: "org1" },
      access: { check: async () => {}, grant: () => {} },
      storage: { alerts: { listRuleSettings: async () => [] } },
    };
    const out = (await ALERT_RULES_LIST.handler({}, ctx as never)) as {
      rules: { rule: string }[];
    };
    return out.rules.map((r) => r.rule);
  };

  test("are hidden while the memory monitor is off", async () => {
    const rules = await list(false);
    expect(rules).not.toContain("memory_overflow");
    expect(rules).not.toContain("memory_overflow_critical");
    expect(rules).toContain("orders_drop");
  });

  test("are listed once it is on", async () => {
    const rules = await list(true);
    expect(rules).toContain("memory_overflow");
    expect(rules).toContain("memory_overflow_critical");
  });
});
