import { afterEach, beforeEach, describe, expect, it, spyOn } from "bun:test";
import { getSettings, setGlobalSettings } from "@/settings";
import {
  PROVISIONED_ORG_PLAN_ID,
  placeProvisionedOrgPlan,
} from "./provisioned-plan";

const GATEWAY = "https://gateway.test";
const ORG = "org_example";
const DEX = "user_dex";

function entitlements(planId: string): Response {
  return new Response(
    JSON.stringify({
      plan: { id: planId, name: planId },
      features: {},
      usage: null,
      credits: null,
      model_pins: null,
      period_start: null,
      period_end: null,
    }),
    { headers: { "Content-Type": "application/json" } },
  );
}

describe("placeProvisionedOrgPlan", () => {
  const original = getSettings();
  let fetchSpy: ReturnType<typeof spyOn<typeof globalThis, "fetch">>;
  let errorSpy: ReturnType<typeof spyOn<typeof console, "error">>;
  let infoSpy: ReturnType<typeof spyOn<typeof console, "info">>;

  /** Answers the entitlements read with `planId`, and the admin write with `write`. */
  const gateway = (planId: string | Error, write = () => new Response("{}")) =>
    fetchSpy.mockImplementation((async (url: string | URL | Request) => {
      const path = new URL(String(url)).pathname;
      if (path === `/api/teams/${ORG}/entitlements`) {
        if (planId instanceof Error) throw planId;
        return entitlements(planId);
      }
      if (path === "/api/admin/plans") return write();
      throw new Error(`unexpected fetch ${path}`);
    }) as unknown as typeof fetch);

  const writes = () =>
    fetchSpy.mock.calls.filter(
      ([url]) => new URL(String(url)).pathname === "/api/admin/plans",
    );

  beforeEach(() => {
    setGlobalSettings({
      ...original,
      plansEnabled: true,
      aiGatewayEnabled: true,
      aiGatewayUrl: GATEWAY,
      aiGatewayAdminToken: "admin-token",
      studioJwtSecret: "jwt-secret",
      studioProvisionSecretKey: "provision-key",
    });
    fetchSpy = spyOn(globalThis, "fetch");
    errorSpy = spyOn(console, "error").mockImplementation(() => {});
    infoSpy = spyOn(console, "info").mockImplementation(() => {});
  });

  afterEach(() => {
    fetchSpy.mockRestore();
    errorSpy.mockRestore();
    infoSpy.mockRestore();
    setGlobalSettings(original);
  });

  it("puts an org with no plan on Channel through the admin route", async () => {
    gateway("free");
    expect(await placeProvisionedOrgPlan(ORG, DEX)).toEqual({
      status: "placed",
    });
    expect(PROVISIONED_ORG_PLAN_ID).toBe("channel");
    const [[url, init]] = writes() as [[string, RequestInit]];
    expect(url).toBe(`${GATEWAY}/api/admin/plans`);
    expect(new Headers(init.headers).get("authorization")).toBe(
      "Bearer admin-token",
    );
    expect(JSON.parse(String(init.body))).toEqual({
      orgId: ORG,
      planId: "channel",
      note: "channel account provision",
    });
  });

  it("reads the plan as Studio's server, so membership is not asked", async () => {
    gateway("free");
    await placeProvisionedOrgPlan(ORG, DEX);
    const read = fetchSpy.mock.calls.find(([url]) =>
      String(url).endsWith("/entitlements"),
    ) as [string, RequestInit];
    const headers = new Headers(read[1].headers);
    expect(headers.get("x-provision-key")).toBe("provision-key");
    expect(headers.get("authorization")).toMatch(/^Bearer ey/);
  });

  // The admin route upserts: writing Channel over a plan would replace it.
  it("leaves an org that already has a plan alone", async () => {
    for (const planId of ["channel", "starter", "business", "custom"]) {
      fetchSpy.mockReset();
      gateway(planId);
      expect(await placeProvisionedOrgPlan(ORG, DEX)).toEqual({
        status: "skipped",
        reason: "has_plan",
      });
      expect(writes()).toHaveLength(0);
    }
  });

  it("does nothing on a deployment with plans off", async () => {
    setGlobalSettings({ ...getSettings(), plansEnabled: false });
    expect(await placeProvisionedOrgPlan(ORG, DEX)).toEqual({
      status: "skipped",
      reason: "plans_disabled",
    });
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it("logs and returns, without throwing, when the plan can't be read", async () => {
    gateway(new Error("connection refused"));
    const result = await placeProvisionedOrgPlan(ORG, DEX);
    expect(result.status).toBe("failed");
    expect(writes()).toHaveLength(0);
    expect(String(errorSpy.mock.calls[0]?.[0])).toContain(
      "channel_account_plan_failed",
    );
  });

  it("logs and returns, without throwing, when the gateway refuses the write", async () => {
    gateway(
      "free",
      () => new Response(JSON.stringify({ error: "nope" }), { status: 500 }),
    );
    const result = await placeProvisionedOrgPlan(ORG, DEX);
    expect(result).toMatchObject({ status: "failed" });
    expect(String(errorSpy.mock.calls[0]?.[0])).toContain(
      "channel_account_plan_failed",
    );
  });

  it("fails, logged, when there is a gateway but no admin token", async () => {
    setGlobalSettings({ ...getSettings(), aiGatewayAdminToken: undefined });
    gateway("free");
    const result = await placeProvisionedOrgPlan(ORG, DEX);
    expect(result).toMatchObject({ status: "failed" });
    expect(writes()).toHaveLength(0);
  });
});
