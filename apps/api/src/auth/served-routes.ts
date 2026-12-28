/**
 * The Better Auth routes Studio serves under `/api/auth/`. The library mounts
 * many more: every plugin brings its own, and an upgrade can add some. Any
 * other request gets the app's 404 before it reaches the library (app.ts), so
 * a new route stays closed until someone adds it here.
 *
 * A route belongs here when a browser, an OAuth client or a link in an e-mail
 * calls it. Server code calls `auth.api.*` and needs no route. Some things
 * have one way in, Studio's own, and their library routes stay off the list:
 * API keys (the API_KEY_* tools), creating and editing roles (the
 * ORGANIZATION_ROLE_* tools) and the admin plugin (`/api/_admin/*`, which
 * checks the deployment admin allowlist on every request; the plugin's own
 * routes don't).
 *
 * `api/index.integration.test.ts` compares this list with the library.
 */
export const SERVED_AUTH_ROUTES = [
  // Login page. Which methods work depends on the AUTH_* settings.
  "POST /sign-in/social",
  "GET /callback/:id",
  "POST /sign-in/sso",
  "GET /sso/callback/:providerId",
  "POST /sign-in/email",
  "POST /sign-up/email",
  "POST /request-password-reset",
  "POST /reset-password",
  "POST /email-otp/send-verification-otp",
  "POST /sign-in/email-otp",
  "POST /sign-in/magic-link",
  // Where a failed callback sends the browser.
  "GET /error",

  // Links sent by e-mail.
  "GET /reset-password/:token",
  "GET /magic-link/verify",

  // Connect links sent to a channel account (channel-claim-sign-in.ts).
  "POST /channel-claim/sign-in",

  // The signed-in user's session and profile.
  "GET /get-session",
  "POST /sign-out",
  "POST /update-user",
  // The "Stop impersonation" button. It needs no admin permission.
  "POST /admin/stop-impersonating",

  // Passkeys: sign-in on the login page, the rest on the profile page.
  "GET /passkey/generate-authenticate-options",
  "POST /passkey/verify-authentication",
  "GET /passkey/generate-register-options",
  "POST /passkey/verify-registration",
  "GET /passkey/list-user-passkeys",
  "POST /passkey/delete-passkey",

  // Organization screens: the org list, settings, members, invitations and
  // roles. The first two go through org-invitation-fence.ts.
  "GET /organization/get-full-organization",
  "GET /organization/list-invitations",
  "GET /organization/list",
  "GET /organization/list-members",
  "GET /organization/list-roles",
  "GET /organization/list-user-invitations",
  "GET /organization/get-invitation",
  "POST /organization/create",
  "POST /organization/update",
  "POST /organization/invite-member",
  "POST /organization/cancel-invitation",
  "POST /organization/accept-invitation",
  "POST /organization/reject-invitation",
  "POST /organization/remove-member",
  "POST /organization/update-member-role",
  "POST /organization/delete-role",

  // OAuth for the CLI and MCP clients: every endpoint the discovery documents
  // advertise. `authorize` and `token` go through mcp-oauth-compat.ts, which
  // also serves the old `/mcp/*` paths. First-party apps verify Studio's
  // tokens with the keys at `/jwks`.
  "GET /oauth2/authorize",
  "POST /oauth2/authorize",
  "POST /oauth2/token",
  "POST /oauth2/register",
  "POST /oauth2/introspect",
  "POST /oauth2/revoke",
  "GET /oauth2/userinfo",
  "POST /oauth2/userinfo",
  "GET /oauth2/end-session",
  "POST /oauth2/end-session",
  "GET /jwks",
  // Not advertised: the consent page and the end-session page post here.
  "POST /oauth2/consent",
  "POST /oauth2/end-session/confirm",
] as const;

const AUTH_BASE_PATH = "/api/auth";

/** The whole list as one pattern. `:param` is one path segment. */
const SERVED_ROUTE = new RegExp(
  `^(${SERVED_AUTH_ROUTES.join("|").replace(/:\w+/g, "[^/]+")})$`,
);

/**
 * Whether `request` is for a route on the list. The path is read as the
 * library's router reads it: not decoded, and different with a trailing or
 * doubled slash. It must also be `routedPath`, the one Hono matched, so a
 * handler app.ts mounts for a route runs for that route and no other.
 */
export function isServedAuthRoute(
  request: Request,
  routedPath: string,
): boolean {
  const { pathname } = new URL(request.url);
  return (
    pathname === routedPath &&
    pathname.startsWith(`${AUTH_BASE_PATH}/`) &&
    SERVED_ROUTE.test(
      `${request.method} ${pathname.slice(AUTH_BASE_PATH.length)}`,
    )
  );
}
