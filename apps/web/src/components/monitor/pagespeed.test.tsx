import { setupComponentTest } from "../../../test/setup";
setupComponentTest();
import { afterAll, beforeEach, describe, expect, mock, test } from "bun:test";
import { fireEvent, render, waitFor, within } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { TooltipProvider } from "@decocms/ui/components/tooltip.tsx";
import type { PageSpeedResult } from "@decocms/shared/pagespeed";
import * as realConfig from "@/hooks/use-public-config";
import * as realSdk from "@/sdk";

const measured = (score: number): PageSpeedResult => ({
  status: "measured",
  url: "https://www.example.com/",
  measuredAt: new Date().toISOString(),
  score,
  metrics: {
    lcp: { value: 4200, score: 0.4 },
    cls: { value: 0.02, score: 1 },
    tbt: null,
    fcp: { value: 1900, score: 0.86 },
  },
  fixes: [{ id: "image-delivery-insight", savingsMs: 1200 }],
});

const state = {
  enabled: true,
  mobile: measured(48),
  desktop: measured(93),
  asked: [] as string[],
  /** Google takes its time: answers wait for this. */
  hold: Promise.resolve(),
};

const restore = { config: { ...realConfig }, sdk: { ...realSdk } };
const realFetch = globalThis.fetch;
afterAll(() => {
  globalThis.fetch = realFetch;
  mock.module("@/hooks/use-public-config", () => restore.config);
  mock.module("@/sdk", () => restore.sdk);
});
mock.module("@/hooks/use-public-config", () => ({
  ...restore.config,
  usePublicConfig: () => ({ pageSpeedEnabled: state.enabled }),
}));
mock.module("@/sdk", () => ({
  ...restore.sdk,
  useProjectContext: () => ({ org: { slug: "acme" }, locator: "acme/x" }),
}));
globalThis.fetch = (async (input: RequestInfo | URL) => {
  const url = String(input);
  state.asked.push(url);
  await state.hold;
  return Response.json(
    url.includes("strategy=desktop") ? state.desktop : state.mobile,
  );
}) as unknown as typeof fetch;

const { PageSpeed } = await import("./pagespeed");

beforeEach(() => {
  state.enabled = true;
  state.mobile = measured(48);
  state.desktop = measured(93);
  state.asked = [];
  state.hold = Promise.resolve();
});

const body = () => within(document.body);
const show = () =>
  render(
    <QueryClientProvider client={new QueryClient()}>
      <TooltipProvider>
        <PageSpeed site="store" />
      </TooltipProvider>
    </QueryClientProvider>,
  );

describe("Monitor › Performance › PageSpeed", () => {
  test("shows both scores, the phone's metrics and what to improve", async () => {
    show();
    expect(await body().findByLabelText("48 out of 100")).toBeTruthy();
    expect(await body().findByLabelText("93 out of 100")).toBeTruthy();
    expect(body().getByText("Serve lighter images")).toBeTruthy();
    expect(
      body().getByRole("button", {
        name: "Can make the page up to 1.2 s faster",
      }).textContent,
    ).toBe("−1.2 s");
    expect(
      body()
        .getByRole("button", { name: /Mobile/ })
        .getAttribute("aria-pressed"),
    ).toBe("true");
  });

  test("a metric says what it means when tapped", async () => {
    show();
    fireEvent.click(await body().findByRole("button", { name: /^LCP/ }));
    expect((await body().findByRole("tooltip")).textContent).toContain(
      "largest item on the screen",
    );
  });

  test("the report link follows the device picked", async () => {
    show();
    await body().findByLabelText("93 out of 100");
    fireEvent.click(body().getByRole("button", { name: /Desktop/ }));
    const href = body()
      .getByRole("link", { name: "Open Google's report" })
      .getAttribute("href");
    expect(href).toContain("form_factor=desktop");
  });

  test("says why there is no score, and tries again", async () => {
    state.mobile = { status: "failed", reason: "blocked" };
    show();
    expect(await body().findByText(/blocks Google's test/)).toBeTruthy();
    state.mobile = measured(70);
    const { promise, resolve } = Promise.withResolvers<void>();
    state.hold = promise;
    fireEvent.click(body().getByRole("button", { name: "Try again" }));
    expect(await body().findByText(/Google is testing the page/)).toBeTruthy();
    resolve();
    expect(await body().findByLabelText("70 out of 100")).toBeTruthy();
  });

  test("measuring again asks for a fresh result and replaces the scores", async () => {
    show();
    await body().findByLabelText("48 out of 100");
    state.mobile = measured(61);
    fireEvent.click(body().getByRole("button", { name: "Measure again" }));
    expect(await body().findByLabelText("61 out of 100")).toBeTruthy();
    expect(state.asked.filter((u) => u.includes("fresh=1"))).toHaveLength(2);
  });

  test("a failed new measurement keeps the last score", async () => {
    show();
    await body().findByLabelText("48 out of 100");
    state.mobile = { status: "failed", reason: "quota" };
    fireEvent.click(body().getByRole("button", { name: "Measure again" }));
    await waitFor(() =>
      expect(state.asked.filter((u) => u.includes("fresh=1"))).toHaveLength(2),
    );
    expect(body().getByLabelText("48 out of 100")).toBeTruthy();
  });

  test("without a key, shows nothing and asks nothing", () => {
    state.enabled = false;
    const { container } = show();
    expect(container.textContent).toBe("");
    expect(state.asked).toEqual([]);
  });
});
