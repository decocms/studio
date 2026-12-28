/**
 * Organization slugs claimed by public first-segment routes.
 *
 * Studio's authenticated shell lives at `/$org`, so a public route such as
 * `/report/:domain` shadows every organization sub-route under the same first
 * segment. Keep this guard at the Better Auth boundary so direct auth API
 * calls, MCP tools, onboarding, and future clients cannot bypass it.
 */
export const RESERVED_ORGANIZATION_SLUGS: ReadonlySet<string> = new Set([
  ".well-known",
  "_admin",
  "_users",
  "api",
  "auth",
  "choose-editor",
  "cli",
  // `/api/cms/:site` (the hosted CMS) shadows `/api/cms/...` of an org `cms`.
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

export function isReservedOrganizationSlug(slug: unknown): boolean {
  return (
    typeof slug === "string" &&
    RESERVED_ORGANIZATION_SLUGS.has(slug.trim().toLowerCase())
  );
}
