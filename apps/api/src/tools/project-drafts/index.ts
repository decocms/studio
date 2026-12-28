/**
 * A project's drafts: the versions its version switcher lists. Whoever may read
 * the project may list them; the rest takes the permission to change it.
 */

import { isProjectAllowed } from "@decocms/shared/auth/project-scope";
import { THREAD_RUNTIMES } from "@decocms/shared/thread/session-runtime";
import { CMS_PERMISSIONS } from "@decocms/shared/tools/registry-metadata";
import { z } from "zod";
import { defineTool } from "@/core/define-tool";
import { orgHasFeature } from "@/core/plan-feature-gate";
import { resolveCallerProjectScope } from "@/core/project-scope";
import {
  getUserId,
  requireAuth,
  requireOrganization,
  type StudioContext,
} from "@/core/studio-context";

/** The project a call is about, or "not found" when it is another
 *  organization's or outside the projects the caller's role is limited to. */
async function projectOf(ctx: StudioContext, projectId: string) {
  requireAuth(ctx);
  await ctx.access.check();
  const organizationId = requireOrganization(ctx).id;
  const project = await ctx.storage.projectDrafts.findProject(
    organizationId,
    projectId,
  );
  if (
    !project ||
    !isProjectAllowed(await resolveCallerProjectScope(ctx), projectId)
  ) {
    throw new Error(`Virtual MCP not found: ${projectId}`);
  }
  return { ...project, organizationId };
}

const ProjectId = z
  .string()
  .describe("The project: a Virtual MCP id, e.g. vir_...");
const Branch = z
  .string()
  .min(1)
  .describe("The branch the draft is on; for a hosted CMS draft, its name");

const DraftSchema = z.object({
  branch: Branch,
  name: z.string(),
  color: z.string().describe("Dot color token in the version switcher"),
  runtime: z
    .enum(THREAD_RUNTIMES)
    .nullable()
    .describe(
      "What picking it opens: `cms`, a content session, or `sandbox`, a coding session. Null: the project's default",
    ),
  preview: z
    .enum(["pull-request"])
    .nullable()
    .describe(
      "`pull-request`: a content session on it renders on the deploy preview of the branch's open pull request",
    ),
  createdBy: z.string().nullable().describe("User id"),
  createdAt: z.string(),
});

export const PROJECT_DRAFT_LIST = defineTool({
  name: "PROJECT_DRAFT_LIST",
  description:
    "List a project's drafts, the versions in its version switcher, a page at a time: content drafts first, then code drafts, the newest first in each. Pass `branches` to look up specific ones instead.",
  annotations: {
    title: "List Project Drafts",
    readOnlyHint: true,
    destructiveHint: false,
    idempotentHint: true,
    openWorldHint: false,
  },
  inputSchema: z.object({
    projectId: ProjectId,
    kind: z
      .enum(["blog", "site"])
      .optional()
      .describe("Only the Blog's drafts, or only the site's. Default: both"),
    search: z
      .string()
      .trim()
      .min(1)
      .max(100)
      .optional()
      .describe(
        "Only drafts whose name, or their author's, contains this. Case and accents don't matter",
      ),
    branches: z
      .array(Branch)
      .min(1)
      .max(100)
      .optional()
      .describe("Only the drafts on these branches, all in one page"),
    cursor: z.string().optional().describe("The previous page's `nextCursor`"),
    limit: z.number().int().min(1).max(100).default(50),
  }),
  outputSchema: z.object({
    drafts: z.array(DraftSchema),
    cmsDrafts: z
      .array(
        z.object({
          name: z.string().describe("Its name in the CMS, used as its branch"),
          color: z.string(),
          via: z
            .enum(["studio", "cli", "token", "studio-agent", "editor"])
            .describe("How it was made"),
          createdBy: z.string(),
          createdAt: z.string(),
        }),
      )
      .describe(
        "Drafts made in the hosted CMS outside Studio (the CLI, a site token, an agent) that nobody named here, newest first. On the first page only",
      ),
    nextCursor: z.string().nullable().describe("Null on the last page"),
  }),

  handler: async ({ projectId, cursor, limit, ...filter }, ctx) => {
    const project = await projectOf(ctx, projectId);
    const { organizationId, defaultRuntime } = project;
    // Whoever `GET /api/cms/:site/drafts` refuses gets the drafts without them.
    const withCmsDrafts =
      !cursor &&
      project.blocksV8 &&
      (await ctx.access.can(CMS_PERMISSIONS.read)) &&
      (await orgHasFeature(ctx, organizationId, "cms"));
    const storage = ctx.storage.projectDrafts;
    const [page, cmsDrafts] = await Promise.all([
      storage.list(projectId, { ...filter, cursor, limit, defaultRuntime }),
      withCmsDrafts
        ? storage.listUnlistedCmsDrafts(organizationId, projectId, filter)
        : [],
    ]);
    return { ...page, cmsDrafts };
  },
});

export const PROJECT_DRAFT_ADD = defineTool({
  name: "PROJECT_DRAFT_ADD",
  description:
    "List a branch as a draft in the project's version switcher. A branch that already is a draft keeps its name, and that draft comes back.",
  annotations: {
    title: "Add Project Draft",
    readOnlyHint: false,
    destructiveHint: false,
    idempotentHint: true,
    openWorldHint: false,
  },
  inputSchema: z.object({
    projectId: ProjectId,
    branch: Branch,
    name: z
      .string()
      .trim()
      .min(1)
      .optional()
      .describe("The draft's name. Give this or `autoName`"),
    autoName: z
      .string()
      .trim()
      .min(1)
      .optional()
      .describe('A name to number: "Draft" becomes the next "Draft N"'),
    runtime: z.enum(THREAD_RUNTIMES).optional(),
    preview: z
      .enum(["pull-request"])
      .optional()
      .describe("Makes it a pull request draft, also when it already exists"),
  }),
  outputSchema: z.object({
    draft: DraftSchema.nullable().describe(
      "Null when `autoName` is given for a draft made in the CMS outside Studio, which has its own name",
    ),
  }),

  handler: async ({ projectId, ...draft }, ctx) => {
    const { organizationId, blocksV8 } = await projectOf(ctx, projectId);
    if (!draft.name === !draft.autoName) {
      throw new Error("Give either `name` or `autoName`");
    }
    const storage = ctx.storage.projectDrafts;
    if (draft.autoName && blocksV8) {
      const [cmsDraft] = await storage.listUnlistedCmsDrafts(
        organizationId,
        projectId,
        { branches: [draft.branch] },
      );
      if (cmsDraft && cmsDraft.via !== "editor") return { draft: null };
    }
    const createdBy = getUserId(ctx) ?? null;
    return { draft: await storage.add(projectId, { ...draft, createdBy }) };
  },
});

export const PROJECT_DRAFT_UPDATE = defineTool({
  name: "PROJECT_DRAFT_UPDATE",
  description:
    "Rename a project's draft, or mark that its branch now holds code, so picking it opens a coding session.",
  annotations: {
    title: "Update Project Draft",
    readOnlyHint: false,
    destructiveHint: false,
    idempotentHint: true,
    openWorldHint: false,
  },
  inputSchema: z.object({
    projectId: ProjectId,
    branch: Branch,
    name: z.string().trim().min(1).optional(),
    runtime: z
      .literal("sandbox")
      .optional()
      .describe("One way. Changes nothing on a pull request draft"),
  }),
  outputSchema: z.object({ draft: DraftSchema }),

  handler: async ({ projectId, branch, ...change }, ctx) => {
    await projectOf(ctx, projectId);
    if (!change.name && !change.runtime) {
      throw new Error("Give a `name` or a `runtime`");
    }
    const draft = await ctx.storage.projectDrafts.update(
      projectId,
      branch,
      change,
    );
    if (!draft) throw new Error(`Draft not found: ${branch}`);
    return { draft };
  },
});

export const PROJECT_DRAFT_REMOVE = defineTool({
  name: "PROJECT_DRAFT_REMOVE",
  description:
    "Take a draft off the project's version switcher. Its branch and its content stay.",
  annotations: {
    title: "Remove Project Draft",
    readOnlyHint: false,
    destructiveHint: true,
    idempotentHint: true,
    openWorldHint: false,
  },
  inputSchema: z.object({ projectId: ProjectId, branch: Branch }),
  outputSchema: z.object({
    removed: z.boolean().describe("False when the branch was not a draft"),
  }),

  handler: async ({ projectId, branch }, ctx) => {
    await projectOf(ctx, projectId);
    return {
      removed: await ctx.storage.projectDrafts.remove(projectId, branch),
    };
  },
});
