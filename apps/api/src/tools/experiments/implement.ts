import { z } from "zod";
import { defineTool } from "../../core/define-tool";
import { requireAuth, requireOrganization } from "../../core/studio-context";
import { findOwnedProject } from "./ownership";
import { assertExperimentsV2 } from "./v2-gate";
import { resolveRepositoryForProject } from "./resolve-site-repository";
import { LANES, SUPER_AGENT_ASSIGNEE_ID } from "@decocms/shared/task-board";
import { taskKey } from "@decocms/shared/task-key";
import { isBlocksV8Project } from "@decocms/shared/blocks-major";
import { emitTaskBoardUpdated } from "../task-board/run-reactions";
import { reactToSuperAgentDelegation } from "@/automations/fire-implementer";

interface ExperimentToImplement {
  key: string;
  name: string;
  variants: Array<{
    id: string;
    weight: number;
    role?: "control" | "treatment" | null;
    description?: string | null;
  }>;
}

/** How a Blocks v8 site splits traffic: the `experiments` block of
 *  @decocms/blocks (`packages/blocks/src/v8/builtins/experiments.ts`). */
function experimentsBlockSplit(key: string): string {
  return `This is a Blocks v8 site. @decocms/blocks decides which visitors are in
the test, from content. Nothing in this pull request may decide it again: no
assignment script, no cookie of your own, no hashing, no \`Math.random()\`.

How that split works:
- The saved block \`experiments\` (built-in type \`split-traffic\`) maps each
  test's name to the whole percentage of visitors in it, 0 to 100. This test's
  name is \`${key}\`. A test is on or off for a visitor. With two arms, the
  visitors in \`${key}\` get the treatment and everyone else gets the control.
  With more arms, each extra arm is a nested test, \`${key}/<arm-id>\`, which is
  drawn only among the visitors already in \`${key}\`. Its percentage is a share
  of those visitors, not of all traffic.
- The visitor is the \`deco_vid\` cookie, which the site's binding reads. The
  decision reaches the page through its content client.
- This site's content, including the \`experiments\` block and its pages, is on
  the hosted CMS, not in this repository. Do not create or edit files under
  \`.deco/blocks/\`. The operator adds the test, starting at 0%, in Studio's
  Experiments tab and publishes it there.

Read the decision through one of these two surfaces, and no other way:

1. PREFERRED: content, with no code. When an arm only shows different content in
   a section or block, the content becomes a \`multivariate\`. Its variant has
   the rule \`{ "__resolveType": "experiment", "name": "${key}" }\`, and the
   control comes last, under \`{ "__resolveType": "always" }\`. That is set in
   the site editor, not in code. If every arm is like this, the code needs no
   change: open no pull request, and report which blocks need that
   \`multivariate\` and what each variant holds.

2. FALLBACK: only when an arm changes logic or data that content cannot express.
   Give the section a prop typed \`Assignments\` from
   \`@decocms/blocks/experiments\` (\`Record<string, boolean>\`). Content fills
   that prop with \`{ "__resolveType": "experiments" }\`. Branch on
   \`props.<prop>?.["${key}"] === true\`. Server code that already holds the
   page's content client can instead read
   \`const [tests] = await client.resolve("experiments")\`. Treat a missing or
   \`false\` entry as the control.

HARD RULES:
- Never read \`deco_vid\` or call \`assign\` from page code. The page's
  decision has already been made, and making it a second time can disagree
  with the first.
- The control must render when the test is absent, at 0%, or off.`;
}

/** Any other site: Studio assigns nobody there, so the site's split is the
 *  only one there is. */
function siteOwnSplit(key: string): string {
  return `Studio does not assign visitors on this site. Assignment is the site's
own split. Find how this repository already splits traffic for A/B tests, for
example an existing test, a matcher or flag helper, or a cookie-based split.
Reuse that mechanism for \`${key}\` and match its shape exactly. It already
encodes the site's rules for stickiness and hydration.

HARD RULES:
- Do not add an A/B testing script or SDK to the site. The deco-ab-testing
  SDK (\`/_ab/s.js\`, \`window.__ab\`, \`data-ab-*\` attributes) is frozen. Never
  use it.
- If the repository has no split at all, do not invent one. Stop, and report
  that instead of building one.
- A visitor keeps their arm. Never draw it again on each render or page view.
- In React, the first client render must agree with the server's HTML.
  Otherwise the hydration mismatch silently keeps the wrong arm on screen.
  State must start at the server's value.
- The control must render when no assignment is available.
- The arm must reach analytics under the test name \`${key}\` and the arm ids
  above, the way the site already reports experiments. Otherwise the results
  never populate.`;
}

export function buildInstruction(
  experiment: ExperimentToImplement,
  { blocksV8 }: { blocksV8: boolean },
): string {
  const arms = experiment.variants
    .map(
      (v) =>
        `- ${v.id} (${v.role ?? "arm"}, ${v.weight}%): ${
          v.description ?? "no description given"
        }`,
    )
    .join("\n");

  return `Implement the frontend for the A/B test "${experiment.name}" (key \`${experiment.key}\`). It is already registered in the Experiments panel, so this task is only about the site code, not the experiment record.

Arms, as specified when the test was created:
${arms}

${blocksV8 ? experimentsBlockSplit(experiment.key) : siteOwnSplit(experiment.key)}

Steps:
1. Find the element the arm descriptions refer to, and decide how the split
   above reaches it.
2. Implement each arm so its rendered behavior matches its description exactly.
   The arm marked "control" is the baseline and usually needs no change at all,
   but check that its description says so before assuming it.
3. Follow this repo's existing conventions for where such code lives. Match an
   existing pattern rather than inventing a new one.
4. Don't touch unrelated code, and don't create or edit anything in the
   Experiments panel itself. The record already exists.
5. In the PR body, list each arm and how a reviewer can see it without
   waiting for a real assignment. ${
     blocksV8
       ? `In the site editor's preview, "Preview as" switches the test on or off
   (\`__test=${experiment.key}=on|off\` on a Studio preview link), even at 0%.
   Also give the percentage each test should get in the Experiments tab,
   computed from the arms' weights.`
       : `Use the site's own way of forcing an arm, if it has one.`
   }`;
}

export const EXPERIMENT_IMPLEMENT = defineTool({
  name: "EXPERIMENT_IMPLEMENT",
  description:
    "Delegate an already-created experiment's frontend implementation to the Super Agent. It finds the affected element and wires each arm to the split that actually assigns visitors, then opens a PR. On a Blocks v8 site, that split is the `experiments` block of @decocms/blocks, read through an `experiment` rule in content or an `Assignments` prop in code. On any other site, it is the site's own split. Requires the site to have a linked GitHub repository. The operator confirms this action explicitly; EXPERIMENT_CREATE does not trigger it.",
  annotations: {
    title: "Implement Experiment In Frontend",
    readOnlyHint: false,
    destructiveHint: false,
    idempotentHint: false,
    openWorldHint: false,
  },
  inputSchema: z.object({
    site: z.string().min(1),
    key: z.string().min(1),
  }),
  outputSchema: z.object({
    taskBoardItemId: z.string(),
    /** The card's human key (`DECO-07`), so the caller can deep-link to it.
     *  Null when the org has no slug, or for a row predating the key backfill. */
    taskKey: z.string().nullable(),
  }),
  handler: async (input, ctx) => {
    requireAuth(ctx);
    await ctx.access.check();
    const organization = requireOrganization(ctx);
    const project = await findOwnedProject(ctx, organization.id, input.site);
    await assertExperimentsV2(ctx, organization.id);

    const experiment = await ctx.storage.experiments.getByKey(
      organization.id,
      input.site,
      input.key,
    );
    if (!experiment) {
      throw new Error(`No experiment "${input.key}" found on ${input.site}.`);
    }
    if (experiment.variants.length === 0) {
      throw new Error(
        `Experiment "${input.key}" has no variants yet — add them before implementing.`,
      );
    }

    /** A second card would mean a second run, a second branch and a second pull
     *  request for the same change — and the screen follows only one of them. */
    if (experiment.taskBoardItemId) {
      const existing = await ctx.storage.taskBoard.getById(
        experiment.taskBoardItemId,
        organization.id,
      );
      if (existing) {
        return {
          taskBoardItemId: existing.id,
          taskKey:
            organization.slug && existing.keySeq != null
              ? taskKey(organization.slug, existing.keySeq)
              : null,
        };
      }
      // The card was deleted; delegate again.
    }

    const repository = await resolveRepositoryForProject(
      ctx,
      organization.id,
      project,
    );
    if (!repository) {
      throw new Error(
        `${input.site} has no linked GitHub repository — connect one before implementing an experiment.`,
      );
    }

    const owner = await ctx.db
      .selectFrom("member")
      .select(["userId"])
      .where("organizationId", "=", organization.id)
      .where("role", "=", "owner")
      .orderBy("createdAt", "asc")
      .executeTakeFirst();

    const item = await ctx.storage.taskBoard.create({
      organizationId: organization.id,
      title: `Implement experiment: ${experiment.name}`,
      description: buildInstruction(experiment, {
        blocksV8: isBlocksV8Project(project.metadata),
      }),
      // The run's start doesn't move the card; only In Progress cards get their PR linked.
      status: LANES.progress,
      assigneeId: SUPER_AGENT_ASSIGNEE_ID,
      assignedBy: owner?.userId ?? null,
      repositoryId: repository.id,
      repo: repository.path,
      by: ctx.auth.user!.id,
    });
    emitTaskBoardUpdated(organization.id, item);

    /** Linked BEFORE dispatch: a dispatch that throws still leaves the card
     *  findable, and a retry then reuses it rather than forking a second. */
    await ctx.storage.experiments.linkTaskBoardItem(
      organization.id,
      input.site,
      input.key,
      item.id,
    );

    await reactToSuperAgentDelegation(ctx, item);

    return {
      taskBoardItemId: item.id,
      taskKey: organization.slug
        ? taskKey(organization.slug, item.keySeq)
        : null,
    };
  },
});
