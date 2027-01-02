/**
 * Better Auth Configuration for deco Studio
 *
 * Provides:
 * - MCP OAuth 2.1 server (via the OAuth provider plugin, see mcp-oauth.ts)
 * - API Key management (via API Key plugin)
 * - Role-based access control (via Admin plugin)
 *
 * Configuration comes from AUTH_* environment variables (see auth-env.ts).
 */

import { JWT_PLUGIN_OPTIONS } from "./jwt-plugin-options";
import { randomBytes } from "crypto";
import { getSettings } from "../settings";
import { getToolsByCategory } from "@decocms/shared/tools/registry-metadata";
import { apiKey } from "@better-auth/api-key";
import { oauthProvider } from "@better-auth/oauth-provider";
import { passkey } from "@better-auth/passkey";
import { sso } from "@better-auth/sso";
import { organization } from "better-auth/plugins";
import { betterAuth, BetterAuthOptions } from "better-auth";
import {
  admin as adminPlugin,
  jwt,
  magicLink,
  OrganizationOptions,
} from "better-auth/plugins";
import { emailOTP } from "better-auth/plugins/email-otp";
import { APIError } from "better-auth/api";
import { AUTH_IP_ADDRESS_OPTIONS } from "./client-ip";
import { mcpOAuthBeforeHook } from "./mcp-consent";
import { mcpOAuthProviderOptions } from "./mcp-oauth";
import { mcpSession } from "./mcp-session";
import {
  API_KEY_SCHEMA_OPTIONS,
  ORGANIZATION_SCHEMA_OPTIONS,
} from "./schema-options";
import {
  adminAc as systemAdminAc,
  defaultRoles as systemDefaultRoles,
} from "better-auth/plugins/admin/access";
import { defaultStatements } from "better-auth/plugins/organization/access";

import { getConfig } from "@/core/config";
import { posthog } from "@/posthog";
import { getBaseUrl } from "@/core/server-constants";
import { createAccessControl, Role } from "better-auth/plugins/access";
import { getDb, getDatabaseUrl, getDbDialect } from "../database";
import { MAX_ROLES_PER_ORGANIZATION } from "../storage/organization-roles";
import { findOrgByPreviousSlug } from "../core/org-previous-slug";
import { createEmailOtpConfig } from "./email-otp";
import { createEmailSender, findEmailProvider } from "./email-providers";
import { emailButton, emailParagraph, emailTemplate } from "./email-template";
import { createMagicLinkConfig } from "./magic-link";
import { createPasskeyConfig } from "./passkey";
import {
  CHANNEL_CLAIM_SIGN_IN_PATH,
  channelClaimSignIn,
} from "./channel-claim-sign-in";
import { seedOrgDb } from "./org";
import { assertRoleList, roleEntryGuard } from "./role-entries";
import { hoistOrgLogo } from "./hoist-org-logo";
import { identifyAuthenticatedUser } from "./posthog-identify";
import {
  BOT_ROLE,
  type BuiltinRole,
  hasBotRole,
} from "@decocms/shared/auth/roles";
import { isReservedBotEmail } from "@decocms/shared/auth/bot-account";
import { addDexToNewOrg } from "./bot-role";
import { API_KEY_MAX_EXPIRES_IN_DAYS } from "./api-key-expiry";
import { apiKeyForSessionCall } from "./api-key-permissions";
import { getBuiltinRoleStatements } from "./builtin-role-permission";
import { createSSOConfig } from "./sso";
import {
  displayNameFromEmail,
  isDisposableEmail,
} from "./org-assurance-policy";
import {
  ensureUserOrganization,
  type AuthOrganizationApi,
} from "./ensure-user-organization";
import { isReservedOrganizationSlug } from "@decocms/shared/organization-slugs";
import { rejectOrganizationSlugChange } from "./reject-slug-change";

function rejectReservedOrganizationSlug(slug: unknown): void {
  if (!isReservedOrganizationSlug(slug)) return;
  throw new APIError("BAD_REQUEST", {
    message: `Organization slug "${String(slug).trim()}" is reserved by Studio`,
  });
}

const allTools = Object.values(getToolsByCategory())
  .map((tool) => tool.map((t) => t.name))
  .flat();
const statement = { ...defaultStatements, self: ["*", ...allTools] };

const ac = createAccessControl(statement);

// Single source of truth for built-in role → statement. The in-memory Flow 2
// matcher (`builtin-role-permission.ts`) consumes the SAME builder, so the
// org-plugin roles below and the in-memory resolution cannot drift.
const builtinRoleStatements = getBuiltinRoleStatements(allTools);

// The role-creating built-in roles (owner/admin) must enumerate every `self`
// tool, not just `["*"]`. Better Auth's access-control `authorize()` matches
// actions literally — `["*"]` authorizes only a request for the literal action
// "*", NOT specific tools. Runtime checks bypass this for owner/admin, but
// Better Auth's own `create-role`/`update-role` endpoints gate the *creator* on
// whether they hold each permission they grant; with `self: ["*"]` an owner is
// reported as "missing self:SOME_TOOL". Settings → Roles saves through
// ORGANIZATION_ROLE_CREATE/UPDATE instead, since those endpoints also reject
// any resource outside `ac` (a connection id, `models`, `projects`).
//
// `user`'s `self` is exactly USER_ROLE_TOOLS — the gated tools granted to every
// member beyond basic-usage (empty by default; see registry-metadata). It is
// enforced at runtime: only owner/admin bypass (see ADMIN_ROLES), so this grant
// IS consulted. It must NEVER contain `"*"` — `createBoundAuthClient` falls back
// to a `{ self: ["*"] }` wildcard probe when the exact check misses, and a `"*"`
// here would satisfy it and hand every member full access (the bypass we removed).
// Specific tool names match only via the exact check. A member otherwise gets
// only basic-usage (granted out-of-band in AccessControl) plus connection-scoped
// grants, and can't create roles (the role tools are owner/admin-only).
// `user` spreads `memberAc` (the org plugin's member role), NOT `adminAc`. These
// org statements (organization/member/invitation/team/ac) gate Better Auth's
// native org-plugin endpoints — not MCP tools, which our AccessControl checks on
// `self`/connection buckets. `adminAc` grants org:update + member/invitation/team
// management; spreading it here would let a plain member manage the org via those
// endpoints. `memberAc` grants only `ac: ["read"]` (read roles for the UI).
//
// All four statements come from `getBuiltinRoleStatements` so the runtime
// org-plugin roles and the in-memory Flow 2 matcher share one definition.
// `getBuiltinRoleStatements` returns the loose `Permission` shape
// (Record<string,string[]>); `newRole` wants the statement's literal `Subset`
// type. The runtime values are exactly the statements compiled into `ac`, so
// cast the argument to the parameter type — the result cast to `Role` is the
// same one the original inline definitions used.
type NewRoleArg = Parameters<typeof ac.newRole>[0];

const user = ac.newRole(builtinRoleStatements.user as NewRoleArg) as Role;

const admin = ac.newRole(builtinRoleStatements.admin as NewRoleArg) as Role;

const owner = ac.newRole(builtinRoleStatements.owner as NewRoleArg) as Role;

// Static so every org's bot gets the same grant from code; listing it here also
// makes Better Auth refuse a custom role named `bot` and ignore a stale row.
const bot = ac.newRole(builtinRoleStatements[BOT_ROLE] as NewRoleArg) as Role;

/**
 * The base URL's origin. It is the `iss` the JWT plugin signs with by default
 * and the issuer the removed mcp() plugin advertised, so MCP clients keep
 * finding the authorization server at `/.well-known/oauth-authorization-server`.
 */
function oauthIssuer(): string | undefined {
  try {
    return new URL(getBaseUrl()).origin;
  } catch {
    // An invalid base URL (tests without PORT) keeps the plugin's default.
    return undefined;
  }
}

const scopes = Object.values(getToolsByCategory())
  .map((tool) => tool.map((t) => `self:${t.name}`))
  .flat();

/**
 * Deployment admin user IDs, resolved lazily from `deploymentAdminEmails` by
 * the `/api/_admin/*` middleware (apps/api/src/api/routes/admin.ts) on each
 * verified admin's first request. Better Auth's admin plugin shallow-spreads
 * the options object it's given at plugin-init time, so `adminUserIds` below
 * keeps a reference to THIS array — `hasPermission` (better-auth 1.7.30,
 * plugins/admin/has-permission.mjs) reads `options.adminUserIds.includes(id)`
 * at call time, so pushing here is visible immediately. Push-only and
 * per-process: it rebuilds empty on every restart, so revocation (removing an
 * email from config) is exactly as fresh as a restart. Re-verify this note on
 * any better-auth upgrade that touches the admin plugin's options handling.
 *
 * IMPORTANT: this makes the id a full admin for the ENTIRE admin plugin, so the
 * raw `/api/auth/admin/*` HTTP surface (set-role, set-user-password, ...) must
 * stay off the list in served-routes.ts — everything the dashboard needs goes
 * through the curated `/api/_admin/*` routes, which call `auth.api.*`
 * in-process and re-check the email allowlist on every request.
 */
const deploymentAdminUserIds: string[] = [];

/**
 * Register a verified, allowlisted operator's id for the raw admin-plugin
 * privilege (see above). The `/api/_admin/*` middleware calls this on each such
 * request; the grant logic and the shallow-spread caveat live here in one place
 * rather than the route poking the module array directly. Push-only + deduped.
 */
/** Whether `userId` holds the admin-plugin privilege granted above. */
export function isGrantedDeploymentAdmin(userId: string): boolean {
  return deploymentAdminUserIds.includes(userId);
}

/** The admin plugin's `adminRoles`. */
export const ADMIN_PLUGIN_ROLES = ["admin", "owner"];

export function grantDeploymentAdmin(userId: string): void {
  if (!deploymentAdminUserIds.includes(userId)) {
    deploymentAdminUserIds.push(userId);
  }
}

export const authConfig = getConfig().auth;

let sendInvitationEmail: OrganizationOptions["sendInvitationEmail"] = undefined;

// Configure invitation emails if provider is set
if (
  authConfig.inviteEmailProviderId &&
  authConfig.emailProviders &&
  authConfig.emailProviders.length > 0
) {
  const inviteProvider = findEmailProvider(
    authConfig.emailProviders,
    authConfig.inviteEmailProviderId,
  );

  if (inviteProvider) {
    const sendEmail = createEmailSender(inviteProvider);

    sendInvitationEmail = async (data) => {
      const inviterName = data.inviter.user?.name || data.inviter.user?.email;
      const acceptUrl = `${getBaseUrl()}/auth/accept-invitation?invitationId=${data.invitation.id}&redirectTo=/${data.organization.slug}`;

      await sendEmail({
        to: data.email,
        subject: `You've been invited to join ${data.organization.name}`,
        html: emailTemplate({
          preheader: `${inviterName} has invited you to join ${data.organization.name} on deco Studio.`,
          heading: "You've been invited",
          subheading: `<strong>${inviterName}</strong> has invited you to join <strong>${data.organization.name}</strong> on deco Studio.`,
          body: emailButton("Accept invitation", acceptUrl),
          footnote:
            "If you weren\u2019t expecting an invitation, you can safely ignore this email.",
        }),
      });
    };
  }
}

// Configure password reset emails if provider is set
let sendResetPassword:
  | NonNullable<BetterAuthOptions["emailAndPassword"]>["sendResetPassword"]
  | undefined = undefined;

export let resetPasswordEnabled = false;

if (
  authConfig.resetPasswordEmailProviderId &&
  authConfig.emailProviders &&
  authConfig.emailProviders.length > 0
) {
  const resetProvider = findEmailProvider(
    authConfig.emailProviders,
    authConfig.resetPasswordEmailProviderId,
  );

  if (resetProvider) {
    const sendEmail = createEmailSender(resetProvider);
    resetPasswordEnabled = true;

    sendResetPassword = async ({ user, url }) => {
      await sendEmail({
        to: user.email,
        subject: "Reset your password",
        html: emailTemplate({
          preheader:
            "We received a request to reset the password on your deco Studio account.",
          heading: "Reset your password",
          subheading:
            "We received a password reset request for your account. Click the button below to choose a new password.",
          body:
            emailButton("Reset password", url) +
            emailParagraph(
              "This link expires in 24\u00a0hours. If you didn\u2019t request a password reset, no action is needed.",
              true,
            ),
          footnote:
            "If you didn\u2019t request a password reset, you can safely ignore this email.",
        }),
      });
    };
  }
}

/**
 * A channel account's provisional user belongs to the one org Studio made
 * for it: a second would stop a person from taking that org over
 * (`ChannelTakeoverBlockedError`, `member_elsewhere`).
 */
async function refuseSecondOrg(
  user: { id: string; email?: string | null },
  organizationId?: string,
): Promise<void> {
  if (!isReservedBotEmail(user.email)) return;
  const other = await getDb()
    .db.selectFrom("member")
    .select("organizationId")
    .where("userId", "=", user.id)
    .$if(!!organizationId, (q) =>
      q.where("organizationId", "!=", organizationId ?? ""),
    )
    .executeTakeFirst();
  if (other) {
    throw new APIError("FORBIDDEN", {
      message: "This account can't join another organization.",
    });
  }
}

/**
 * Keeps the plugin list a tuple. Better Auth 1.7 infers plugin types (the
 * organization fields on the session, its server API) only from a tuple; an
 * array variable widens to a union of plugins and loses them.
 */
function pluginTuple<T extends unknown[]>(...items: T): T {
  return items;
}

const plugins = pluginTuple(
  // Organization plugin for multi-tenant organization management
  // https://www.better-auth.com/docs/plugins/organization
  organization({
    // Seats are unlimited on every plan; Better Auth otherwise caps at 100. It
    // is also its default page size for listMembers / getFullOrganization.
    // Rides the plans flag so merging this changes nothing until plans ship.
    ...(getSettings().plansEnabled && {
      membershipLimit: Number.MAX_SAFE_INTEGER,
    }),
    organizationHooks: {
      // `organizationCreation.afterCreate` before Better Auth 1.7, which
      // dropped that option.
      afterCreateOrganization: async (data) => {
        await seedOrgDb(data.organization.id, data.member.userId);
        await addDexToNewOrg(
          getDb().db,
          authOrganizationApi,
          data.organization.id,
          data.member.userId,
        );
      },
      // However it's added (a tool, an invitation, a join request).
      beforeAddMember: async ({ member, user }) => {
        assertRoleList(member.role);
        await refuseSecondOrg(user, member.organizationId);
      },
      // Setting a role replaces all of a member's roles; a bot's are Studio's
      // to set, and losing `bot` would quietly strip its grants.
      beforeUpdateMemberRole: async ({ member, newRole }) => {
        assertRoleList(newRole);
        if (hasBotRole(member.role) && !hasBotRole(newRole)) {
          throw new APIError("BAD_REQUEST", {
            message: "A bot member keeps its bot role; Studio manages it.",
          });
        }
      },
      // Studio adds a bot to every org and keeps it there.
      beforeRemoveMember: async ({ member }) => {
        if (hasBotRole(member.role)) {
          throw new APIError("BAD_REQUEST", {
            message: "Bot members can't be removed; Studio manages them.",
          });
        }
      },
      beforeCreateInvitation: async ({ invitation }) => {
        assertRoleList(invitation.role);
      },
      beforeAcceptInvitation: async ({ invitation, user }) => {
        await refuseSecondOrg(user, invitation.organizationId);
      },
      // This is the canonical creation boundary: it also covers direct calls
      // to Better Auth's /organization/create endpoint, not only Studio's UI
      // and MCP tool wrappers.
      beforeCreateOrganization: async ({ organization, user }) => {
        await refuseSecondOrg(user);
        rejectReservedOrganizationSlug(organization.slug);
        // A renamed org's old slug still routes to it; a new org must not take it over.
        if (
          organization.slug &&
          (await findOrgByPreviousSlug(getDb().db, organization.slug))
        ) {
          throw new APIError("BAD_REQUEST", {
            message: "Organization slug is already taken.",
          });
        }
      },
      // Keep base64 logos out of the org row (they bloat every
      // organization.list response). Mirrors `backfill-assets
      // --target organizations`; raster only — SVG stays inline.
      beforeUpdateOrganization: async ({ organization, member }) => {
        // Better Auth allows slug changes directly, so creation-only
        // validation could otherwise be bypassed by renaming an existing org.
        rejectReservedOrganizationSlug(organization.slug);

        // Studio's ORGANIZATION_UPDATE tool and settings UI never send a
        // slug, but this endpoint is also reachable directly
        // (authClient.organization.update) — reject any attempt to change
        // it there too, so the slug stays immutable regardless of caller.
        if (typeof organization.slug === "string") {
          const current = await getDb()
            .db.selectFrom("organization")
            .select("slug")
            .where("id", "=", member.organizationId)
            .executeTakeFirst();
          if (current) {
            rejectOrganizationSlugChange(current.slug, organization.slug);
          }
        }

        const logo = organization.logo;
        if (typeof logo !== "string" || !logo.startsWith("data:")) return;
        const hoisted = await hoistOrgLogo(member.organizationId, logo);
        if (hoisted === logo) return;
        return { data: { ...organization, logo: hoisted } };
      },
    },
    ac,
    creatorRole: "owner",
    allowUserToCreateOrganization: true, // Users can create organizations by default
    dynamicAccessControl: {
      ...ORGANIZATION_SCHEMA_OPTIONS.dynamicAccessControl,
      maximumRolesPerOrganization: MAX_ROLES_PER_ORGANIZATION,
    },
    roles: {
      user,
      admin,
      owner,
      [BOT_ROLE]: bot,
    },
    sendInvitationEmail,
    invitationExpiresIn: 7 * 24 * 60 * 60, // 7 days (Better Auth default is 48h)
  }),

  // OAuth 2.1 authorization server for MCP clients and the CLI
  // https://www.better-auth.com/docs/plugins/oauth-provider
  // Endpoints live under /api/auth/oauth2/*; the old /api/auth/mcp/* paths
  // are rewritten to them in api/routes/mcp-oauth-compat.ts.
  oauthProvider(mcpOAuthProviderOptions(scopes)),

  // `auth.api.getMcpSession`, which the removed mcp() plugin provided.
  mcpSession(),

  // API Key plugin for direct tool access
  // https://www.better-auth.com/docs/plugins/api-key
  apiKey({
    ...API_KEY_SCHEMA_OPTIONS,
    enableMetadata: true,
    maximumNameLength: 64,
    keyExpiration: {
      minExpiresIn: 5 / 1440, // 5 minutes in days (default is 1 day)
      maxExpiresIn: API_KEY_MAX_EXPIRES_IN_DAYS,
      // No `defaultExpiresIn`: org default-connection tokens and webhook
      // trigger keys must not expire. API_KEY_CREATE applies its own default.
    },
    enableSessionForAPIKeys: true,
    customAPIKeyGetter: apiKeyForSessionCall,
    // No `defaultPermissions`: every key is created with an explicit scope (the
    // API_KEY_CREATE tool requires `permissions`, and the internal minters pass
    // their own). A key is authorized solely by its allowlist — see
    // auth/api-key-permissions.ts. A key with no allowlist grants nothing.
    rateLimit: {
      enabled: false,
    },
  }),

  // Admin plugin for system-level super-admins
  // https://www.better-auth.com/docs/plugins/admin
  adminPlugin({
    defaultRole: "user",
    adminRoles: ADMIN_PLUGIN_ROLES,
    roles: {
      ...systemDefaultRoles,
      owner: systemAdminAc,
    },
    adminUserIds: deploymentAdminUserIds,
  }),

  // JWT plugin for issuing tokens with custom payloads
  // https://www.better-auth.com/docs/plugins/jwt
  // Used by proxy routes to issue short-lived tokens with connection metadata
  // The OAuth provider takes its issuer from here; without it the issuer would
  // be `<base>/api/auth`. The JWT plugin's own default is this same origin.
  jwt({
    ...JWT_PLUGIN_OPTIONS,
    jwt: { ...JWT_PLUGIN_OPTIONS.jwt, issuer: oauthIssuer() },
  }),

  sso({
    ...(authConfig.ssoConfig ? createSSOConfig(authConfig.ssoConfig) : {}),
    // Self-service `/sso/register` would let any user add a global IdP; org SSO uses its own routes.
    providersLimit: 0,
  }),

  ...(authConfig.magicLinkConfig?.enabled &&
  authConfig.emailProviders &&
  authConfig.emailProviders.length > 0
    ? [
        magicLink(
          createMagicLinkConfig(
            authConfig.magicLinkConfig,
            authConfig.emailProviders,
          ),
        ),
      ]
    : []),

  ...(authConfig.emailOtpConfig?.enabled &&
  authConfig.emailProviders &&
  authConfig.emailProviders.length > 0
    ? [
        emailOTP(
          createEmailOtpConfig(
            authConfig.emailOtpConfig,
            authConfig.emailProviders,
          ),
        ),
      ]
    : []),

  ...(authConfig.passkey.enabled
    ? [passkey(createPasskeyConfig(getBaseUrl()))]
    : []),

  // A provisional user's one way in: a connect link sent to its account.
  channelClaimSignIn(),

  // Role entries on Better Auth's own role routes name one role each.
  roleEntryGuard(),
);

const databaseUrl = getDatabaseUrl();

// Get dialect without creating the full Kysely instance
// Better Auth can use the dialect directly
const database = getDbDialect(databaseUrl);

/**
 * Better Auth instance with MCP, API Key, and Admin plugins
 */
const baseUrl = getBaseUrl();

// Build trusted origins: include both localhost and 127.0.0.1 variants
export function getTrustedOrigins(): string[] {
  const origins = [baseUrl];
  try {
    const url = new URL(baseUrl);
    if (url.hostname === "localhost") {
      origins.push(baseUrl.replace("localhost", "127.0.0.1"));
    } else if (url.hostname === "127.0.0.1") {
      origins.push(baseUrl.replace("127.0.0.1", "localhost"));
    }
  } catch {
    // baseUrl may be invalid during tests when PORT is not set
  }
  return origins;
}

const settings = getSettings();

// Falling back to a fixed string baked into this open-source repo would let
// anyone who forgets to set BETTER_AUTH_SECRET run with a publicly-known
// session/cookie signing secret. Generate a random one instead (same
// trade-off as STUDIO_JWT_SECRET in ./jwt.ts): not persistent across
// restarts, but never a known constant.
const authSecret =
  settings.betterAuthSecret ||
  (() => {
    console.warn(
      "BETTER_AUTH_SECRET not set - generating a random secret (not persistent across restarts)",
    );
    return randomBytes(32).toString("base64");
  })();

export const auth = betterAuth({
  secret: authSecret,

  // customAPIKeyGetter probes every `Authorization: Bearer …` as an API key,
  // so OAuth tokens, studio JWTs and stale keys routinely miss and Better Auth
  // logs an ERROR + full source-mapped stack on each one — flooding prod logs.
  // Drop only that expected 401; forward everything else with the same format.
  logger: {
    log: (level, message, ...args) => {
      if (level === "error" && message.includes("validate API key")) return;
      // Better Auth performs OAuth redirects by *throwing* an APIError with a
      // 3xx status (e.g. "FOUND"/302 + Set-Cookie). A successful login is not
      // a failure — drop these so they don't masquerade as errors in prod logs.
      if (
        level === "error" &&
        args.some((a) => {
          const code = (a as { statusCode?: unknown } | null)?.statusCode;
          return typeof code === "number" && code >= 300 && code < 400;
        })
      ) {
        return;
      }
      const line = `${new Date().toISOString()} ${level.toUpperCase()} [Better Auth]: ${message}`;
      if (level === "error") console.error(line, ...args);
      else if (level === "warn") console.warn(line, ...args);
      else console.log(line, ...args);
    },
  },

  // Base URL for OAuth - will be overridden by request context
  baseURL: baseUrl,

  trustedOrigins: getTrustedOrigins(),

  // Better Auth can use the dialect directly
  database,

  advanced: {
    database: {
      // The default of 100 truncated `organization.list` for large memberships.
      defaultFindManyLimit: 500,
      // Better Auth 1.7 checks on first use that every table and column its
      // config expects exists, and fails all auth requests if one is missing.
      // Off for the release that moves to 1.7, so a mismatch the migration
      // didn't catch degrades one feature instead of all logins. Turn it back
      // on once that release has run in production
      // (the 1.7 upgrade PR's deploy plan has the follow-up).
      validateSchema: false,
    },
    // Client IP for rate-limit keys and session.ipAddress. See client-ip.ts.
    ipAddress: AUTH_IP_ADDRESS_OPTIONS,
  },

  // Auth providers from AUTH_* env vars
  socialProviders: authConfig.socialProviders,

  // Automatic account linking for SSO providers
  ...(authConfig.ssoConfig && {
    account: {
      accountLinking: {
        trustedProviders: [authConfig.ssoConfig.providerId],
      },
    },
  }),

  emailAndPassword: {
    enabled: authConfig.emailAndPassword.enabled,
    // Drop all of a user's sessions on reset so a pre-existing session can't outlive it.
    revokeSessionsOnPasswordReset: true,
    ...(sendResetPassword && { sendResetPassword }),
  },

  // Disable rate limiting in development (set DISABLE_RATE_LIMIT=true)
  // Must be AFTER authConfig spread to ensure it takes precedence
  rateLimit: {
    enabled: !settings.disableRateLimit,
    window: 60,
    max: 10000, // Very high limit as fallback
    // Tighten email-send + reset/OTP endpoints the default special rules (sign-in/sign-up/change-*) miss, so the high global fallback can't bomb emails or brute reset/OTP codes.
    customRules: {
      "/request-password-reset": { window: 60, max: 5 },
      "/reset-password": { window: 60, max: 10 },
      "/email-otp/send-verification-otp": { window: 60, max: 5 },
      "/email-otp/request-password-reset": { window: 60, max: 5 },
      "/email-otp/reset-password": { window: 60, max: 10 },
      "/email-otp/verify-email": { window: 60, max: 10 },
      "/sign-in/email-otp": { window: 60, max: 10 },
      "/sign-in/magic-link": { window: 60, max: 5 },
      "/passkey/verify-authentication": { window: 60, max: 10 },
      "/two-factor/send-otp": { window: 60, max: 5 },
      [CHANNEL_CLAIM_SIGN_IN_PATH]: { window: 60, max: 10 },
    },
  },

  plugins,

  hooks: { before: mcpOAuthBeforeHook },

  // Database hooks for automatic organization creation on signup
  databaseHooks: {
    user: {
      create: {
        // Backfill a display name from the email local-part when none is
        // provided. Email OTP, magic link, and email/password signups never
        // collect a name, so without this invited members render as
        // "Unknown" with a "?" avatar. Social/SSO logins already carry a
        // provider name and are left untouched.
        before: async (user) => {
          // Provisional users of channel accounts are written by Studio
          // itself; no sign-up method may create one, or a user it would
          // take for one.
          if (isReservedBotEmail(user.email)) {
            throw new APIError("FORBIDDEN", {
              message: "This address can't be used to sign up.",
            });
          }
          if (isDisposableEmail(user.email)) {
            throw new APIError("BAD_REQUEST", {
              message:
                "Disposable email addresses are not allowed. Please use a work or personal email.",
            });
          }
          const name = (user as { name?: unknown }).name;
          if (typeof name === "string" && name.trim().length > 0) {
            return;
          }

          const derived = displayNameFromEmail(user.email);
          if (!derived) {
            return;
          }

          return { data: { ...user, name: derived } };
        },
        after: async (user, context) => {
          // Tag the PostHog person record with email/name BEFORE the
          // user_signed_up capture so that event lands on a person record
          // that already has $set: { email } applied.
          identifyAuthenticatedUser({
            id: user.id,
            email: user.email,
            name: user.name ?? null,
            emailVerified: !!user.emailVerified,
          });

          // WhatsApp Concierge (or any other channel) attribution, set as a
          // first-party cookie by the web client on landing. Absent for the
          // vast majority of signups.
          const signupRef = context?.getCookie("studio_signup_ref") ?? null;
          const signupSrc = context?.getCookie("studio_signup_src") ?? null;

          // Top-of-funnel signup event. Fires once per new user account,
          // before any org is created. Use this (not organization_created)
          // to measure raw signup volume.
          posthog.capture({
            distinctId: user.id,
            event: "user_signed_up",
            properties: {
              email: user.email,
              email_domain: user.email?.split("@")[1]?.toLowerCase() ?? null,
              email_verified: !!user.emailVerified,
              has_name: !!user.name,
              ...(signupRef ? { signup_ref: signupRef } : {}),
              ...(signupSrc ? { signup_src: signupSrc } : {}),
            },
          });

          const allowCreate =
            getConfig().autoCreateOrganizationOnSignup !== false;

          try {
            const result = await ensureUserOrganization({
              db: getDb().db,
              authApi: authOrganizationApi,
              user: {
                id: user.id,
                email: user.email,
                name: user.name ?? null,
                emailVerified: !!user.emailVerified,
              },
              allowCreate,
              createdVia: "signup",
            });

            if (result.status === "created") {
              posthog.groupIdentify({
                groupType: "organization",
                groupKey: result.organization.id,
                properties: {
                  name: result.organization.name,
                  slug: result.organization.slug,
                  created_at: new Date().toISOString(),
                  created_via: result.createdVia,
                  email_domain: result.domain,
                },
              });
              posthog.capture({
                distinctId: user.id,
                event: "organization_created",
                groups: { organization: result.organization.id },
                properties: {
                  organization_id: result.organization.id,
                  organization_slug: result.organization.slug,
                  name: result.organization.name,
                  created_via: result.createdVia,
                  email_domain: result.domain,
                },
              });
            }

            if (result.status === "joined_via_invitation") {
              for (const organization of result.organizations) {
                posthog.capture({
                  distinctId: user.id,
                  event: "organization_invitation_auto_accepted",
                  groups: { organization: organization.id },
                  properties: {
                    organization_id: organization.id,
                    organization_slug: organization.slug,
                    email_domain: result.domain,
                    joined_via: result.createdVia,
                    invitation_count: result.organizations.length,
                  },
                });
              }
            }
          } catch (error) {
            posthog.captureException(error, user.id);
            console.error("Failed to ensure organization on signup:", error);
          }
        },
      },
      update: {
        /**
         * `user.image` rides inline in every /get-session response, and an
         * oversized data: URL previously broke login through the set-auth-jwt
         * header. Avatars now live in the uploader's filesystem (POST
         * /api/_users/avatar) and `image` carries that URL, so an inline
         * data: URL has no legitimate producer left — reject it outright
         * rather than cap it. Provider logins supply an https URL, never a
         * data: one.
         */
        before: async (data) => {
          const image = (data as { image?: unknown }).image;
          if (typeof image === "string" && image.startsWith("data:")) {
            throw new APIError("BAD_REQUEST", {
              message:
                "Inline image data is not accepted. Upload the avatar to /api/_users/avatar and set `image` to the returned URL.",
            });
          }
        },
      },
    },
    session: {
      create: {
        // A provisional user signs in only by following a connect link sent
        // to its account (`channel-claim-sign-in.ts`); no other method
        // (password, email OTP, magic link, SSO, impersonation) gets it a
        // session.
        before: async (session, context) => {
          const row = await getDb()
            .db.selectFrom("user")
            .select("email")
            .where("id", "=", session.userId)
            .executeTakeFirst();
          if (
            isReservedBotEmail(row?.email) &&
            context?.path !== CHANNEL_CLAIM_SIGN_IN_PATH
          ) {
            throw new APIError("FORBIDDEN", {
              message: "This account can't sign in.",
            });
          }
        },
        // Re-identify on every successful login (email/password, OTP,
        // magic link, SSO). PostHog merges person properties server-side,
        // so this is idempotent and provides automatic backfill for
        // existing users whose person records were created before
        // posthog.identify was wired into the auth flow.
        after: async (session) => {
          const row = await getDb()
            .db.selectFrom("user")
            .select(["id", "email", "name", "emailVerified"])
            .where("id", "=", session.userId)
            .executeTakeFirst();

          if (!row) return;

          identifyAuthenticatedUser({
            id: row.id,
            email: row.email,
            name: row.name ?? null,
            emailVerified: !!row.emailVerified,
          });
        },
      },
    },
  },
});

export type BetterAuthInstance = typeof auth;

/**
 * Better Auth types `addMember`'s role as the static roles, but dynamic access
 * control also accepts an organization's custom role names, which pending
 * invitations can carry.
 */
export const authOrganizationApi: AuthOrganizationApi = {
  createOrganization: (input) => auth.api.createOrganization(input),
  addMember: ({ body }) =>
    auth.api.addMember({ body: { ...body, role: body.role as BuiltinRole } }),
};

// ============================================================================
// Helper Functions
// ============================================================================
