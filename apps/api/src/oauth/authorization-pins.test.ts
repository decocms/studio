import { describe, expect, test } from "bun:test";
import { pkceS256Challenge } from "./authorization-pins";

describe("pkceS256Challenge", () => {
  test("is the unpadded base64url SHA-256 of the verifier, as clients send it", async () => {
    const verifier = "a".repeat(43);
    const digest = new Uint8Array(
      await crypto.subtle.digest("SHA-256", new TextEncoder().encode(verifier)),
    );
    const expected = btoa(String.fromCharCode(...digest))
      .replaceAll("+", "-")
      .replaceAll("/", "_")
      .replace(/=+$/, "");
    expect(pkceS256Challenge(verifier)).toBe(expected);
    expect(pkceS256Challenge(verifier)).not.toContain("=");
  });
});
