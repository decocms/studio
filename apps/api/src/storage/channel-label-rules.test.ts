import { describe, expect, it } from "bun:test";
import { labelRuleValue } from "./channel-label-rules";

describe("labelRuleValue", () => {
  it("stores a domain in one form", () => {
    for (const typed of ["acme.com", " ACME.com ", "@acme.com"]) {
      expect(labelRuleValue("email_domain", typed)).toBe("acme.com");
    }
    expect(labelRuleValue("email_domain", "mail.acme.com.br")).toBe(
      "mail.acme.com.br",
    );
  });

  it("refuses what is not exactly one domain", () => {
    for (const typed of [
      "",
      "com",
      "*.acme.com",
      ".acme.com",
      "acme.com.",
      "acme.com,evil.com",
      "ana@acme.com",
      "https://acme.com",
      "acme%",
    ]) {
      expect(labelRuleValue("email_domain", typed), typed).toBeNull();
    }
  });

  it("stores an email in one form and refuses anything ambiguous", () => {
    expect(labelRuleValue("email", " Ana@ACME.com ")).toBe("ana@acme.com");
    for (const typed of [
      "acme.com",
      "@acme.com",
      "ana@acme",
      "ana@evil.com@acme.com",
      "Ana <ana@acme.com>",
      "ana@acme.com>",
      "bot@hooks.invalid",
    ]) {
      expect(labelRuleValue("email", typed), typed).toBeNull();
    }
  });
});
