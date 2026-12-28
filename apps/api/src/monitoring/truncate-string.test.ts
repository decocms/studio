import { describe, it, expect } from "bun:test";
import { stringifyTruncated, truncateString } from "./truncate-string";

describe("truncateString", () => {
  it("should return short strings unchanged", () => {
    const s = JSON.stringify({ hello: "world" });
    expect(truncateString(s, 1024)).toBe(s);
  });

  it("should truncate strings exceeding maxBytes", () => {
    const s = "x".repeat(200);
    const result = truncateString(s, 100);
    expect(Buffer.byteLength(result, "utf8")).toBeLessThanOrEqual(100);
    expect(result).toContain("... [TRUNCATED]");
  });

  it("should handle exact boundary without truncation", () => {
    const s = JSON.stringify({ a: 1 });
    const len = Buffer.byteLength(s, "utf8");
    expect(truncateString(s, len)).toBe(s);
  });

  it("should handle empty string", () => {
    expect(truncateString("", 100)).toBe("");
  });

  it("should not split multi-byte UTF-8 characters", () => {
    // Each emoji is 4 bytes in UTF-8
    const s = "\u{1F600}".repeat(50); // 200 bytes
    const result = truncateString(s, 100);
    expect(Buffer.byteLength(result, "utf8")).toBeLessThanOrEqual(100);
    // Verify no partial character by re-encoding
    expect(Buffer.from(result, "utf8").toString("utf8")).toBe(result);
  });

  it("should use default maxBytes of 64KB", () => {
    const s = "x".repeat(100_000);
    const result = truncateString(s);
    expect(Buffer.byteLength(result, "utf8")).toBeLessThanOrEqual(65_536);
    expect(result).toContain("... [TRUNCATED]");
  });

  it("should use most of the budget (not wastefully small)", () => {
    const s = "x".repeat(200);
    const result = truncateString(s, 100);
    // Should use at least 50% of budget
    expect(Buffer.byteLength(result, "utf8")).toBeGreaterThan(50);
  });
});

describe("stringifyTruncated", () => {
  it("matches JSON.stringify when the value fits", () => {
    const value = { a: 1, b: [true, null, "x"], c: { d: "e" } };
    expect(stringifyTruncated(value, undefined, 1024)).toBe(
      JSON.stringify(value),
    );
  });

  it("applies the replacer", () => {
    expect(
      stringifyTruncated({ a: "secret" }, (k, v) => (k === "a" ? "***" : v)),
    ).toBe('{"a":"***"}');
  });

  it("cuts a huge string within maxBytes and marks it", () => {
    const result = stringifyTruncated(
      { text: "x".repeat(1_000_000) },
      undefined,
      100,
    );
    expect(Buffer.byteLength(result, "utf8")).toBeLessThanOrEqual(100);
    expect(result).toEndWith("... [TRUNCATED]");
  });

  it("marks a cut even when the kept part is short", () => {
    const result = stringifyTruncated(
      Array.from({ length: 50 }, () => 1),
      undefined,
      30,
    );
    expect(Buffer.byteLength(result, "utf8")).toBeLessThanOrEqual(30);
    expect(result).toEndWith("... [TRUNCATED]");
  });

  it("stops visiting a large result once the budget is spent", () => {
    let visits = 0;
    const rows = Array.from({ length: 200_000 }, (_, i) => ({
      id: i,
      name: `row ${i}`,
    }));
    const result = stringifyTruncated(
      { rows },
      (_k, v) => {
        visits++;
        return v;
      },
      1024,
    );
    expect(Buffer.byteLength(result, "utf8")).toBeLessThanOrEqual(1024);
    expect(result).toEndWith("... [TRUNCATED]");
    expect(visits).toBeLessThan(5_000);
  });
});
