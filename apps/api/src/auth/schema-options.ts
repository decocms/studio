/**
 * The Better Auth plugin options that decide which tables and columns exist.
 *
 * `auth/index.ts` (the server) and `auth/migrate.ts` (the boot-time migration)
 * both build their plugins from this module, so the migration creates the
 * schema the server reads. Better Auth 1.7 checks that schema on first use
 * and fails every auth request when it doesn't match; a mapping present in
 * one file and missing from the other would lock everyone out.
 *
 * Only schema-affecting options belong here. Callbacks, emails and limits stay
 * in auth/index.ts.
 */

import type { BetterAuthPlugin } from "better-auth";
import { apiKey } from "@better-auth/api-key";
import { oauthProvider } from "@better-auth/oauth-provider";
import { passkey } from "@better-auth/passkey";
import { sso } from "@better-auth/sso";
import {
  admin as adminPlugin,
  jwt,
  magicLink,
  openAPI,
  organization,
} from "better-auth/plugins";
import { emailOTP } from "better-auth/plugins/email-otp";
import { mcpOAuthProviderOptions } from "./mcp-oauth";

/** `dynamicAccessControl` adds the `organizationRole` table. */
export const ORGANIZATION_SCHEMA_OPTIONS = {
  dynamicAccessControl: { enabled: true },
} as const;

/**
 * Since 1.5 an API key's owner is `referenceId` (a user or an organization).
 * Studio's keys belong to users and the column stays `userId`, so existing
 * rows, raw SQL on `apikey."userId"` and the previous release all keep working.
 */
export const API_KEY_SCHEMA_OPTIONS = {
  schema: { apikey: { fields: { referenceId: "userId" } } },
};

/**
 * Every plugin that adds tables or columns, with the options above. Runtime
 * options that don't change the schema are left out; plugins the server only
 * enables by config (magic link, email OTP, passkey) are always included so
 * their tables exist before an operator turns them on.
 */
export function schemaPlugins(): BetterAuthPlugin[] {
  return [
    organization(ORGANIZATION_SCHEMA_OPTIONS),
    adminPlugin(),
    apiKey(API_KEY_SCHEMA_OPTIONS),
    jwt(),
    openAPI(),
    oauthProvider(mcpOAuthProviderOptions()),
    sso(),
    magicLink({ sendMagicLink: async () => {} }),
    emailOTP({ sendVerificationOTP: async () => {} }),
    passkey(),
  ];
}
