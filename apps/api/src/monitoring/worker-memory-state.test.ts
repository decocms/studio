import { describe, expect, it } from "bun:test";
import { WORKER_MEMORY_DEFAULT_THRESHOLDS } from "@decocms/shared/alerts";
import { memoryAction, memoryStatus } from "./worker-memory-state";

describe("memoryStatus", () => {
  const t = WORKER_MEMORY_DEFAULT_THRESHOLDS; // 20 / 50, 1000 requests

  it("is the worst rule the hour crosses", () => {
    expect(memoryStatus({ overflows: 5, requests: 5000 }, t)).toBe("ok");
    expect(memoryStatus({ overflows: 20, requests: 5000 }, t)).toBe("warning");
    expect(memoryStatus({ overflows: 60, requests: 5000 }, t)).toBe("critical");
  });

  it("judges nothing below the minimum volume", () => {
    expect(memoryStatus({ overflows: 60, requests: 999 }, t)).toBe("ok");
  });
});

describe("memoryAction", () => {
  it("opens a card when an incident has none, even on its first hour judged", () => {
    expect(memoryAction("warning", null)).toBe("open");
    expect(memoryAction("critical", null)).toBe("open");
  });

  it("adds nothing while the incident lasts at or below its card's level", () => {
    expect(memoryAction("warning", "warning")).toBe("none");
    expect(memoryAction("critical", "critical")).toBe("none");
    expect(memoryAction("warning", "critical")).toBe("none");
  });

  it("escalates a warning incident that turns critical", () => {
    expect(memoryAction("critical", "warning")).toBe("escalate");
  });

  it("does nothing on an ok hour", () => {
    expect(memoryAction("ok", "warning")).toBe("none");
  });
});
