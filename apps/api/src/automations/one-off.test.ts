import { describe, expect, it } from "bun:test";
import { isOneOffTrigger, oneOffCron, parseOneOffRunAt } from "./one-off";

const NOW = new Date("2026-12-16T17:00:00.000Z");

describe("one-off cron triggers", () => {
  it("pins minute, hour, day and month in UTC", () => {
    const parsed = parseOneOffRunAt("2026-12-24T09:30:45-03:00", NOW);
    if ("error" in parsed) throw new Error(parsed.error);
    expect(parsed.runAt.toISOString()).toBe("2026-12-24T12:30:00.000Z");
    expect(oneOffCron(parsed.runAt)).toBe("30 12 24 12 *");
  });

  it("refuses a time without a zone, in the past, or more than a year ahead", () => {
    expect(parseOneOffRunAt("2026-12-24T09:30:00", NOW)).toHaveProperty(
      "error",
    );
    expect(parseOneOffRunAt("2026-12-16T13:59:00-03:00", NOW)).toHaveProperty(
      "error",
    );
    expect(parseOneOffRunAt("2028-01-01T00:00:00Z", NOW)).toHaveProperty(
      "error",
    );
    expect(parseOneOffRunAt("amanhã às 9h", NOW)).toHaveProperty("error");
  });

  it("tells a one-off by its stored params", () => {
    expect(isOneOffTrigger('{"run_at":"2026-12-24T12:30:00.000Z"}')).toBe(true);
    expect(isOneOffTrigger('{"repo":"acme/site"}')).toBe(false);
    expect(isOneOffTrigger(null)).toBe(false);
    expect(isOneOffTrigger("not json")).toBe(false);
  });
});
