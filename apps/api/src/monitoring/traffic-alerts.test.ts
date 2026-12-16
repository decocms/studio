import { describe, expect, it } from "bun:test";
import { trafficAlertLink } from "./traffic-alerts";

describe("trafficAlertLink", () => {
  it("opens the Monitor on the judged hour's local day, not the UTC one", () => {
    // 03:00 in São Paulo is 06:00 UTC; 01:00 local is still the previous UTC day's evening.
    expect(
      trafficAlertLink(
        "acme",
        new Date("2026-12-11T06:00:00Z"),
        "America/Sao_Paulo",
      ),
    ).toBe("/acme/monitoring?date=2026-12-11");
    expect(
      trafficAlertLink(
        "acme",
        new Date("2026-12-11T02:00:00Z"),
        "America/Sao_Paulo",
      ),
    ).toBe("/acme/monitoring?date=2026-12-10");
  });

  it("escapes the org slug", () => {
    expect(
      trafficAlertLink("a b", new Date("2026-12-11T12:00:00Z"), "UTC"),
    ).toBe("/a%20b/monitoring?date=2026-12-11");
  });
});
