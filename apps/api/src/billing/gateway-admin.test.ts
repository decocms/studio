import { afterEach, describe, expect, it, spyOn } from "bun:test";
import { getSettings, setGlobalSettings } from "../settings";
import {
  creditGatewayTopUp,
  forgetGatewayTopUpFee,
  GatewayAdminPermanentError,
  getGatewayPendingInvoiceCredit,
  getGatewayTopUpFeePercent,
  requestGatewayInvoiceCredits,
  requestGatewayInvoiceUpgrade,
  setGatewayOrgPlan,
} from "./gateway-admin";

/**
 * The Stripe webhook is the only path by which an org acquires a paid tier
 * (`AI_PLAN_SET` accepts nothing but `free`), and it places that tier through
 * this function. So "could not reach the gateway" has to be distinguishable
 * from "this deployment has no gateway": the first is a card charged for an
 * entitlement that never landed and must reach Stripe's retry queue, the
 * second is a self-hosted deployment with nothing to place.
 *
 * Both used to take the same silent `return`, which 200'd the webhook — so
 * Stripe never redelivered, nothing was logged, and the customer was billed
 * monthly for Free. The same return also swallowed CANCELLATIONS, leaving a
 * lapsed org on its paid tier indefinitely.
 */
describe("setGatewayOrgPlan when the gateway admin is not fully configured", () => {
  const original = getSettings();
  afterEach(() => setGlobalSettings(original));

  const place = () =>
    setGatewayOrgPlan({
      organizationId: "org_1",
      planId: "ultra",
      note: "stripe checkout cs_test",
    });

  it("no-ops when this deployment has no gateway at all", async () => {
    setGlobalSettings({
      ...original,
      aiGatewayEnabled: false,
      aiGatewayAdminToken: "",
    });
    expect(await place().then(() => "resolved")).toBe("resolved");
  });

  it("throws when there IS a gateway and the admin token is missing", async () => {
    setGlobalSettings({
      ...original,
      aiGatewayEnabled: true,
      aiGatewayAdminToken: "",
    });
    await expect(place()).rejects.toThrow(/DECO_AI_GATEWAY_ADMIN_TOKEN/);
  });
});

/**
 * "Add to my invoice" must reach the gateway route that writes the record
 * finance bills from, and a refusal must come back as the gateway's sentence,
 * not a status dump the user cannot act on.
 */
describe("requestGatewayInvoiceUpgrade", () => {
  const original = getSettings();
  afterEach(() => setGlobalSettings(original));

  const configure = () =>
    setGlobalSettings({
      ...original,
      aiGatewayEnabled: true,
      aiGatewayUrl: "https://gateway.test",
      aiGatewayAdminToken: "test-token",
    });

  const request = () =>
    requestGatewayInvoiceUpgrade({
      organizationId: "org_1",
      planId: "business",
      requestedBy: "owner@example.com",
    });

  it("posts to the invoice-upgrade route and returns the record", async () => {
    configure();
    const fetchSpy = spyOn(globalThis, "fetch").mockResolvedValue(
      new Response(
        JSON.stringify({
          ok: true,
          replayed: false,
          upgrade: { id: "u_1", fromPlanId: "custom", toPlanId: "business" },
        }),
      ),
    );
    try {
      const result = await request();
      expect(result).toEqual({
        replayed: false,
        upgrade: { id: "u_1", fromPlanId: "custom" },
      });
      const [url, init] = fetchSpy.mock.calls[0] ?? [];
      expect(String(url)).toBe(
        "https://gateway.test/api/admin/plans/invoice-upgrade",
      );
      expect(JSON.parse(String(init?.body))).toEqual({
        orgId: "org_1",
        planId: "business",
        requestedBy: "owner@example.com",
      });
    } finally {
      fetchSpy.mockRestore();
    }
  });

  it("refuses cleanly when the gateway answers with its HTML shell", async () => {
    configure();
    const fetchSpy = spyOn(globalThis, "fetch").mockResolvedValue(
      new Response("<!doctype html><html></html>", {
        headers: { "Content-Type": "text/html" },
      }),
    );
    try {
      await expect(request()).rejects.toThrow(
        "Adding a plan to your invoice is unavailable right now. Nothing was changed.",
      );
    } finally {
      fetchSpy.mockRestore();
    }
  });

  it("surfaces the gateway's refusal as the reason", async () => {
    configure();
    const fetchSpy = spyOn(globalThis, "fetch").mockResolvedValue(
      new Response(
        JSON.stringify({
          error: "This organization cannot add a plan to its invoice.",
        }),
        { status: 409 },
      ),
    );
    try {
      const err = await request().catch((e: unknown) => e);
      expect(err).toBeInstanceOf(GatewayAdminPermanentError);
      expect((err as GatewayAdminPermanentError).reason).toBe(
        "This organization cannot add a plan to its invoice.",
      );
    } finally {
      fetchSpy.mockRestore();
    }
  });

  it("refuses without calling out when the admin token is missing", async () => {
    setGlobalSettings({
      ...original,
      aiGatewayEnabled: true,
      aiGatewayAdminToken: "",
    });
    await expect(request()).rejects.toThrow(/not configured/);
  });
});

describe("creditGatewayTopUp", () => {
  const original = getSettings();
  afterEach(() => setGlobalSettings(original));

  it("sends what the buyer paid and the fee beside the credit", async () => {
    setGlobalSettings({
      ...original,
      aiGatewayEnabled: true,
      aiGatewayUrl: "https://gateway.test",
      aiGatewayAdminToken: "test-token",
    });
    const fetchSpy = spyOn(globalThis, "fetch").mockResolvedValue(
      new Response(JSON.stringify({ ok: true })),
    );
    try {
      await creditGatewayTopUp({
        organizationId: "org_1",
        amountCents: 1873,
        referenceId: "stripe-topup:cs_1",
        payment: {
          paidCents: 11500,
          currency: "brl",
          feeCents: 1500,
          feePercent: 15,
        },
      });
      const [, init] = fetchSpy.mock.calls[0] ?? [];
      expect(JSON.parse(String(init?.body))).toEqual({
        orgId: "org_1",
        amountCents: 1873,
        description: "Studio credit top-up (Stripe)",
        referenceId: "stripe-topup:cs_1",
        payment: {
          paidCents: 11500,
          currency: "brl",
          feeCents: 1500,
          feePercent: 15,
        },
      });
    } finally {
      fetchSpy.mockRestore();
    }
  });
});

describe("getGatewayTopUpFeePercent", () => {
  const original = getSettings();
  afterEach(() => {
    setGlobalSettings(original);
    forgetGatewayTopUpFee();
  });
  const configure = () =>
    setGlobalSettings({
      ...original,
      aiGatewayEnabled: true,
      aiGatewayUrl: "https://gateway.test",
      aiGatewayAdminToken: "test-token",
    });

  it("reads the fee finance set, and caches it for a minute", async () => {
    configure();
    const fetchSpy = spyOn(globalThis, "fetch").mockResolvedValue(
      new Response(JSON.stringify({ feePercent: 12.5 })),
    );
    try {
      expect(await getGatewayTopUpFeePercent(1_000)).toBe(12.5);
      expect(await getGatewayTopUpFeePercent(30_000)).toBe(12.5);
      expect(fetchSpy).toHaveBeenCalledTimes(1);
      expect(String(fetchSpy.mock.calls[0]?.[0])).toBe(
        "https://gateway.test/api/admin/settings/topup-fee",
      );
    } finally {
      fetchSpy.mockRestore();
    }
  });

  it("is null when never set, so the env default applies", async () => {
    configure();
    const fetchSpy = spyOn(globalThis, "fetch").mockResolvedValue(
      new Response(JSON.stringify({ feePercent: null })),
    );
    try {
      expect(await getGatewayTopUpFeePercent()).toBe(null);
    } finally {
      fetchSpy.mockRestore();
    }
  });

  it("keeps the last good fee when the gateway fails", async () => {
    configure();
    const fetchSpy = spyOn(globalThis, "fetch")
      .mockResolvedValueOnce(new Response(JSON.stringify({ feePercent: 10 })))
      .mockResolvedValueOnce(new Response("down", { status: 503 }))
      .mockRejectedValueOnce(new Error("network"));
    try {
      expect(await getGatewayTopUpFeePercent(0)).toBe(10);
      expect(await getGatewayTopUpFeePercent(120_000)).toBe(10);
      expect(await getGatewayTopUpFeePercent(240_000)).toBe(10);
    } finally {
      fetchSpy.mockRestore();
    }
  });

  it("refuses a nonsense fee and never calls an unconfigured gateway", async () => {
    configure();
    const fetchSpy = spyOn(globalThis, "fetch").mockResolvedValue(
      new Response(JSON.stringify({ feePercent: 400 })),
    );
    try {
      expect(await getGatewayTopUpFeePercent()).toBe(null);
      setGlobalSettings({ ...original, aiGatewayAdminToken: "" });
      forgetGatewayTopUpFee();
      fetchSpy.mockClear();
      expect(await getGatewayTopUpFeePercent()).toBe(null);
      expect(fetchSpy).not.toHaveBeenCalled();
    } finally {
      fetchSpy.mockRestore();
    }
  });
});

/**
 * AI credits "on my invoice": the gateway credits now and records the charge
 * finance bills on the next monthly invoice. Purchases stack until billed.
 */
describe("requestGatewayInvoiceCredits / getGatewayPendingInvoiceCredit", () => {
  const original = getSettings();
  afterEach(() => setGlobalSettings(original));
  const configure = () =>
    setGlobalSettings({
      ...original,
      aiGatewayEnabled: true,
      aiGatewayUrl: "https://gateway.test",
      aiGatewayAdminToken: "test-token",
    });

  it("posts dollars and the fee, returns the charge", async () => {
    configure();
    const fetchSpy = spyOn(globalThis, "fetch").mockResolvedValue(
      new Response(
        JSON.stringify({
          ok: true,
          credit: {
            id: "c_1",
            creditCents: 5000,
            priceCents: 5750,
            feePercent: 15,
          },
        }),
      ),
    );
    try {
      expect(
        await requestGatewayInvoiceCredits({
          organizationId: "org_1",
          creditCents: 5000,
          feePercent: 15,
          requestedBy: "owner@example.com",
        }),
      ).toEqual({ id: "c_1", priceCents: 5750 });
      const [url, init] = fetchSpy.mock.calls[0] ?? [];
      expect(String(url)).toBe(
        "https://gateway.test/api/admin/credits/invoice",
      );
      expect(JSON.parse(String(init?.body))).toEqual({
        orgId: "org_1",
        creditUsd: 50,
        feePercent: 15,
        requestedBy: "owner@example.com",
      });
    } finally {
      fetchSpy.mockRestore();
    }
  });

  it("surfaces the gateway's refusal as the reason", async () => {
    configure();
    const fetchSpy = spyOn(globalThis, "fetch").mockResolvedValue(
      new Response(
        JSON.stringify({
          error: "A credit purchase is already waiting for the next invoice.",
        }),
        { status: 409 },
      ),
    );
    try {
      const err = await requestGatewayInvoiceCredits({
        organizationId: "org_1",
        creditCents: 2000,
        feePercent: 15,
        requestedBy: "owner@example.com",
      }).catch((e: unknown) => e);
      expect(err).toBeInstanceOf(GatewayAdminPermanentError);
      expect((err as GatewayAdminPermanentError).reason).toBe(
        "A credit purchase is already waiting for the next invoice.",
      );
    } finally {
      fetchSpy.mockRestore();
    }
  });

  it("sums the org's pending credits, or null", async () => {
    configure();
    const fetchSpy = spyOn(globalThis, "fetch")
      .mockResolvedValueOnce(
        new Response(
          JSON.stringify({
            charges: [
              {
                id: "plan:org_1:2026-12",
                kind: "plan",
                orgId: "org_1",
                usdCents: 5000,
                planId: "starter",
              },
              {
                id: "c_1",
                kind: "credits",
                orgId: "org_1",
                usdCents: 5750,
                creditCents: 5000,
                feePercent: 15,
                createdAt: "2026-12-04T12:00:00.000Z",
              },
              {
                id: "c_2",
                kind: "credits",
                orgId: "org_1",
                usdCents: 2300,
                creditCents: 2000,
                feePercent: 15,
                createdAt: "2026-12-05T09:00:00.000Z",
              },
            ],
          }),
        ),
      )
      .mockResolvedValueOnce(new Response(JSON.stringify({ charges: [] })));
    try {
      const now = new Date("2026-12-04T15:00:00Z");
      expect(await getGatewayPendingInvoiceCredit("org_1", now)).toEqual({
        priceCents: 8050,
        creditCents: 7000,
        createdAt: "2026-12-05T09:00:00.000Z",
      });
      const [url] = fetchSpy.mock.calls[0] ?? [];
      expect(String(url)).toBe(
        "https://gateway.test/api/admin/invoice-charges?month=2026-12&orgIds=org_1",
      );
      expect(await getGatewayPendingInvoiceCredit("org_1", now)).toBeNull();
    } finally {
      fetchSpy.mockRestore();
    }
  });
});
