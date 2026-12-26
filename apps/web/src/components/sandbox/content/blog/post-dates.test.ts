import { describe, expect, test } from "bun:test";
import {
  formatPostDay,
  localDay,
  maskPostDayInput,
  normalizePostDates,
  parsePostDay,
  postDateError,
  toPostDay,
} from "./post-dates";

const SP = "America/Sao_Paulo";

describe("toPostDay", () => {
  test("a bare day is itself", () => {
    expect(toPostDay("2026-10-21")).toBe("2026-10-21");
  });

  test("midnight UTC is the day the old date field picked", () => {
    expect(toPostDay("2026-10-21T00:00:00.000Z", SP)).toBe("2026-10-21");
    expect(toPostDay("2026-10-21T00:00:00Z", "Asia/Tokyo")).toBe("2026-10-21");
  });

  test("any other instant is its day in the zone", () => {
    expect(toPostDay("2026-12-16T20:04:25.984Z", SP)).toBe("2026-12-16");
    expect(toPostDay("2026-12-17T01:30:00.000Z", SP)).toBe("2026-12-16");
    expect(toPostDay("2026-10-21T09:00:00-03:00", SP)).toBe("2026-10-21");
  });

  test("a date-time without offset is its date part", () => {
    expect(toPostDay("2026-10-21T23:59")).toBe("2026-10-21");
  });

  test("anything else is not a day", () => {
    for (const v of [
      "",
      "2026-02-30",
      "2026-13-01",
      "21/10/2026",
      "Invalid Date",
      undefined,
      null,
      20261021,
    ]) {
      expect(toPostDay(v)).toBeNull();
    }
  });
});

describe("display", () => {
  test("formats and parses DD/MM/YYYY", () => {
    expect(formatPostDay("2026-10-21")).toBe("21/10/2026");
    expect(formatPostDay("2026-10-21T00:00:00.000Z")).toBe("21/10/2026");
    expect(formatPostDay("nope")).toBe("");
    expect(parsePostDay("21/10/2026")).toBe("2026-10-21");
    expect(parsePostDay("1/2/2026")).toBe("2026-02-01");
    expect(parsePostDay("31/02/2026")).toBeNull();
    expect(parsePostDay("21/10/26")).toBeNull();
  });

  test("masks typing", () => {
    expect(maskPostDayInput("2")).toBe("2");
    expect(maskPostDayInput("2110")).toBe("21/10");
    expect(maskPostDayInput("21102026")).toBe("21/10/2026");
    expect(maskPostDayInput("21/10/2026999")).toBe("21/10/2026");
    expect(maskPostDayInput("ab")).toBe("");
  });

  test("localDay is the local calendar day", () => {
    expect(localDay(new Date(2026, 0, 5, 23, 59))).toBe("2026-01-05");
  });
});

describe("postDateError", () => {
  test("refuses an update before the publication", () => {
    expect(
      postDateError({ date: "2026-10-21", dateModified: "2026-10-20" }),
    ).toBe("modifiedBeforePublished");
  });

  test("accepts the same day, a later one, or none", () => {
    expect(
      postDateError({ date: "2026-10-21", dateModified: "2026-10-21" }),
    ).toBeNull();
    expect(
      postDateError({ date: "2026-10-21", dateModified: "2026-12-16" }),
    ).toBeNull();
    expect(postDateError({ date: "2026-10-21" })).toBeNull();
    expect(postDateError({ date: "", dateModified: "2026-01-01" })).toBeNull();
  });

  describe("against the post as saved", () => {
    // A legacy save stamp, before a publication day planned ahead.
    const legacy = {
      title: "P",
      date: "2026-12-20",
      dateModified: "2026-12-16T20:04:25.984Z",
    };

    test("a post nobody changed the dates of opens and saves", () => {
      expect(postDateError(legacy, legacy)).toBeNull();
      expect(postDateError({ ...legacy, title: "Edited" }, legacy)).toBeNull();
    });

    test("the dates stored as days are still the saved ones", () => {
      expect(
        postDateError({ ...legacy, dateModified: "2026-12-16" }, legacy),
      ).toBeNull();
    });

    test("a changed date that leaves the update first is refused", () => {
      expect(postDateError({ ...legacy, date: "2026-12-21" }, legacy)).toBe(
        "modifiedBeforePublished",
      );
      expect(
        postDateError({ ...legacy, dateModified: "2026-12-18" }, legacy),
      ).toBe("modifiedBeforePublished");
    });

    test("fixing or clearing the update day is accepted", () => {
      expect(
        postDateError({ ...legacy, dateModified: "2026-12-20" }, legacy),
      ).toBeNull();
      expect(postDateError({ ...legacy, dateModified: "" }, legacy)).toBeNull();
    });
  });
});

describe("normalizePostDates", () => {
  test("stores ISO values as bare days", () => {
    expect(
      normalizePostDates({
        date: "2026-10-21T00:00:00.000Z",
        dateModified: "2026-10-22T00:00:00.000Z",
        title: "T",
      }),
    ).toEqual({ date: "2026-10-21", dateModified: "2026-10-22", title: "T" });
  });

  test("returns the same object when nothing changes", () => {
    const payload = { date: "2026-10-21", dateModified: "" };
    expect(normalizePostDates(payload)).toBe(payload);
  });

  test("leaves an invalid value for the person to fix", () => {
    expect(normalizePostDates({ date: "soon" })).toEqual({ date: "soon" });
  });
});
