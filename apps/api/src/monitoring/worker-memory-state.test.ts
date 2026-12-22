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

  it("adds nothing while the incident lasts, acked or not", () => {
    expect(memoryAction("warning", { status: "warning", acked: false })).toBe(
      "none",
    );
    expect(memoryAction("warning", { status: "warning", acked: true })).toBe(
      "none",
    );
    expect(memoryAction("critical", { status: "critical", acked: true })).toBe(
      "none",
    );
    expect(memoryAction("warning", { status: "critical", acked: false })).toBe(
      "none",
    );
  });

  it("turns an open warning card critical instead of opening another", () => {
    expect(memoryAction("critical", { status: "warning", acked: false })).toBe(
      "escalate",
    );
  });

  it("opens a critical card when the warning one was already acked", () => {
    expect(memoryAction("critical", { status: "warning", acked: true })).toBe(
      "open",
    );
  });

  it("does nothing on an ok hour", () => {
    expect(memoryAction("ok", { status: "warning", acked: false })).toBe(
      "none",
    );
  });
});
