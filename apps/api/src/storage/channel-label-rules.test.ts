import { describe, expect, it } from "bun:test";
import { isSharedMailDomain, labelRuleValue } from "./channel-label-rules";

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

  it("writes an accented domain the way mail does", () => {
    expect(labelRuleValue("email_domain", "Café.example")).toBe(
      "xn--caf-dma.example",
    );
    expect(labelRuleValue("email", "ana@café.example")).toBe(
      "ana@xn--caf-dma.example",
    );
    // A look-alike letter is another domain.
    expect(labelRuleValue("email_domain", "\u0430cme.com")).not.toBe(
      "acme.com",
    );
  });

  it("knows the domains anyone can have an address at", () => {
    for (const typed of ["Gmail.com", "@outlook.com", "yahoo.com.br"]) {
      const value = labelRuleValue("email_domain", typed) ?? "";
      expect(isSharedMailDomain(value), typed).toBe(true);
    }
    expect(isSharedMailDomain("acme.com")).toBe(false);
  });

  it("keeps a +tag: it is another address", () => {
    expect(labelRuleValue("email", "ana+work@acme.com")).toBe(
      "ana+work@acme.com",
    );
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
