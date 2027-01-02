import { isDisposableEmailDomain } from "disposable-email-domains-js";

/**
 * Public email providers that never count as a company domain.
 */
const GENERIC_EMAIL_DOMAINS = new Set([
  "gmail.com",
  "googlemail.com",
  "outlook.com",
  "hotmail.com",
  "live.com",
  "yahoo.com",
  "yahoo.co.uk",
  "icloud.com",
  "me.com",
  "mac.com",
  "aol.com",
  "protonmail.com",
  "proton.me",
  "zoho.com",
  "yandex.com",
  "mail.com",
  "gmx.com",
  "gmx.net",
  "tutanota.com",
  "fastmail.com",
  "aim.com",
  "aol.co.uk",
  "aol.com.br",
  "aol.de",
  "aol.fr",
  "bol.com.br",
  "gmx.at",
  "gmx.ch",
  "gmx.de",
  "hotmail.co.uk",
  "hotmail.com.br",
  "hotmail.es",
  "hotmail.fr",
  "hotmail.it",
  "ig.com.br",
  "inbox.ru",
  "libero.it",
  "live.co.uk",
  "live.com.br",
  "mail.ru",
  "msn.com",
  "naver.com",
  "outlook.com.br",
  "outlook.es",
  "outlook.fr",
  "pm.me",
  "protonmail.ch",
  "qq.com",
  "rambler.ru",
  "terra.com.br",
  "uol.com.br",
  "web.de",
  "yahoo.com.ar",
  "yahoo.com.br",
  "yahoo.com.mx",
  "yahoo.de",
  "yahoo.es",
  "yahoo.fr",
  "yahoo.it",
  "yandex.ru",
  "ymail.com",
  "zohomail.com",
  "126.com",
  "163.com",
]);

export interface EmailUserLike {
  email: string;
  emailVerified?: boolean | null;
  name?: string | null;
}

export interface DomainRecordLike {
  joinMode: "off" | "request";
  verificationStatus: "pending" | "verified";
}

export function emailDomainOf(email: string): string | null {
  const [localPart, domain, ...extraParts] = email.trim().split("@");

  if (!localPart || !domain || extraParts.length > 0) {
    return null;
  }

  return domain.toLowerCase();
}

export function isDisposableEmail(email: string): boolean {
  const domain = emailDomainOf(email);
  // The package also matches subdomains of listed domains.
  return !!domain && isDisposableEmailDomain(domain);
}

export function isCorporateEmailDomain(domain: string): boolean {
  const normalizedDomain = domain.trim().toLowerCase();

  return (
    normalizedDomain.length > 0 &&
    !GENERIC_EMAIL_DOMAINS.has(normalizedDomain) &&
    !isDisposableEmailDomain(normalizedDomain)
  );
}

export function isVerifiedCorporateUser(user: EmailUserLike): boolean {
  const domain = emailDomainOf(user.email);

  return (
    user.emailVerified === true && !!domain && isCorporateEmailDomain(domain)
  );
}

export function domainToOrgSlug(domain: string): string {
  return domain
    .toLowerCase()
    .trim()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "");
}

export function domainDisplayName(domain: string): string {
  const [firstLabel = ""] = domain.trim().toLowerCase().split(".");
  const name = firstLabel
    .split(/[^a-z0-9]+/)
    .filter(Boolean)
    .map((part) => part.charAt(0).toUpperCase() + part.slice(1))
    .join(" ");

  return name || "Workspace";
}

/**
 * Derives a human display name from an email local-part, e.g.
 * `ana.ribeiro@example.com` -> "Ana Ribeiro".
 *
 * Used to backfill `user.name` at signup for flows that never collect one
 * (email OTP, magic link, email/password), so invited members don't render
 * as "Unknown". Returns "" when nothing usable can be derived, so callers
 * can fall back to leaving the name empty.
 */
export function displayNameFromEmail(email: string): string {
  const [localPart = ""] = email.trim().split("@");

  return localPart
    .split(/[^a-zA-Z0-9]+/)
    .filter(Boolean)
    .map((part) => part.charAt(0).toUpperCase() + part.slice(1))
    .join(" ");
}

export function defaultOrgNameForUser(user: EmailUserLike): string {
  const firstName = user.name?.trim().split(/\s+/)[0];

  if (firstName) {
    return firstName;
  }

  const [localPart] = user.email.trim().split("@");

  return localPart || "Workspace";
}

export function isDiscoverableDomainRecord(record: DomainRecordLike): boolean {
  return record.verificationStatus === "verified" && record.joinMode !== "off";
}
