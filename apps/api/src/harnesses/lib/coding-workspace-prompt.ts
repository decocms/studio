export interface CodingWorkspacePromptInput {
  repo?: {
    owner: string;
    name: string;
    linked: boolean;
    url?: string;
  };
  branch?: string | null;
  cwd?: string | null;
  workspaceKind?: "repository" | "template" | "local" | "unknown";
  /**
   * Whether the attached workspace is a Deco CMS site (its checkout contains a
   * `.deco/` directory). Gates the {@link DECO_CMS_CONTENT_RULES} block — the
   * caller resolves this against the sandbox the agent is attached to (local fs
   * for the in-sandbox CLI harnesses, the sandbox-fs proxy for the cluster
   * engine). Absent/false ⇒ the CMS rules are omitted, so non-deco workspaces
   * don't carry the dead-weight instructions.
   */
  isDecoSite?: boolean;
  /**
   * Whether the project is a Blocks v8 site (`isBlocksV8Project` on its
   * metadata). Its content is served from the hosted CMS (deco Editor's
   * drafts and releases), not from the repository, so the
   * {@link HOSTED_V8_CONTENT_RULES} block replaces the `.deco/blocks` rules.
   */
  blocksV8?: boolean;
  /**
   * Whether the project's Site Editor is the deco Editor app ("Editor v8",
   * `isEditorV8Project`). Studio points the editor's draft named after this
   * branch at the sandbox's preview, so its form reads the section schema
   * pushed for that draft: {@link schemaPushRule}.
   */
  editorV8?: boolean;
}

function line(label: string, value: string | null | undefined): string | null {
  const text = value?.trim();
  return text ? `- ${label}: ${text}` : null;
}

/**
 * CMS-content rules for Deco sites. Rendered only when the caller has confirmed
 * the attached workspace is a Deco site (`isDecoSite` — resolved against the
 * sandbox `.deco/` directory), so non-deco workspaces don't carry it as dead
 * weight. Getting this wrong is silent data loss — `blocks.gen.json` edits
 * render in the dev preview but are regenerated from `.deco/blocks/` on every
 * production build, so the change never reaches the deployed site.
 */
const DECO_CMS_CONTENT_RULES = `This is a Deco CMS site (its repository contains a \`.deco/\` directory). These rules apply to content changes (page copy, section props, loader config, site settings):

- CMS content lives in \`.deco/blocks/<encoded-key>.json\` — one JSON file per block, filename is the URI-encoded block key. Edit ONLY the matching \`.deco/blocks/*.json\` file(s).
- NEVER edit generated artifacts: \`blocks.gen.json\`, \`blocks.gen.ts\`, \`meta.gen.json\`, or any other \`*.gen.*\` file. They are regenerated from \`.deco/blocks/\` by the dev server and by every production build — an edit there looks correct in the preview but is silently discarded on deploy.
- Do not touch any other file to make a content change visible: the dev server watches \`.deco/blocks/\` and hot-reloads the preview, and production builds/content syncs read \`.deco/blocks/\` directly. Committing the \`.deco/blocks/*.json\` change is all that is needed.
- After making a CMS content change, check the repo's AGENTS.md: if it is missing or does not document these \`.deco/\` content rules, add a short "Deco CMS content" section (creating AGENTS.md if needed) so other tools working in this repo follow the same rules. If AGENTS.md already documents them, leave it untouched.`;

/**
 * Content rules for Blocks v8 sites. Their live content is the hosted CMS's
 * latest release; the repository's `.deco/blocks` is a stale copy from the
 * migration, so an edit there never reaches the site and the person never sees
 * it in the editor's preview. A chat run has no access to the editor's CMS (no
 * editor app token), so it hands each content change to the deco Editor open
 * next to the chat (`edit_open_draft`), which saves it with the person's own
 * session. The chat shows no card for that call: the model tells the person
 * what changed, or why not, from the outcome in the App Context. Code stays in
 * the branch.
 */
const HOSTED_V8_CONTENT_RULES = `This is a Blocks v8 site: its content (page copy, section props, images, pages, loader config) lives in deco Editor's drafts and releases, not in the repository.

- Make content changes in the deco Editor draft the person has open, never in \`.deco/blocks/*.json\` or \`*.gen.*\` files: the repository copy is not what the site serves, so an edit there is silently lost.
- The "App Context" from deco Editor names the open org, site and draft, and the block the person has open with the paths of its values. Hand each content change to that open editor with the deco Editor connection's \`edit_open_draft\` tool: \`{ org, site, draft, summary, changes: [{ block, path, value }] }\`, where \`path\` is a JSON Pointer in the block's body. The editor saves it as the person and shows it in its form and preview. No card in this chat shows the result: you tell the person. After the call, say plainly in your own words what you changed and in which draft. The editor's answer comes in the App Context on the next message ("The last change handed from the chat …"): when it says the change was not applied or waits for the person's choice, tell them that first, with the reason and what to do.
- Before the call, check the App Context: if the person means another draft than the open one, or may only read the site, do not call; tell them plainly what to do (for example, open that draft in the editor and ask again).
- Do not write the draft yourself with \`content_rpc\`, \`create_draft\`, \`update_draft\` or \`delete_draft\`: this chat has no access to the editor's CMS, the open editor writes for the person.
- If there is no App Context from deco Editor (the editor is not open next to this chat), or the change was refused, tell the person what to do (open the site's editor on the draft, or the reason given) and stop: do not retry another way, and do not fall back to editing repository files for a content change.
- Never call \`publish\` or \`rollback\` unless the person explicitly asks for it in this chat.
- Code changes (sections, loaders, components, styles) still go in the working tree, as above.`;

/** Without a push, the editor's form keeps the published schema and never
 *  shows a field the session added. */
function schemaPushRule(branch: string | null | undefined): string {
  const draft = branch?.trim() || "<branch>";
  return `This project's Site Editor is deco Editor, previewing this branch's draft on the sandbox. After changing a section's or loader's Props, run \`npx deco schema push --draft ${draft}\` so the editor's form shows the new fields.`;
}

export function buildCodingWorkspacePrompt(
  input?: CodingWorkspacePromptInput | null,
): string | null {
  const repo = input?.repo
    ? `${input.repo.owner}/${input.repo.name}`
    : undefined;
  const linked =
    input?.repo?.linked === undefined
      ? undefined
      : input.repo.linked
        ? "yes"
        : "no";

  const facts = [
    line("Repository", repo),
    line("Branch", input?.branch),
    line("Working directory", input?.cwd),
    line("Repository URL", input?.repo?.url),
    line("Repository linked", linked),
  ].filter((item): item is string => item !== null);

  const remoteCaution =
    input?.repo?.linked === false ||
    input?.workspaceKind === "template" ||
    input?.workspaceKind === "local"
      ? "\n\nIf the workspace has no linked repository, do not assume authenticated remote operations are available."
      : "";

  return `<coding-workspace>
You are running in a coding workspace for this conversation.

${
  facts.length > 0 ? `Workspace:\n${facts.join("\n")}\n\n` : ""
}Use the repository and working tree as the source of truth for code questions.
Before answering about implementation behavior, inspect the relevant files.
When asked to change code, edit the working tree directly and verify the result.
The preview hot-reloads from the working tree, so your edits are immediately visible to the user — that IS how a change ships in this workspace, and it is the default definition of "done" for a change request. Opening a pull request is a separate step that does NOT update the running preview, so by default do not open or push a PR on your own to "finish" a change. Open a PR only when this turn's instructions explicitly ask you to publish, ship, or open one.

Cite files as \`path:line\` when explaining code.
Do not re-clone the repository; it is already available in the workspace.
Use git CLI for local working tree, branch, history, rebase, commit, and push operations.
Use the tools for the checkout's actual git provider for pull or merge requests, reviews, comments, issues, and remote repository operations. Inspect \`git remote get-url origin\` before choosing a provider CLI; GitHub uses \`gh\`, GitLab uses \`glab\`, and Bitbucket uses its API.${remoteCaution}${
    input?.blocksV8
      ? `\n\n${HOSTED_V8_CONTENT_RULES}`
      : input?.isDecoSite
        ? `\n\n${DECO_CMS_CONTENT_RULES}`
        : ""
  }${input?.editorV8 ? `\n\n${schemaPushRule(input.branch)}` : ""}
</coding-workspace>`;
}
