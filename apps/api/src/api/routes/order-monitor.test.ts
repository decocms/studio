import { describe, expect, it } from "bun:test";
import { AlertEmailSettingsBody, nextEmailSettings } from "./order-monitor";

describe("AlertEmailSettingsBody", () => {
  it("accepts the old body with only `subscribed`, leaving the filter unset", () => {
    const body = AlertEmailSettingsBody.parse({ subscribed: false });
    expect(body).toEqual({ subscribed: false });
  });

  it("takes critical-only", () => {
    expect(
      AlertEmailSettingsBody.parse({ subscribed: true, onlyCritical: true }),
    ).toEqual({ subscribed: true, onlyCritical: true });
  });

  it("drops fields it does not know, such as an old per-store list", () => {
    expect(
      AlertEmailSettingsBody.parse({ subscribed: true, subjectIds: ["a"] }),
    ).toEqual({ subscribed: true });
  });

  it("refuses invalid bodies", () => {
    for (const body of [
      null,
      {},
      { subscribed: "yes" },
      { subscribed: true, onlyCritical: "no" },
      { onlyCritical: true },
    ]) {
      expect(AlertEmailSettingsBody.safeParse(body).success).toBe(false);
    }
  });
});

describe("nextEmailSettings", () => {
  it("keeps the saved critical-only when the body leaves it out", () => {
    expect(
      nextEmailSettings({ onlyCritical: true }, { subscribed: true }),
    ).toEqual({ subscribed: true, onlyCritical: true });
  });

  it("takes the body's critical-only over the saved one", () => {
    expect(
      nextEmailSettings(
        { onlyCritical: true },
        { subscribed: true, onlyCritical: false },
      ),
    ).toEqual({ subscribed: true, onlyCritical: false });
  });

  it("clears critical-only when email is turned off, whatever the body says", () => {
    expect(
      nextEmailSettings(
        { onlyCritical: true },
        { subscribed: false, onlyCritical: true },
      ),
    ).toEqual({ subscribed: false, onlyCritical: false });
  });
});
