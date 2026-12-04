import { describe, expect, it } from "bun:test";
import {
  INVOICE_CREDIT_PRESETS_CENTS,
  invoiceCreditsRefusal,
} from "./credits-invoice";

const flagged = { features: { invoice_upgrade: true } };

describe("invoiceCreditsRefusal", () => {
  it("offers US$ 20, 50, 100 and 250", () => {
    expect(INVOICE_CREDIT_PRESETS_CENTS).toEqual([2000, 5000, 10000, 25000]);
  });

  it("refuses when plans are off or the plan could not be read", () => {
    expect(
      invoiceCreditsRefusal({
        plansEnabled: false,
        entitlements: flagged,
        subscriptionBound: false,
        hasPending: false,
      }),
    ).toBe("Plans are not enabled on this deployment.");
    expect(
      invoiceCreditsRefusal({
        plansEnabled: true,
        entitlements: null,
        subscriptionBound: false,
        hasPending: false,
      }),
    ).toBe("Could not read this organization's plan.");
  });

  it("refuses an org deco did not enable for invoice billing", () => {
    expect(
      invoiceCreditsRefusal({
        plansEnabled: true,
        entitlements: { features: {} },
        subscriptionBound: false,
        hasPending: false,
      }),
    ).toBe("This organization cannot add AI credits to its invoice.");
  });

  it("refuses an org billed through a card subscription", () => {
    expect(
      invoiceCreditsRefusal({
        plansEnabled: true,
        entitlements: flagged,
        subscriptionBound: true,
        hasPending: false,
      }),
    ).toBe("This organization pays by card — top up with a card instead.");
  });

  it("refuses while a purchase is waiting for the next invoice", () => {
    expect(
      invoiceCreditsRefusal({
        plansEnabled: true,
        entitlements: flagged,
        subscriptionBound: false,
        hasPending: true,
      }),
    ).toBe("A credit purchase is already waiting for the next invoice.");
  });

  it("allows a flagged contract org with nothing pending", () => {
    expect(
      invoiceCreditsRefusal({
        plansEnabled: true,
        entitlements: flagged,
        subscriptionBound: false,
        hasPending: false,
      }),
    ).toBeNull();
  });
});
