import { afterEach, describe, expect, it, spyOn } from "bun:test";
import * as clickhouse from "./clickhouse-analytics";
import { pageviewsByDay, pageviewsByDayOrNull } from "./pageviews";

const spies: { mockRestore: () => void }[] = [];
afterEach(() => {
  for (const spy of spies.splice(0)) spy.mockRestore();
});

function warehouse(configured: boolean, rows: () => Promise<unknown[]>) {
  const query = spyOn(clickhouse, "analyticsQuery").mockImplementation(
    rows as never,
  );
  spies.push(
    query,
    spyOn(clickhouse, "isAnalyticsConfigured").mockReturnValue(configured),
    spyOn(console, "error").mockImplementation(() => {}),
  );
  return query;
}

describe("pageviewsByDay", () => {
  it("maps each day to a number, though ClickHouse sends strings", async () => {
    const query = warehouse(true, async () => [
      { bucket: "2026-12-01", pageviews_total: "1200" },
      { bucket: "2026-12-02", pageviews_total: 5 },
    ]);
    const days = await pageviewsByDay(["a", "b"], "2026-12-01", "2026-12-02");
    expect([...days]).toEqual([
      ["2026-12-01", 1200],
      ["2026-12-02", 5],
    ]);
    expect(query.mock.calls[0]?.[1]).toEqual({
      sites: ["a", "b"],
      since: "2026-12-01",
      until: "2026-12-02",
    });
  });

  it("asks nothing for an empty selection", async () => {
    const query = warehouse(true, async () => []);
    expect((await pageviewsByDay([], "2026-12-01", "2026-12-02")).size).toBe(0);
    expect(query).not.toHaveBeenCalled();
  });
});

describe("pageviewsByDayOrNull", () => {
  const read = () => pageviewsByDayOrNull(["a"], "2026-12-01", "2026-12-02");

  it("is null without a warehouse or when the read fails, never zero", async () => {
    warehouse(false, async () => []);
    expect(await read()).toBeNull();
    for (const spy of spies.splice(0)) spy.mockRestore();
    warehouse(true, async () => {
      throw new Error("ACCESS_DENIED");
    });
    expect(await read()).toBeNull();
  });

  it("is null when no tracker has a row for the period", async () => {
    warehouse(true, async () => []);
    expect(await read()).toBeNull();
  });

  it("keeps a day a tracker measured as zero", async () => {
    warehouse(true, async () => [{ bucket: "2026-12-01", pageviews_total: 0 }]);
    expect([...((await read()) ?? [])]).toEqual([["2026-12-01", 0]]);
  });
});
