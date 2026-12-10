import { describe, expect, test } from "bun:test";
import {
  isReservedOrganizationSlug,
  RESERVED_ORGANIZATION_SLUGS,
} from "./organization-slugs";

describe("reserved organization slugs", () => {
  test("reserves every public first-segment namespace", () => {
    expect([...RESERVED_ORGANIZATION_SLUGS]).toEqual([
      ".well-known",
      "_admin",
      "_users",
      "api",
      "auth",
      "choose-editor",
      "cli",
      "cms",
      "commerce-onboarding",
      "connect-app",
      "connect-repo",
      "connect-wp",
      "dbos-queue-depth",
      "health",
      "hosted-run-pending",
      "login",
      "mcp",
      "metrics",
      "oauth",
      "oauth-proxy",
      "onboarding",
      "open-app",
      "org",
      "report",
      "reports-onboarding",
      "reset-password",
      "site-editor",
    ]);
    expect(isReservedOrganizationSlug(" Report ")).toBe(true);
    expect(isReservedOrganizationSlug("API")).toBe(true);
    expect(isReservedOrganizationSlug("_users")).toBe(true);
  });

  test("reserves cms: /api/cms/:site would shadow an org named cms", () => {
    expect(isReservedOrganizationSlug("cms")).toBe(true);
    expect(isReservedOrganizationSlug(" CMS ")).toBe(true);
    expect(isReservedOrganizationSlug("cms-team")).toBe(false);
  });

  test("does not reject similar organization slugs", () => {
    expect(isReservedOrganizationSlug("reports")).toBe(false);
    expect(isReservedOrganizationSlug("report-team")).toBe(false);
    expect(isReservedOrganizationSlug(undefined)).toBe(false);
  });
});
