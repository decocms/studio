import { describe, expect, it } from "bun:test";
import {
  API_KEY_MIN_EXPIRES_IN_SECONDS,
  capExpiresInToParent,
} from "./api-key-expiry";

const NOW = Date.parse("2026-01-01T00:00:00Z");
const DAY = 86_400;
const parentIn = (seconds: number) => new Date(NOW + seconds * 1000);

describe("capExpiresInToParent", () => {
  it("returns the request unchanged without a parent expiry", () => {
    expect(capExpiresInToParent(7 * DAY, undefined, NOW)).toBe(7 * DAY);
    expect(capExpiresInToParent(undefined, undefined, NOW)).toBeUndefined();
  });

  it("cuts a longer or never-ending lifetime to just before the parent's end", () => {
    const parent = parentIn(10 * DAY);
    expect(capExpiresInToParent(30 * DAY, parent, NOW)).toBe(10 * DAY - 1);
    expect(capExpiresInToParent(undefined, parent, NOW)).toBe(10 * DAY - 1);
  });

  it("keeps a shorter lifetime", () => {
    expect(capExpiresInToParent(DAY, parentIn(10 * DAY), NOW)).toBe(DAY);
  });

  it("rounds a fractional remainder down", () => {
    const parent = new Date(NOW + 10 * DAY * 1000 + 999);
    expect(capExpiresInToParent(undefined, parent, NOW)).toBe(10 * DAY - 1);
  });

  it("allows exactly the minimum lifetime, and refuses below it", () => {
    const atMinimum = parentIn(API_KEY_MIN_EXPIRES_IN_SECONDS + 1);
    expect(capExpiresInToParent(undefined, atMinimum, NOW)).toBe(
      API_KEY_MIN_EXPIRES_IN_SECONDS,
    );
    for (const parent of [
      parentIn(API_KEY_MIN_EXPIRES_IN_SECONDS),
      parentIn(0),
      parentIn(-DAY),
      new Date(Number.NaN),
    ]) {
      expect(() => capExpiresInToParent(DAY, parent, NOW)).toThrow(
        "would outlive it",
      );
    }
  });
});
