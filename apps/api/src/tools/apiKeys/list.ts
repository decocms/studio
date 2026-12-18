/**
 * API_KEY_LIST Tool
 *
 * List the current user's API keys in the current organization, one page
 * at a time.
 * Note: Key values are never returned - only metadata.
 */

import { defineTool } from "../../core/define-tool";
import { requireAuth } from "../../core/studio-context";
import {
  ApiKeyListInputSchema,
  ApiKeyListOutputSchema,
  type ApiKeyEntity,
} from "./schema";

// Type for API key metadata with organization
interface ApiKeyMetadata {
  organization?: {
    id: string;
    slug?: string;
    name?: string;
  };
  [key: string]: unknown;
}

const keyOrganizationId = (key: { metadata?: unknown }) =>
  (key.metadata as ApiKeyMetadata | null | undefined)?.organization?.id;

export const API_KEY_LIST = defineTool({
  name: "API_KEY_LIST",
  description:
    "List API keys for the current user in the current organization, one page at a time (limit: default 50, max 200). When next_cursor is not null, call again with cursor set to it for the next page. Returns metadata only — key values are never shown after creation.",
  annotations: {
    title: "List API Keys",
    readOnlyHint: true,
    destructiveHint: false,
    idempotentHint: true,
    openWorldHint: false,
  },

  inputSchema: ApiKeyListInputSchema,
  outputSchema: ApiKeyListOutputSchema,

  handler: async (input, ctx) => {
    // Require authentication
    requireAuth(ctx);

    // Check authorization for this tool
    await ctx.access.check();

    // Get current organization ID for filtering
    const currentOrgId = ctx.organization?.id;

    // One page of the caller's keys that belong to the current organization
    const { keys, nextCursor } = await ctx.boundAuth.apiKey.list({
      organizationId: currentOrgId,
      match: (key) => keyOrganizationId(key) === currentOrgId,
      limit: input.limit,
      cursor: input.cursor,
    });

    // Map to our entity schema (ensuring no key values are exposed)
    const items: ApiKeyEntity[] = keys.map((key) => ({
      id: key.id,
      name: key.name ?? "Unnamed Key", // Fallback if name is null
      userId: key.referenceId,
      permissions: key.permissions ?? {},
      expiresAt: key.expiresAt
        ? key.expiresAt instanceof Date
          ? key.expiresAt.toISOString()
          : key.expiresAt
        : null,
      createdAt:
        key.createdAt instanceof Date
          ? key.createdAt.toISOString()
          : key.createdAt,
    }));

    return {
      items,
      next_cursor: nextCursor,
    };
  },
});
