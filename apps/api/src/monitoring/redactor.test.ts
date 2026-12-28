import { describe, expect, it } from "bun:test";
import { base64Replacer, RegexRedactor } from "./redactor";

const r = new RegexRedactor();

describe("RegexRedactor.redactString (single-pass)", () => {
  it("redacts each PII type with its label", () => {
    expect(r.redactString("ping user@example.com ok")).toBe(
      "ping [REDACTED:email] ok",
    );
    expect(r.redactString("token=abcdef0123456789ABCDEF")).toContain(
      "[REDACTED:api_key]",
    );
    expect(
      r.redactString(
        "tok eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjM0NTY3ODkwIn0.abc123",
      ),
    ).toContain("[REDACTED:jwt]");
    expect(r.redactString("card 4111 1111 1111 1111 end")).toBe(
      "card [REDACTED:credit_card] end",
    );
    expect(r.redactString("ssn 123-45-6789 end")).toBe(
      "ssn [REDACTED:ssn] end",
    );
  });

  it("redacts a phone number in the forms channels and people write it", () => {
    for (const phone of [
      "+5511999990000",
      "+55 11 99999-0000",
      "+55 (11) 99999-0000",
      "+1 415 555 0100",
      "+351 912 345 678",
      "(11) 99999-0000",
      "(415) 555-0100",
      "5511999990000",
      "551133330000",
    ]) {
      expect(r.redactString(`call ${phone} now`)).toBe(
        "call [REDACTED:phone] now",
      );
      expect(r.redactString(JSON.stringify({ to: phone }))).toBe(
        '{"to":"[REDACTED:phone]"}',
      );
    }
  });

  it("leaves other numbers alone, and JSON valid", () => {
    for (const text of [
      '{"at":1798045465000,"ean":"7891234567895","order":"1234567890123-01"}',
      '{"phone":5511999990000,"list":[5511999990000,5511999990000]}',
      "2026-12-23T17:34:11+00:00",
      "order 55119999900001",
      "q=shoes+1234567890",
    ]) {
      expect(r.redactString(text)).toBe(text);
    }
  });

  it("redacts multiple distinct hits in one string", () => {
    const out = r.redactString("a@b.co and 123-45-6789");
    expect(out).toBe("[REDACTED:email] and [REDACTED:ssn]");
  });

  it("redacts an Authorization: Bearer header without a colon after the token keyword", () => {
    expect(
      r.redactString("Authorization: Bearer abcdefghijklmnopqrstuvwxyz012345"),
    ).toBe("Authorization: [REDACTED:api_key]");
  });

  it("leaves clean text untouched", () => {
    expect(r.redactString("nothing sensitive here")).toBe(
      "nothing sensitive here",
    );
  });

  it("still redacts an over-long local part", () => {
    expect(r.redactString(`${"z".repeat(70)}@example.com`)).toBe(
      "[REDACTED:email]",
    );
  });

  it("stays linear on a long run of email-charset characters", () => {
    // The email alternative used to restart at every offset inside a run of
    // local-part characters, making a 64KB emit O(n^2) (~3s locally, timing
    // out CI) on the synchronous monitoring path. Doubling the input must
    // roughly double the cost, not quadruple it.
    // Best of three, so a scheduling hiccup on a loaded runner can't fail it.
    const measure = (n: number) => {
      const input = JSON.stringify({ query: "y".repeat(n) });
      let best = Infinity;
      for (let i = 0; i < 3; i++) {
        const start = performance.now();
        r.redactString(input);
        best = Math.min(best, performance.now() - start);
      }
      return best;
    };

    measure(4_000); // warm up the regex engine
    const small = measure(16_000);
    const large = measure(64_000);

    expect(large).toBeLessThan(Math.max(small * 8, 250));
  });

  it("redacts PII inside nested objects and keys via redact()", () => {
    const out = r.redact({ "owner@x.io": { note: "ping me@y.io" } });
    expect(JSON.stringify(out)).not.toContain("@");
    expect(JSON.stringify(out)).toContain("[REDACTED:email]");
  });
});

describe("base64Replacer", () => {
  const blob = Buffer.alloc(3000, 7).toString("base64");

  it("logs a file's base64 as its length, wherever it is nested", () => {
    expect(
      JSON.stringify(
        { tool: "send_message", arguments: { image: blob, text: "hi" } },
        base64Replacer,
      ),
    ).toBe(
      `{"tool":"send_message","arguments":{"image":"[base64 ${blob.length} chars]","text":"hi"}}`,
    );
  });

  it("leaves short values, URLs and other keys as they are", () => {
    const url = `https://example.com/${"a".repeat(300)}.png`;
    expect(
      JSON.parse(
        JSON.stringify(
          { image: "aGk=", embed: { image: url }, text: blob },
          base64Replacer,
        ),
      ),
    ).toEqual({ image: "aGk=", embed: { image: url }, text: blob });
  });
});
