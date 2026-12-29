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
 */
export function siteEditorSessionInstructions(
  branch: string | null | undefined,
): string {
  const draft = branch?.trim() || "<branch>";
  return `This project's Site Editor previews this coding session: Studio points its draft \`${draft}\` at this sandbox's dev server.
- The sandbox runs the site's dev server itself (it may still be installing or starting) and restarts it when it stops responding; the person can also restart it from Studio. Do not start another dev server from your shell.
- After changing a section's or loader's Props, run \`npx deco schema push --draft ${draft}\` so the editor's form shows the new fields.
- While you work, the sandbox auto-saves this branch about every 2 minutes as "chore(daemon): checkpoint work in progress" commits, pushed to \`${draft}\` only: never to main, no pull request, nothing published. If the person asked for no commit, tell them plainly that the change is only on this session's branch, and do not revert those commits.`;
}
