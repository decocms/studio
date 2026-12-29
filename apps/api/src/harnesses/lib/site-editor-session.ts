import { siteEditorDraftName } from "@decocms/shared/site-editor-draft";

/**
 * What a coding session in an "Editor v8" project (`isEditorV8Project`) is
 * told about its Site Editor, the deco Editor app. Studio points the editor's
 * draft named after the session's branch at the sandbox's dev server (the web's
 * `useCodingSessionDraft`), so the agent must keep that server the one the
 * preview shows, push the section schema for that draft, and know what the
 * daemon's autosave (`daemon-go/internal/gitx/autosave.go`) does to the branch.
 *
 * One text for every harness: Decopilot renders it in its coding workspace
 * prompt, a sandbox-hosted harness (Claude Code, Codex) in its instructions.
 * Null when the branch names no draft (`siteEditorDraftName`): Studio wires
 * none for that session.
 */
export function siteEditorSessionInstructions(
  branch: string | null | undefined,
): string | null {
  const draft = siteEditorDraftName(branch);
  if (!draft) return null;
  return `This project's Site Editor previews this coding session: Studio points its draft \`${draft}\` at this sandbox's dev server.
- The sandbox starts the site's dev script itself (the project's dev command, or the repository's \`dev\` or \`start\` script; it may still be installing or starting) and restarts it when it stops responding. Do not start another dev server from your shell; to reach the running one, find its port with \`ss -ltnp\`.
- After changing a section's or loader's Props, run \`npx deco schema push --draft ${draft}\` so the editor's form shows the new fields.
- While you work, the sandbox auto-saves this branch about every 2 minutes as "chore(daemon): checkpoint work in progress" commits, pushed to \`${draft}\` only: never to main, no pull request, nothing published. If the person asked for no commit, tell them plainly that the change is only on this session's branch, and do not revert those commits.`;
}
