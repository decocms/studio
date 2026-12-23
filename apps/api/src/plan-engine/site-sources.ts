/**
 * Before each analysis the app discovers the store — domain, Deco Analytics
 * slug and repository — from the site project; the profile form is only an
 * override. A failure goes into `errors` and never aborts the analysis.
 */

import {
  type LinkedRepo,
  pickStudioProject,
  type StudioProject,
  type VirtualMcpItem,
} from "./studio-project.ts";
import type { SiteSources } from "./types.ts";

const errorOf = (err: unknown) =>
  err instanceof Error ? err.message : String(err);

/** Without the list, a project's repository still counts, just not as linked. */
async function linkedReposOf(
  read: (() => Promise<readonly LinkedRepo[]>) | undefined,
): Promise<readonly LinkedRepo[]> {
  try {
    return (await read?.()) ?? [];
  } catch {
    return [];
  }
}

export async function detectSiteSources(opts: {
  /** The org's Virtual MCPs. */
  projects: () => Promise<readonly VirtualMcpItem[]>;
  /** The repositories linked to the org; a project with one of them wins a tie. */
  linkedRepos?: () => Promise<readonly LinkedRepo[]>;
  orgSlug: string;
  /** Already-known domain (profile), to choose among several projects. */
  domain: string | null;
  now: string;
}): Promise<{ sources: SiteSources; project: StudioProject | null }> {
  const errors: string[] = [];
  let project: StudioProject | null = null;
  try {
    const [items, linkedRepos] = await Promise.all([
      opts.projects(),
      linkedReposOf(opts.linkedRepos),
    ]);
    project = pickStudioProject(items, {
      orgSlug: opts.orgSlug,
      domain: opts.domain,
      linkedRepos,
    });
    if (!project) errors.push("nenhum projeto de site nesta org do Studio");
  } catch (err) {
    errors.push(`projeto do Studio: ${errorOf(err)}`);
  }

  return {
    project,
    sources: {
      detected_at: opts.now,
      studio_project: project
        ? {
            id: project.id,
            title: project.title,
            site_slug: project.site_slug,
            domain: project.domain,
            runtime: project.runtime,
          }
        : null,
      repository: project?.repository ?? null,
      errors,
    },
  };
}
