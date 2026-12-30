import { setupComponentTest } from "../../../test/setup";
setupComponentTest();
import { afterAll, describe, expect, test } from "bun:test";
import { render, within } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { SiteTelemetryMonitor } from "./monitor-v8-tab";

const realFetch = globalThis.fetch;
afterAll(() => {
  globalThis.fetch = realFetch;
});

const PERIOD = {
  requests: 1000,
  errors5xx: 5,
  errorRate: 0.005,
  p50Ms: 40,
  p95Ms: 200,
  cacheHitRate: 0.9,
};

function renderSite(summary: unknown) {
  globalThis.fetch = (async (input: RequestInfo | URL) =>
    Response.json(
      String(input).includes("view=summary")
        ? summary
        : { available: true, data: null },
    )) as unknown as typeof fetch;
  render(
    <QueryClientProvider client={new QueryClient()}>
      <SiteTelemetryMonitor
        base="/api/acme/monitor/store"
        site="store"
        afterTiles={<div data-testid="after" />}
      />
    </QueryClientProvider>,
  );
  return within(document.body);
}

describe("Monitor › Performance of a v8 site", () => {
  test("draws what follows the tiles between them and the charts", async () => {
    const body = renderSite({
      available: true,
      data: { current: PERIOD, previous: PERIOD, perSecond: 1 },
    });
    const after = (text: HTMLElement) =>
      text.compareDocumentPosition(body.getByTestId("after")) &
      Node.DOCUMENT_POSITION_FOLLOWING;
    expect(after((await body.findAllByText("Requests"))[0]!)).toBeTruthy();
    expect(after(await body.findByText("Slowest pages"))).toBeFalsy();
  });

  test("keeps it when the site has no numbers", async () => {
    const body = renderSite({
      available: true,
      data: null,
      reason: "no_requests",
    });
    expect(await body.findByTestId("after")).toBeTruthy();
  });
});
