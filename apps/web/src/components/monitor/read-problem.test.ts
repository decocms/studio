import { describe, expect, test } from "bun:test";
import { readProblem } from "./read-problem";

function withStatus(message: string, status: number): Error {
  return Object.assign(new Error(message), { status });
}

describe("readProblem", () => {
  test("a plan without monitoring is not an outage", () => {
    expect(
      readProblem(
        withStatus("This organization's plan does not include monitoring", 403),
      ),
    ).toBe("plan");
  });

  test("a slug the org doesn't own reads as no site", () => {
    expect(readProblem(withStatus("Site not found in organization", 404))).toBe(
      "no-site",
    );
  });

  test("an unwired warehouse is a setup state", () => {
    expect(readProblem(new Error("Monitor is not configured"))).toBe(
      "not-configured",
    );
  });

  test("anything else is a real failure", () => {
    expect(
      readProblem(withStatus("Failed to query monitor warehouse", 502)),
    ).toBe("failed");
    expect(readProblem(new Error("network down"))).toBe("failed");
  });
});
