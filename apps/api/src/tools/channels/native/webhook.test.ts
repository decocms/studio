import { describe, expect, test } from "bun:test";
import { createHmac } from "node:crypto";
import {
  DELIVERY_TOLERANCE_MS,
  deliveryKey,
  hmacSha256Matches,
  isFreshDelivery,
} from "./webhook";

const SECRET = "whsec_example";
const BODY = '{"type":"message","text":"hi"}';
const sign = (secret: string, body: string) =>
  createHmac("sha256", secret).update(body).digest("hex");

describe("hmacSha256Matches", () => {
  test("accepts the signature over the exact bytes, in either case", () => {
    expect(hmacSha256Matches(SECRET, BODY, sign(SECRET, BODY))).toBe(true);
    expect(
      hmacSha256Matches(SECRET, BODY, sign(SECRET, BODY).toUpperCase()),
    ).toBe(true);
  });

  test("refuses another body, another secret, no secret, and what isn't a hex digest", () => {
    const good = sign(SECRET, BODY);
    expect(hmacSha256Matches(SECRET, `${BODY} `, good)).toBe(false);
    expect(hmacSha256Matches("other", BODY, good)).toBe(false);
    expect(hmacSha256Matches("", BODY, sign("", BODY))).toBe(false);
    for (const received of [
      "",
      good.slice(0, -1),
      `${good}0`,
      `sha256=${good}`,
      `${good.slice(0, -1)}g`,
    ]) {
      expect(hmacSha256Matches(SECRET, BODY, received), received).toBe(false);
    }
  });
});

describe("deliveryKey", () => {
  test("keeps a short plain id, trimmed", () => {
    expect(deliveryKey("dlv_01:abc.def-9")).toBe("dlv_01:abc.def-9");
    expect(deliveryKey("  dlv_1 ")).toBe("dlv_1");
  });

  test("hashes a long or unusual id, the same way each time", () => {
    const long = "x".repeat(129);
    for (const id of [long, "has space", "slash/id", "é"]) {
      expect(deliveryKey(id), id).toMatch(/^[0-9a-f]{64}$/);
      expect(deliveryKey(id)).toBe(deliveryKey(id));
    }
    expect(deliveryKey(long)).not.toBe(deliveryKey("x".repeat(130)));
  });
});

describe("isFreshDelivery", () => {
  const now = new Date("2026-01-01T12:00:00Z");
  const at = (offsetMs: number) => new Date(now.getTime() + offsetMs);

  test("takes a delivery with no signed timestamp", () => {
    expect(isFreshDelivery(undefined, now)).toBe(true);
  });

  test("takes one within 5 minutes of now, either way", () => {
    for (const offset of [0, DELIVERY_TOLERANCE_MS, -DELIVERY_TOLERANCE_MS]) {
      expect(isFreshDelivery(at(offset), now), String(offset)).toBe(true);
    }
  });

  test("refuses one further away, either way, and an invalid date", () => {
    expect(isFreshDelivery(at(DELIVERY_TOLERANCE_MS + 1), now)).toBe(false);
    expect(isFreshDelivery(at(-DELIVERY_TOLERANCE_MS - 1), now)).toBe(false);
    expect(isFreshDelivery(new Date(Number.NaN), now)).toBe(false);
  });
});
