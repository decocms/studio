/**
 * COLLECTION_VIRTUAL_MCP_UPDATE Tool
 *
 * Update an existing virtual MCP with collection binding compliance.
 */

import { isProjectAllowed } from "@decocms/shared/auth/project-scope";
import {
  isValidSiteSlug,
  resolveAgentSiteSlug,
} from "@decocms/shared/site-slug";
import { z } from "zod";
import { defineTool } from "../../core/define-tool";
import { resolveCallerProjectScope } from "../../core/project-scope";
import {
  getUserId,
  requireAuth,
  requireOrganization,
} from "../../core/studio-context";
import { writeAgentPrompts } from "../../file-storage/agent-prompts";
import { VirtualMCPEntitySchema, VirtualMCPUpdateDataSchema } from "./schema";
import { requireOrgAdminForPinnedField } from "./require-org-admin-for-pin";
import { requireConnectionsInOrganization } from "./require-connections-in-org";
import { pinnedSiteSlugOnRename } from "./pin-site-slug";
import { assertSiteSlugUnchanged, SiteSlugTakenError } from "./site-slug-guard";
import { claimProjectFolderFor } from "./project-folder-ensure";
import {
  blocksV8SwitchPatch,
  refuseBlocksV8MetadataWrite,
  requireOrgAdminForBlocksV8Switch,
} from "./blocks-v8-switch";
import {
  editorV8SwitchPatch,
  refuseEditorV8MetadataWrite,
  requireOrgManageForEditorV8Switch,
} from "./editor-v8-switch";
import {
  decoSiteExists,
  linkProjectSite,
  otherOrgNamingSlugFromDb,
  type SiteClaimDeps,
} from "../../hosted/claim-site";
import { ensureManagedSiteFileConfig } from "../../file-storage/managed-site-config";
import {
  metadataKeptOnClear,
  stripServerManagedMetadata,
} from "../strip-server-managed-metadata";

/**
 * Input schema for updating a virtual MCP
 */
const UpdateInputSchema = z.object({
  id: z.string().describe("ID of the virtual MCP to update"),
  data: VirtualMCPUpdateDataSchema.describe(
    "Partial virtual MCP data to update",
  ),
});

export type UpdateVirtualMCPInput = z.infer<typeof UpdateInputSchema>;

/**
 * Output schema for virtual MCP update
 */
const UpdateOutputSchema = z.object({
  item: VirtualMCPEntitySchema.describe("The updated virtual MCP entity"),
});

export const COLLECTION_VIRTUAL_MCP_UPDATE = defineTool({
  name: "COLLECTION_VIRTUAL_MCP_UPDATE",
  description:
    "Update a Virtual MCP's name, slug, connection list, or kickstart prompts. Pass `prompts` to replace the agent's conversation starters (full set; empty array clears them).",
  annotations: {
    title: "Update Virtual MCP",
    readOnlyHint: false,
    destructiveHint: true,
    idempotentHint: true,
    openWorldHint: false,
  },
  inputSchema: UpdateInputSchema,
  outputSchema: UpdateOutputSchema,

  handler: async (input, ctx) => {
    requireAuth(ctx);
    const organization = requireOrganization(ctx);

    await ctx.access.check();

    const userId = getUserId(ctx);
    if (!userId) {
      throw new Error("User ID required to update virtual MCP");
    }

    // Check the virtual MCP exists and belongs to the organization
    const existing = await ctx.storage.virtualMcps.findById(input.id);
    if (!existing) {
      throw new Error(`Virtual MCP not found: ${input.id}`);
    }
    if (existing.organization_id !== organization.id) {
      throw new Error(`Virtual MCP not found: ${input.id}`);
    }

    // A project-scoped role may only mutate projects in its allowlist.
    const projectScope = await resolveCallerProjectScope(ctx);
    if (!isProjectAllowed(projectScope, existing.id)) {
      throw new Error(`Virtual MCP not found: ${input.id}`);
    }

    // `prompts` lives in org-fs, not on the agent row — pull it out before the
    // row update and re-seed separately below.
    const {
      prompts,
      metadata: rawMetadata,
      blocksV8,
      editorV8,
      ...updateData
    } = input.data;
    // The site slug is set once: by the create/import flow, or here on a
    // project that has none (claimed below); never changed.
    const newSiteSlug = assertSiteSlugUnchanged(existing, rawMetadata);
    const siteDeps: SiteClaimDeps = {
      orgSites: ctx.storage.orgSites,
      isDecoSite: (slug) => decoSiteExists(slug),
      otherOrgNamingSlug: otherOrgNamingSlugFromDb(ctx.db),
    };
    const claimNewSlug = (dryRun: boolean) =>
      newSiteSlug
        ? linkProjectSite(siteDeps, {
            slug: newSiteSlug.slug,
            organizationId: organization.id,
            projectId: existing.id,
            by: userId,
            source: "project-update",
            dryRun,
          })
        : null;
    // A slug that isn't the project's own title must be free: refuse first.
    if (newSiteSlug && !newSiteSlug.legacyTitle) {
      const outcome = await claimNewSlug(true);
      if (outcome?.status === "refused") {
        throw new SiteSlugTakenError(newSiteSlug.slug, outcome.reason);
      }
    }
    // The "Blocks v8 site" switch: only `blocksV8`, only an org admin.
    refuseBlocksV8MetadataWrite(existing.metadata, rawMetadata);
    const blocksV8Patch =
      blocksV8 === undefined
        ? null
        : blocksV8SwitchPatch(existing.metadata, blocksV8);
    if (blocksV8Patch) requireOrgAdminForBlocksV8Switch(ctx);
    // The "Editor v8" setting: only `editorV8`, only with org:manage.
    refuseEditorV8MetadataWrite(existing.metadata, rawMetadata);
    const editorV8Patch =
      editorV8 === undefined
        ? null
        : editorV8SwitchPatch(existing.metadata, editorV8);
    if (editorV8Patch) await requireOrgManageForEditorV8Switch(ctx);
    if (
      rawMetadata?.assetStorageConfigId &&
      rawMetadata.assetStorageConfigId !==
        existing.metadata?.assetStorageConfigId
    ) {
      // Assert the selected storage belongs to this organization; findById throws
      // for missing or foreign configurations. Its metadata is not needed here.
      await ctx.storage.orgFileConfigs.findById(
        rawMetadata.assetStorageConfigId,
        organization.id,
      );
    }
    let metadata = stripServerManagedMetadata(rawMetadata);
    if (metadata && existing.metadata) {
      metadata = { ...existing.metadata, ...metadata };
    } else if (metadata === null) {
      metadata = metadataKeptOnClear(existing.metadata);
    }
    if (metadata && newSiteSlug) {
      metadata = { ...metadata, siteSlug: newSiteSlug.slug };
    }
    const data = {
      ...updateData,
      ...(rawMetadata !== undefined ? { metadata } : {}),
    };

    // A rename must not move the agent's asset tenancy.
    const pinnedSiteSlug = newSiteSlug
      ? null
      : pinnedSiteSlugOnRename({
          nextTitle: data.title,
          currentTitle: existing.title,
          currentSiteSlug: existing.metadata?.siteSlug,
        });
    if (pinnedSiteSlug) {
      data.metadata = {
        ...existing.metadata,
        ...data.metadata,
        siteSlug: pinnedSiteSlug,
      };
    }

    // A rename must not move the project's files: claim the folder under the
    // outgoing title first, if nothing has yet.
    if (data.title !== undefined && data.title !== existing.title) {
      const folderName = await claimProjectFolderFor(
        ctx,
        organization.id,
        existing,
        userId,
      ).catch((err) => {
        console.error("[project-folder] claim on rename failed", {
          projectId: existing.id,
          err,
        });
        return null;
      });
      if (folderName) {
        data.metadata = {
          ...existing.metadata,
          ...data.metadata,
          projectFolderName: folderName,
        };
      }
    }

    if (data.pinned !== undefined && data.pinned !== existing.pinned) {
      requireOrgAdminForPinnedField(ctx);
    }

    if (data.connections?.length) {
      await requireConnectionsInOrganization(
        ctx,
        organization.id,
        data.connections.map((c) => c.connection_id),
      );
    }

    // Gives a linked site the managed asset config its image and file fields
    // lock onto. Best-effort.
    const provisionSiteAssets = (slug: string) =>
      ensureManagedSiteFileConfig({
        fileConfigs: ctx.storage.orgFileConfigs,
        organizationId: organization.id,
        slug,
        by: userId,
      }).catch((error) =>
        console.error("hosted: managed asset config not provisioned", {
          organizationId: organization.id,
          projectId: existing.id,
          slug,
          error: error instanceof Error ? error.message : String(error),
        }),
      );

    let virtualMcp = await ctx.storage.virtualMcps.update(
      input.id,
      userId,
      data,
    );

    // Link the new slug in `org_sites`, as create does. A slug taken since the
    // check above undoes the write; a legacy title slug that is refused is
    // kept unlinked, as before this claim existed (logged).
    if (newSiteSlug) {
      const outcome = await claimNewSlug(false)?.catch((error) => {
        console.error("hosted: project site link failed", {
          organizationId: organization.id,
          projectId: existing.id,
          slug: newSiteSlug.slug,
          error: error instanceof Error ? error.message : String(error),
        });
        return null;
      });
      const linked =
        outcome?.status === "linked" || outcome?.status === "already-linked";
      if (!linked && !newSiteSlug.legacyTitle) {
        await ctx.storage.virtualMcps.update(input.id, userId, {
          metadata: existing.metadata ?? null,
        });
        throw new SiteSlugTakenError(
          newSiteSlug.slug,
          outcome?.status === "refused" ? outcome.reason : "error",
        );
      }
      if (linked) {
        await provisionSiteAssets(newSiteSlug.slug);
      } else if (outcome?.status === "refused") {
        console.warn("hosted: project site not linked", {
          organizationId: organization.id,
          projectId: existing.id,
          slug: newSiteSlug.slug,
          reason: outcome.reason,
        });
      }
    }

    // After the row update, which writes the switch back as it was read: a
    // single-key patch, so a concurrent `sandboxMap` write is kept.
    if (blocksV8Patch) {
      await ctx.storage.virtualMcps.patchMetadata({
        id: input.id,
        organizationId: organization.id,
        ...blocksV8Patch,
        by: userId,
      });
      // The v8 editor reads and writes the hosted CMS, keyed by the project's
      // site: link the one it resolves (its title, when it never stored a
      // slug) as the switch turns on, or the editor has nothing to load.
      // Best-effort: a refused slug leaves the switch on and logs why.
      const slug = blocksV8 && !newSiteSlug && resolveAgentSiteSlug(existing);
      if (slug && isValidSiteSlug(slug)) {
        const outcome = await linkProjectSite(siteDeps, {
          slug,
          organizationId: organization.id,
          projectId: existing.id,
          by: userId,
          source: "blocks-v8-switch",
        }).catch((error) => {
          console.error("hosted: project site link failed", {
            organizationId: organization.id,
            projectId: existing.id,
            slug,
            error: error instanceof Error ? error.message : String(error),
          });
          return null;
        });
        if (outcome?.status === "linked") await provisionSiteAssets(slug);
        else if (outcome?.status === "refused") {
          console.warn("hosted: project site not linked", {
            organizationId: organization.id,
            projectId: existing.id,
            slug,
            reason: outcome.reason,
          });
        }
      }
      virtualMcp =
        (await ctx.storage.virtualMcps.findById(input.id)) ?? virtualMcp;
    }
    if (editorV8Patch) {
      await ctx.storage.virtualMcps.patchMetadata({
        id: input.id,
        organizationId: organization.id,
        ...editorV8Patch,
        by: userId,
      });
      virtualMcp =
        (await ctx.storage.virtualMcps.findById(input.id)) ?? virtualMcp;
    }

    // Re-seed kickstart prompts when provided (full replace; [] clears all).
    // Best-effort: never fail the update over a prompt write.
    if (prompts !== undefined && ctx.orgFs) {
      await writeAgentPrompts(ctx.orgFs, input.id, userId, prompts);
    }

    // Return virtual MCP entity directly (already in correct format)
    return {
      item: virtualMcp,
    };
  },
});
