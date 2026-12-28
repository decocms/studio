/**
 * How the site's repository is named between the org's linked repositories
 * and the store profile's `code_repo`: `owner/name` on GitHub, its URL on any
 * other host, as the engine reads it.
 */

import type { SiteProfile } from "./diagnosis-schema.ts";

interface LinkedRepo {
  host: string;
  path: string;
  webUrl: string;
}

const GITHUB = "github.com";

export function codeRepoOf(repo: LinkedRepo): string {
  return repo.host.toLowerCase() === GITHUB ? repo.path : repo.webUrl;
}

/** `owner/name` on GitHub, `host/path` elsewhere. */
export function repoLabel(raw: string): string {
  return raw
    .trim()
    .replace(/^[a-z][a-z0-9+.-]*:\/\//i, "")
    .replace(/\/+$/, "")
    .replace(/\.git$/, "")
    .replace(/^github\.com\//i, "");
}

/** The linked repository a saved `code_repo` names. */
export function findLinkedRepo<R extends LinkedRepo>(
  codeRepo: string | null | undefined,
  repos: readonly R[],
): R | undefined {
  if (!codeRepo) return undefined;
  const key = repoLabel(codeRepo).toLowerCase();
  return repos.find((r) => repoLabel(codeRepoOf(r)).toLowerCase() === key);
}

/** The repository the analysis reads: the one picked, else the one on the
 *  site's project in Studio. */
export function currentRepo(
  profile: SiteProfile,
): { label: string; picked: boolean } | null {
  if (profile.code_repo) {
    return { label: repoLabel(profile.code_repo), picked: true };
  }
  const detected = profile.sources?.repository;
  if (!detected) return null;
  const host = detected.host ?? GITHUB;
  return {
    label: repoLabel(`${host}/${detected.owner}/${detected.name}`),
    picked: false,
  };
}
