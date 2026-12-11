/**
 * API_KEY_CREATE Tool
 *
 * Create a new API key with specified permissions.
 * IMPORTANT: The key value is only returned here and cannot be retrieved later.
 */

import {
  API_KEY_DEFAULT_EXPIRES_IN_SECONDS,
  capExpiresInToParent,
} from "../../auth/api-key-expiry";
import { posthog } from "../../posthog";
import { defineTool } from "../../core/define-tool";
import { getUserId, requireAuth } from "../../core/studio-context";
import { inheritedKeyMetadata } from "./key-metadata";
import { ApiKeyCreateInputSchema, ApiKeyCreateOutputSchema } from "./schema";

/** Omitted gets the default lifetime; null asks for a key that never expires. */
function resolveExpiresIn(
  expiresIn: number | null | undefined,
): number | undefined {
  if (expiresIn === undefined) return API_KEY_DEFAULT_EXPIRES_IN_SECONDS;
  return expiresIn ?? undefined;
}

export const API_KEY_CREATE = defineTool({
  name: "API_KEY_CREATE",
  description:
    "Create an API key with scoped permissions. The key expires in 90 days unless `expiresIn` sets another lifetime (up to 365 days) or is null for a key that never expires. A key created by another API key expires no later than that key. The key value is returned only once — store it immediately.",
  annotations: {
    title: "Create API Key",
    readOnlyHint: false,
    destructiveHint: true,
    idempotentHint: false,
    openWorldHint: false,
  },

  inputSchema: ApiKeyCreateInputSchema,
  outputSchema: ApiKeyCreateOutputSchema,

  handler: async (input, ctx) => {
    // Require authentication - users must be logged in to create API keys
    requireAuth(ctx);

    // Check authorization for this tool
    await ctx.access.check();

    // A key must not grant permissions beyond what its creator can exercise.
    if (!(await ctx.access.canGrant(input.permissions))) {
      throw new Error(
        "Insufficient privileges: an API key cannot grant permissions beyond your own.",
      );
    }

    // A key principal's child ends no later than it: a longer request is cut,
    // not refused, so a caller sending the default still gets a working key
    // (the output's expiresAt shows the cut).
    const expiresIn = capExpiresInToParent(
      resolveExpiresIn(input.expiresIn),
      ctx.auth.apiKey?.expiresAt,
    );

    // Create the API key via Better Auth with organization context
    // This ensures the API key is scoped to the current organization
    const result = await ctx.boundAuth.apiKey.create({
      name: input.name,
      permissions: input.permissions,
      expiresIn,
      metadata: {
        ...input.metadata,
        // Set only for an API-key principal: its child keeps its narrowing.
        ...inheritedKeyMetadata(ctx.auth.apiKey?.metadata),
        organization: ctx.organization, // Embed org context for multi-tenancy
      },
    });

    // Return the created key with its value (only time it's visible)
    // Convert dates to ISO strings for JSON Schema compatibility
    const expiresAt = result.expiresAt
      ? result.expiresAt instanceof Date
        ? result.expiresAt.toISOString()
        : result.expiresAt
      : null;
    const createdAt =
      result.createdAt instanceof Date
        ? result.createdAt.toISOString()
        : result.createdAt;

    const userId = getUserId(ctx);
    if (userId) {
      posthog.capture({
        distinctId: userId,
        event: "api_key_created",
        ...(ctx.organization?.id
          ? { groups: { organization: ctx.organization.id } }
          : {}),
        properties: {
          key_id: result.id,
          key_name: result.name ?? input.name,
          organization_id: ctx.organization?.id,
          has_expiry: !!expiresAt,
        },
      });
    }

    return {
      id: result.id,
      name: result.name ?? input.name, // Fallback to input name if null
      key: result.key, // This is the only time the key value is returned!
      permissions: result.permissions ?? {},
      expiresAt,
      createdAt,
    };
  },
});
