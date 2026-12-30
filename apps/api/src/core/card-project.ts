/**
 * The project a card belongs to, by the rule the web's board uses
 * (`entryForTask` in apps/web/src/lib/project-index.ts): the project it is
 * stamped for, then the project of a linked thread, then a project id older
 * clients wrote into `repo`, then the one project pinning its repository. A
 * repository several projects share names none of them.
 */
import { isScopableProject } from "@decocms/shared/sdk";

interface AttributedCard {
  virtualMcpId: string | null;
  repo: string | null;
  threads: readonly { virtualMcpId: string | null }[];
}

interface Project {
  id: string;
  metadata?: {
    repository?: { url?: string; owner: string; name: string } | null;
  } | null;
}

const normalizeRepo = (label: string) => label.trim().toLowerCase();

export function cardProjectFinder(
  orgProjects: readonly Project[],
): (card: AttributedCard) => string | null {
  const ids = new Set<string>();
  /** Null for a repository several projects pin. */
  const byRepo = new Map<string, string | null>();
  for (const project of orgProjects) {
    if (!isScopableProject(project)) continue;
    ids.add(project.id);
    const repository = project.metadata?.repository;
    if (!repository?.url) continue;
    const repo = normalizeRepo(`${repository.owner}/${repository.name}`);
    byRepo.set(repo, byRepo.has(repo) ? null : project.id);
  }
  return (card) => {
    const named = [
      card.virtualMcpId?.trim(),
      ...card.threads.map((thread) => thread.virtualMcpId),
      card.repo?.trim(),
    ].find((id) => id && ids.has(id));
    return named ?? byRepo.get(normalizeRepo(card.repo ?? "")) ?? null;
  };
}
