/**
 * COLLECTION_CONNECTIONS_DELETE Tool
 *
 * Delete a connection with collection binding compliance.
 */

import {
  CollectionDeleteInputSchema,
  createCollectionDeleteOutputSchema,
} from "@decocms/bindings/collections";
import { WellKnownOrgMCPId } from "@decocms/shared/sdk";
import { z } from "zod";
import { posthog } from "../../posthog";
import { releaseReportsSite } from "../reports/release";
import { defineTool } from "../../core/define-tool";
import {
  getUserId,
  requireAuth,
  requireOrganization,
} from "../../core/studio-context";
import { getMcpListCache } from "../../mcp-clients/mcp-list-cache";
import { invalidateConnectionCaches } from "../../mcp-clients/mcp-cache-invalidation";
import { removeOrderIngests } from "../../monitoring/order-ingest-install";
import { clearRefreshBackoff } from "../../oauth/token-refresh";
import { isDevAssetsConnection, usesLocalObjectStorage } from "./dev-assets";
import { ConnectionEntitySchema } from "./schema";

const ConnectionDeleteInputSchema = CollectionDeleteInputSchema.extend({
  force: z
    .boolean()
    .optional()
    .describe(
      "If true, removes this connection from all agents that reference it before deleting",
    ),
});

export const COLLECTION_CONNECTIONS_DELETE = defineTool({
  name: "COLLECTION_CONNECTIONS_DELETE",
  description:
    "Permanently delete a connection. Set force=true to auto-remove from referencing Virtual MCPs.",
  annotations: {
    title: "Delete Connection",
    readOnlyHint: false,
    destructiveHint: true,
    idempotentHint: true,
    openWorldHint: false,
  },
  inputSchema: ConnectionDeleteInputSchema,
  outputSchema: createCollectionDeleteOutputSchema(ConnectionEntitySchema),

  handler: async (input, ctx) => {
    // Require authentication
    requireAuth(ctx);

    // Require organization context
    const organization = requireOrganization(ctx);

    // Check authorization
    await ctx.access.check();

    // The dev-assets connection is synthetic; findById() below can't see it.
    if (
      usesLocalObjectStorage() &&
      isDevAssetsConnection(input.id, organization.id)
    ) {
      throw new Error(
        "This connection is a fixed system connection and cannot be deleted",
      );
    }

    // Fetch connection before deleting to return the entity
    const connection = await ctx.storage.connections.findPublicById(input.id);
    if (!connection) {
      throw new Error(`Connection not found: ${input.id}`);
    }

    // Verify it belongs to the current organization
    if (connection.organization_id !== organization.id) {
      throw new Error("Connection not found in organization");
    }

    // Block deletion of fixed system connections (e.g., dev-assets in dev mode)
    const metadata = connection.metadata as Record<string, unknown> | null;
    if (metadata?.isFixed === true) {
      throw new Error(
        "This connection is a fixed system connection and cannot be deleted",
      );
    }

    // Check if connection is used by any Virtual MCPs (FK RESTRICT would block deletion)
    const referencingVirtualMcps =
      await ctx.storage.virtualMcps.listByConnectionId(
        organization.id,
        input.id,
      );
    if (referencingVirtualMcps.length > 0) {
      if (input.force) {
        // Force mode: remove all references to this connection from virtual MCPs
        await ctx.storage.virtualMcps.removeConnectionReferences(input.id);
      } else {
        throw new Error(
          JSON.stringify({
            code: "CONNECTION_IN_USE",
            agentNames: referencingVirtualMcps.map((v) => v.title),
          }),
        );
      }
    }

    // An automation's event trigger connection_id has no FK, so it would strand silently.
    const referencingAutomations =
      await ctx.storage.automations.listActiveByEventTriggerConnectionId(
        input.id,
      );
    if (referencingAutomations.length > 0) {
      if (input.force) {
        await Promise.all(
          referencingAutomations.map((automation) =>
            ctx.storage.automations.deactivateAutomation(automation.id),
          ),
        );
      } else {
        throw new Error(
          JSON.stringify({
            code: "CONNECTION_IN_USE_BY_AUTOMATION",
            automationNames: referencingAutomations.map((a) => a.name),
          }),
        );
      }
    }

    // Delete connection
    await ctx.storage.connections.delete(input.id);

    // A store connection's order ingest watches nothing without it.
    await removeOrderIngests(ctx, {
      organizationId: organization.id,
      connection,
    });

    if (
      input.id === WellKnownOrgMCPId.REPORTS(organization.id) &&
      typeof metadata?.siteUrl === "string"
    ) {
      releaseReportsSite({
        siteUrl: metadata.siteUrl,
        orgId: organization.id,
        cause: "connection_deleted",
      });
    }

    // Drop the unbounded oauth refresh backoff tracker entry so it doesn't linger.
    clearRefreshBackoff(input.id);

    // trigger_callback_tokens.connection_id has no FK either — same class of orphan; best-effort so it can't mask the already-finished deletion.
    await ctx.storage.triggerCallbackTokens
      .deleteByConnection(input.id, organization.id)
      .catch((err) => {
        console.warn(
          "[COLLECTION_CONNECTIONS_DELETE] trigger callback token cleanup failed (non-critical):",
          err,
        );
      });

    // Invalidate NATS KV cache
    getMcpListCache()
      ?.invalidate(input.id)
      .catch(() => {});
    // Drops caches and revalidation state across ALL replicas (NATS broadcast).
    invalidateConnectionCaches(input.id);

    const userId = getUserId(ctx);
    if (userId) {
      posthog.capture({
        distinctId: userId,
        event: "connection_deleted",
        groups: { organization: organization.id },
        properties: {
          connection_id: connection.id,
          connection_type: connection.connection_type,
          app_name: connection.app_name ?? null,
          organization_id: organization.id,
          forced: input.force ?? false,
        },
      });
    }

    return {
      item: connection,
    };
  },
});
