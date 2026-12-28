import { describe, expect, test } from "bun:test";
import { alertSeverity } from "./alerts";

describe("alertSeverity", () => {
  test("money rules are critical", () => {
    for (const rule of [
      "orders_drop",
      "card_failures",
      "checkout_failures",
      "denied_spike",
    ]) {
      expect(alertSeverity(rule)).toBe("critical");
    }
  });
  test("traffic, cancellations and unknown rules are a warning", () => {
    for (const rule of [
      "visitors_drop",
      "pageviews_drop",
      "cancel_spike",
      "",
    ]) {
      expect(alertSeverity(rule)).toBe("warning");
    }
  });
});
