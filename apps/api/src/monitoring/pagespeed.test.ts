import {
  afterAll,
  afterEach,
  beforeEach,
  describe,
  expect,
  setSystemTime,
  spyOn,
  test,
} from "bun:test";
import {
  clearPageSpeedCache,
  pageSpeedFailure,
  parsePageSpeed,
  readPageSpeed,
} from "./pagespeed";

const answer = (score = 0.32) => ({
  lighthouseResult: {
    categories: { performance: { score } },
    audits: {
      "largest-contentful-paint": { score: 0, numericValue: 10884.6 },
      "cumulative-layout-shift": { score: 0.9, numericValue: 0.0996 },
      "total-blocking-time": { score: 0.25, numericValue: 1055 },
      "first-contentful-paint": { score: 0.02, numericValue: 6795 },
      "cache-insight": { score: 0, metricSavings: { FCP: 0, LCP: 600 } },
      "render-blocking-insight": { score: 0, metricSavings: { FCP: 850 } },
      "image-delivery-insight": { score: 0.5, metricSavings: { LCP: 0 } },
      "lcp-discovery-insight": { score: 0, metricSavings: { LCP: 0 } },
      // A layout shift saving is a score, never milliseconds.
      "unsized-images": { score: 0.6, metricSavings: { CLS: 0.2 } },
      "unused-javascript": { score: 0.5, metricSavings: { LCP: 90 } },
      // Passed, not applicable and unknown audits are not suggestions.
      "font-display-insight": { score: 1 },
      "third-parties-insight": { score: null },
      "brand-new-insight": { score: 0, metricSavings: { LCP: 9000 } },
    },
  },
});

const failure = (message: string) => ({ error: { message } });

const fetchSpy = spyOn(globalThis, "fetch");
const errorSpy = spyOn(console, "error");

function reply(...replies: { status?: number; body: unknown }[]) {
  for (const { status = 200, body } of replies) {
    fetchSpy.mockResolvedValueOnce(Response.json(body, { status }));
  }
}
const askedUrls = () =>
  fetchSpy.mock.calls.map(([url]) =>
    new URL(String(url)).searchParams.get("url"),
  );

beforeEach(() => {
  clearPageSpeedCache();
  fetchSpy.mockReset();
  errorSpy.mockReset();
  errorSpy.mockImplementation(() => {});
});
afterEach(() => {
  setSystemTime();
});
afterAll(() => {
  fetchSpy.mockRestore();
  errorSpy.mockRestore();
});

describe("parsePageSpeed", () => {
  const at = "2026-12-30T12:00:00.000Z";

  test("reads the score, the metrics and the fixes that save the most", () => {
    const result = parsePageSpeed(answer(), "https://example.com/", at);
    expect(result?.score).toBe(32);
    expect(result?.metrics.lcp).toEqual({ value: 10884.6, score: 0 });
    expect(result?.fixes).toEqual([
      { id: "render-blocking-insight", savingsMs: 850 },
      { id: "cache-insight", savingsMs: 600 },
      { id: "unused-javascript", savingsMs: 90 },
      { id: "lcp-discovery-insight", savingsMs: null },
      { id: "image-delivery-insight", savingsMs: null },
    ]);
  });

  test("a metric Lighthouse couldn't compute is null", () => {
    const body = {
      lighthouseResult: {
        categories: { performance: { score: 1 } },
        audits: { "largest-contentful-paint": { score: null } },
      },
    };
    const result = parsePageSpeed(body, "https://example.com/", at);
    expect(result?.metrics.lcp).toBeNull();
    expect(result?.fixes).toEqual([]);
  });

  test("an answer without a score is not a measurement", () => {
    expect(parsePageSpeed(null, "https://example.com/", at)).toBeNull();
    expect(
      parsePageSpeed(
        {
          lighthouseResult: {
            categories: { performance: { score: null } },
            audits: {},
          },
        },
        "https://example.com/",
        at,
      ),
    ).toBeNull();
  });
});

describe("pageSpeedFailure", () => {
  test.each([
    [429, failure("Quota exceeded"), "quota"],
    [
      400,
      failure(
        "Lighthouse returned error: ERRORED_DOCUMENT_REQUEST. (Status code: 403)",
      ),
      "blocked",
    ],
    [
      400,
      failure("Lighthouse returned error: FAILED_DOCUMENT_REQUEST."),
      "unreachable",
    ],
    [500, failure("Lighthouse returned error: NO_FCP."), "error"],
    [502, null, "error"],
  ] as const)("HTTP %p reads as its cause", (status, body, reason) => {
    expect(pageSpeedFailure(status, body).reason).toBe(reason);
  });
});

describe("readPageSpeed", () => {
  const opts = { apiKey: "test-key" };

  test("keeps a result for a day, per device", async () => {
    setSystemTime(new Date("2026-12-30T12:00:00Z"));
    reply({ body: answer() }, { body: answer(0.8) }, { body: answer(0.5) });
    await readPageSpeed("example.com", "mobile", opts);
    await readPageSpeed("example.com", "mobile", opts);
    expect(fetchSpy).toHaveBeenCalledTimes(1);
    expect(await readPageSpeed("example.com", "desktop", opts)).toMatchObject({
      score: 80,
    });
    setSystemTime(new Date("2026-12-31T12:00:01Z"));
    expect(await readPageSpeed("example.com", "mobile", opts)).toMatchObject({
      score: 50,
    });
  });

  test("measuring again skips a kept result, but not one just taken", async () => {
    setSystemTime(new Date("2026-12-30T12:00:00Z"));
    reply({ body: answer() }, { body: answer(0.9) });
    const fresh = { ...opts, fresh: true };
    await readPageSpeed("example.com", "mobile", opts);
    await readPageSpeed("example.com", "mobile", fresh);
    expect(fetchSpy).toHaveBeenCalledTimes(1);
    setSystemTime(new Date("2026-12-30T12:06:00Z"));
    expect(await readPageSpeed("example.com", "mobile", fresh)).toMatchObject({
      score: 90,
    });
  });

  test("concurrent readers share one measurement", async () => {
    reply({ body: answer() });
    const [a, b] = await Promise.all([
      readPageSpeed("example.com", "mobile", opts),
      readPageSpeed("example.com", "mobile", opts),
    ]);
    expect(a).toBe(b);
    expect(fetchSpy).toHaveBeenCalledTimes(1);
  });

  test("tries the host with www when Google can't open it", async () => {
    reply(
      { status: 400, body: failure("FAILED_DOCUMENT_REQUEST") },
      { body: answer() },
    );
    expect(await readPageSpeed("example.com", "mobile", opts)).toMatchObject({
      status: "measured",
      url: "https://www.example.com/",
    });
    expect(askedUrls()).toEqual([
      "https://example.com/",
      "https://www.example.com/",
    ]);
  });

  test("a failure isn't kept, and a block isn't tried on another host", async () => {
    reply(
      { status: 400, body: failure("Status code: 403") },
      { body: answer() },
    );
    expect(await readPageSpeed("example.com", "mobile", opts)).toEqual({
      status: "failed",
      reason: "blocked",
    });
    expect(fetchSpy).toHaveBeenCalledTimes(1);
    expect(await readPageSpeed("example.com", "mobile", opts)).toMatchObject({
      status: "measured",
    });
  });

  test("a network error fails without throwing, and the key stays out of the URL", async () => {
    fetchSpy.mockRejectedValueOnce(new Error("timed out"));
    expect(await readPageSpeed("example.com", "mobile", opts)).toEqual({
      status: "failed",
      reason: "error",
    });
    expect(String(fetchSpy.mock.calls[0]?.[0])).not.toContain("test-key");
  });
});
