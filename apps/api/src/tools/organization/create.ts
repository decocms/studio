/**
 * ORGANIZATION_CREATE Tool
 *
 * Create a new organization using Better Auth organization plugin
 */

import { z } from "zod";
import { defineTool } from "../../core/define-tool";
import {
  getUserId,
  requireAuth,
  type StudioContext,
} from "../../core/studio-context";
import { isReservedOrganizationSlug } from "@decocms/shared/organization-slugs";

export const ORGANIZATION_CREATE = defineTool({
  name: "ORGANIZATION_CREATE" as const,
  description:
    "Create a new organization. The caller becomes the owner automatically.",
  annotations: {
    title: "Create Organization",
    readOnlyHint: false,
    destructiveHint: true,
    idempotentHint: false,
    openWorldHint: false,
  },
  inputSchema: z.object({
    slug: z
      .string()
      .min(1)
      .max(50)
      .regex(/^[a-z0-9-]+$/, "Slug must be lowercase alphanumeric with hyphens")
      .refine(
        (slug) => !isReservedOrganizationSlug(slug),
        "Slug is reserved by Studio",
      ),
    name: z.string().min(1).max(255),
    description: z.string().max(500).optional(),
  }),

  outputSchema: z.object({
    id: z.string(),
    name: z.string(),
    slug: z.string(),
    logo: z.string().nullable().optional(),
    metadata: z.any().optional(),
    createdAt: z.string().datetime().describe("ISO 8601 timestamp"),
    members: z.array(z.any()).optional(),
  }),

  handler: async (input, ctx) => {
    // Require authentication
    requireAuth(ctx);

    // Check authorization (see authorizeOrganizationCreate)
    const userId = await authorizeOrganizationCreate(ctx);

    // Create organization via bound auth client
    const result = await ctx.boundAuth.organization.create({
      name: input.name,
      slug: input.slug,
      metadata: input.description
        ? { description: input.description }
        : undefined,
      userId, // Server-side creation
    });

    if (!result) {
      throw new Error("Failed to create organization");
    }

    // Convert dates to ISO strings for JSON Schema compatibility
    return {
      ...result,
      createdAt:
        result.createdAt instanceof Date
          ? result.createdAt.toISOString()
          : result.createdAt,
    };
  },
});

/**
 * Any signed-in person may create an organization (Better Auth's
 * `allowUserToCreateOrganization`), so the role in the path's org (or having
 * none at all) doesn't decide. An API key keeps its stored allowlist, and an
 * OAuth token scoped to `self:` tools still needs this tool among its scopes:
 * both go through the regular check. Answers the creator's user id.
 */
export async function authorizeOrganizationCreate(
  ctx: StudioContext,
): Promise<string> {
  const userId = getUserId(ctx);
  if (!userId) {
    throw new Error("User ID required to create organization");
  }
  const scopes = ctx.boundAuth?.oauthToolScopes;
  if (
    ctx.boundAuth?.isApiKeyPrincipal ||
    (scopes && !scopes.has("ORGANIZATION_CREATE"))
  ) {
    await ctx.access.check();
    return userId;
  }
  ctx.access.grant();
  return userId;
}
