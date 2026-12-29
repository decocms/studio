/**
 * The hosted-CMS draft a coding session's Site Editor preview is wired to, by
 * its branch: Studio (web) names the draft after the thread's branch, and the
 * agent's instructions name the same draft. Null for a sandbox whose branch is
 * a synthetic key (`thread:<id>[/<connection>]`, a repository bound with
 * `load_repo`) or the git ref derived from one (`sandbox/thread-…`,
 * `sandbox-thread-…`): the web holds the key, the agent the ref, and only the
 * API knows how one maps to the other (it depends on the git provider), so
 * neither side wires or mentions a draft for such a session.
 */
export function siteEditorDraftName(
  branch: string | null | undefined,
): string | null {
  const name = branch?.trim();
  if (!name) return null;
  if (/^thread:/.test(name) || /^sandbox[/-]thread-/.test(name)) return null;
  return name;
}
