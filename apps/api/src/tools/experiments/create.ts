import { z } from "zod";
import { defineTool } from "../../core/define-tool";
import { requireAuth, requireOrganization } from "../../core/studio-context";
import { experimentSchema, variantsInputSchema } from "./schema";
import { assertOwnsSite } from "./ownership";
import { withTaskKey } from "./task-key";

export const EXPERIMENT_CREATE = defineTool({
  name: "EXPERIMENT_CREATE",
  description:
    "Create a draft A/B experiment for a site. `key` must be unique for the site and must match the name of the test the site splits on. Weights must sum to 100. This does not publish and does not change the site: it only stores the definition. Wiring the arms into the site is a separate step (EXPERIMENT_IMPLEMENT). On a Blocks v8 site, the split is a test in its `experiments` block. On any other site, it is the site's own split.",
  annotations: {
    title: "Create Experiment",
    readOnlyHint: false,
    destructiveHint: false,
    idempotentHint: false,
    openWorldHint: false,
  },
  inputSchema: z.object({
    site: z.string().min(1),
    key: z
      .string()
      .trim()
      .min(1)
      .max(120)
      .describe(
        "The test's identifier (e.g. `valentine-banner`). It must exactly match the name the site splits on. On a Blocks v8 site, that is the test's name in the saved `experiments` block, which its `experiment` rule reads. On any other site, it is the name its own split reports to analytics. Results only populate when the analytics events carry this key.",
      ),
    name: z.string().min(1).max(200),
    goals: z.array(z.string().min(1).max(200)).max(20).optional(),
    variants: variantsInputSchema.optional(),
  }),
  outputSchema: z.object({ experiment: experimentSchema }),
  handler: async (input, ctx) => {
    requireAuth(ctx);
    await ctx.access.check();
    const organization = requireOrganization(ctx);
    await assertOwnsSite(ctx, organization.id, input.site);
    const createdBy = ctx.auth.user!.id;

    const existing = await ctx.storage.experiments.getByKey(
      organization.id,
      input.site,
      input.key,
    );
    if (existing) {
      throw new Error(
        `An experiment "${input.key}" already exists on ${input.site}.`,
      );
    }

    const experiment = await ctx.storage.experiments.create({
      organizationId: organization.id,
      site: input.site,
      key: input.key,
      name: input.name,
      goals: input.goals,
      variants: input.variants,
      createdBy,
    });
    return {
      experiment: await withTaskKey(
        ctx,
        organization.id,
        organization.slug,
        experiment,
      ),
    };
  },
});
