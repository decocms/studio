import { describe, expect, test } from "bun:test";
import {
  classifyRunFailure,
  GENERIC_RUN_FAILURE,
} from "./classify-run-failure";

describe("classifyRunFailure", () => {
  test("the 402 that killed most production runs", () => {
    const real =
      "Error: API Error: 402 This request requires more credits, or fewer " +
      "max_tokens. You requested up to 64000 tokens, but can only afford 47750.";
    expect(classifyRunFailure(real).kind).toBe("credits");
    expect(classifyRunFailure("[CREDITS] out of balance").kind).toBe("credits");
  });

  test("credits beats the generic API-error pattern that also matches", () => {
    // Order in the table decides; the specific kind has to win.
    expect(
      classifyRunFailure("Error: API Error: 402 requires more credits").kind,
    ).toBe("credits");
  });

  test("a rejected linked plan is its own kind, not a model error", () => {
    // What dispatch reports when a member's linked Copilot token stopped
    // working: the marker plus the provider's 401, which alone reads as
    // `model_error`.
    const text =
      "[PLAN_AUTH] Your linked GitHub Copilot plan was rejected: its token " +
      "expired or was revoked. Provider error: harness_crashed: Failed to " +
      "authenticate. API Error: 401 unauthorized: token authentication failed.";
    const result = classifyRunFailure(text);
    expect(result.kind).toBe("plan_auth");
    expect(result.reason).toMatch(/re-link it in Settings/);
  });

  test("a 401 without the plan marker stays a model error", () => {
    // The org's own key failing is not the member's plan: dispatch only adds
    // the marker when the run used a plan credential.
    expect(
      classifyRunFailure(
        "Failed to authenticate. API Error: 401 unauthorized: token authentication failed.",
      ).kind,
    ).toBe("model_error");
  });

  test("classifies the other shapes seen in production", () => {
    const cases: Array<[string, string]> = [
      [
        "Error: [SANDBOX_UNREACHABLE] the sandbox stream broke mid-run",
        "sandbox_unreachable",
      ],
      ["Error: cancelled: run cancelled", "cancelled"],
      ["Error: Overloaded.", "overloaded"],
      ["429 Too Many Requests", "overloaded"],
      ["Error: API Error: 500 upstream", "model_error"],
    ];
    for (const [text, kind] of cases) {
      expect(classifyRunFailure(text).kind).toBe(kind);
    }
  });

  test("the bare abort-signal message is a timeout, not a generic error", () => {
    // Verbatim from thread 3a3d9465: an AbortSignal.timeout DOMException that
    // reached the user unwrapped and classified as nothing.
    expect(classifyRunFailure("Error: The operation timed out.").kind).toBe(
      "timeout",
    );
    expect(classifyRunFailure("fetch failed: ETIMEDOUT").kind).toBe("timeout");
  });

  test("a timeout that names a more specific cause keeps that kind", () => {
    // "timed out" is a phrase almost any failure can carry in passing, so the
    // timeout pattern is last: it must never re-bucket a run that a named
    // cause already classified — `failure_kind` is what analytics GROUP BY.
    const cases: Array<[string, string]> = [
      ["Daemon unreachable: The operation timed out.", "sandbox_unreachable"],
      ["cancelled: run cancelled because the sandbox timed out", "cancelled"],
      ["API Error: 500 upstream provider timed out", "model_error"],
      ["429 rate limited after the request timed out", "overloaded"],
      ["context length exceeded; the retry timed out", "context_length"],
    ];
    for (const [text, kind] of cases) {
      expect(classifyRunFailure(text).kind).toBe(kind);
    }
  });

  test("unrecognized text keeps exactly today's behavior", () => {
    for (const text of ["something new", "", "   ", null, undefined]) {
      expect(classifyRunFailure(text)).toEqual({ ...GENERIC_RUN_FAILURE });
    }
  });

  test("every kind carries a distinct human reason", () => {
    const texts = [
      "requires more credits",
      "[SANDBOX_UNREACHABLE] x",
      "Error: The operation timed out.",
      "cancelled: run cancelled",
      "Overloaded.",
      "exceeds the maximum context length",
      "API Error: 500 provider",
      "[PLAN_AUTH] Your linked Claude plan was rejected",
      "unrecognized",
    ];
    const seen = texts.map((t) => classifyRunFailure(t));
    for (const r of seen) expect(r.reason.length).toBeGreaterThan(10);
    const byKind = new Map(seen.map((r) => [r.kind, r.reason]));
    expect(new Set(byKind.values()).size).toBe(byKind.size);
  });
});
