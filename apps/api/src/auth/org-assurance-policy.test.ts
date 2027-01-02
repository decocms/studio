import { describe, expect, test } from "bun:test";
import {
  defaultOrgNameForUser,
  displayNameFromEmail,
  domainDisplayName,
  domainToOrgSlug,
  emailDomainOf,
  isCorporateEmailDomain,
  isDiscoverableDomainRecord,
  isDisposableEmail,
  isVerifiedCorporateUser,
} from "./org-assurance-policy";

describe("org assurance policy", () => {
  test("extracts and normalizes email domains", () => {
    expect(emailDomainOf("Ada@Deco.CX")).toBe("deco.cx");
    expect(emailDomainOf("ada")).toBeNull();
    expect(emailDomainOf("ada@")).toBeNull();
    expect(emailDomainOf("@deco.cx")).toBeNull();
  });

  test("flags disposable emails, including subdomains and any case", () => {
    expect(isDisposableEmail("x@sharklasers.com")).toBe(true);
    expect(isDisposableEmail("x@guerrillamailblock.com")).toBe(true);
    expect(isDisposableEmail("x@mail.sharklasers.com")).toBe(true);
    expect(isDisposableEmail(" X@SharkLasers.COM ")).toBe(true);
    expect(isDisposableEmail("ada@gmail.com")).toBe(false);
    expect(isDisposableEmail("ada@deco.cx")).toBe(false);
    expect(isDisposableEmail("not-an-email")).toBe(false);
  });

  test("classifies corporate domains by excluding generic providers", () => {
    expect(isCorporateEmailDomain("deco.cx")).toBe(true);
    expect(isCorporateEmailDomain("gmail.com")).toBe(false);
    expect(isCorporateEmailDomain("GOOGLEMAIL.COM")).toBe(false);
    expect(isCorporateEmailDomain("")).toBe(false);
  });

  test("excludes regional public and disposable providers", () => {
    for (const domain of ["uol.com.br", "yahoo.com.br", "qq.com", "web.de"]) {
      expect(isCorporateEmailDomain(domain)).toBe(false);
    }
    for (const domain of [
      "yopmail.com",
      "10minutemail.com",
      "trashmail.com",
      "inbox.yopmail.com",
    ]) {
      expect(isCorporateEmailDomain(domain)).toBe(false);
      expect(
        isVerifiedCorporateUser({ email: `a@${domain}`, emailVerified: true }),
      ).toBe(false);
    }
    expect(
      isVerifiedCorporateUser({ email: "a@acme.com", emailVerified: true }),
    ).toBe(true);
  });

  test("builds unique full-domain organization slugs", () => {
    expect(domainToOrgSlug("deco.cx")).toBe("deco-cx");
    expect(domainToOrgSlug("shop.example.com")).toBe("shop-example-com");
    expect(domainToOrgSlug(" ACME--Store.io ")).toBe("acme-store-io");
  });

  test("builds readable organization names from domains", () => {
    expect(domainDisplayName("deco.cx")).toBe("Deco");
    expect(domainDisplayName("shop.example.com")).toBe("Shop");
  });

  test("detects verified corporate users", () => {
    expect(
      isVerifiedCorporateUser({
        email: "admin@deco.cx",
        emailVerified: true,
      }),
    ).toBe(true);
    expect(
      isVerifiedCorporateUser({
        email: "admin@gmail.com",
        emailVerified: true,
      }),
    ).toBe(false);
    expect(
      isVerifiedCorporateUser({
        email: "admin@deco.cx",
        emailVerified: false,
      }),
    ).toBe(false);
  });

  test("derives display names from email local-parts", () => {
    expect(displayNameFromEmail("ada.lovelace@example.com")).toBe(
      "Ada Lovelace",
    );
    expect(displayNameFromEmail("grace_hopper+studio@example.com")).toBe(
      "Grace Hopper Studio",
    );
    expect(displayNameFromEmail("ALAN@example.com")).toBe("ALAN");
    expect(displayNameFromEmail("  katherine.johnson@example.com  ")).toBe(
      "Katherine Johnson",
    );
    expect(displayNameFromEmail("@example.com")).toBe("");
    expect(displayNameFromEmail("")).toBe("");
  });

  test("uses name first for generic default org names", () => {
    expect(
      defaultOrgNameForUser({
        email: "ada@example.com",
        name: "Ada Lovelace",
      }),
    ).toBe("Ada");
    expect(
      defaultOrgNameForUser({
        email: "no-name@example.com",
        name: null,
      }),
    ).toBe("no-name");
  });

  test("only treats verified request domain records as discoverable", () => {
    expect(
      isDiscoverableDomainRecord({
        verificationStatus: "verified",
        joinMode: "request",
      }),
    ).toBe(true);
    expect(
      isDiscoverableDomainRecord({
        verificationStatus: "verified",
        joinMode: "off",
      }),
    ).toBe(false);
    expect(
      isDiscoverableDomainRecord({
        verificationStatus: "pending",
        joinMode: "request",
      }),
    ).toBe(false);
  });
});
