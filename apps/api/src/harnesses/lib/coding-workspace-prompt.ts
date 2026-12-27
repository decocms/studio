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
 * it in the editor's preview. Content goes into a deco Editor draft through
 * the editor's tools (the same ones its UI calls); code stays in the branch.
 */
const HOSTED_V8_CONTENT_RULES = `This is a Blocks v8 site: its content (page copy, section props, images, pages, loader config) lives in deco Editor's drafts and releases, not in the repository.

- Make content changes in a deco Editor draft, never in \`.deco/blocks/*.json\` or \`*.gen.*\` files: the repository copy is not what the site serves, so an edit there is silently lost.
- Use the deco Editor connection's tools. The draft the person has open is named in the "App Context" from deco Editor (org, site, draft); without it, ask which draft to use (\`list_drafts\`). Read with \`content_rpc\` (\`cms.index\`, \`cms.blocks\`) and write with \`content_rpc\` \`blocks.apply\` on that draft. The editor and its preview show each save.
- Never call \`publish\` or \`rollback\` unless the person explicitly asks for it in this chat.
- If the editor's tools are not available or refuse the call, tell the person and stop: do not fall back to editing repository files for a content change.
- Code changes (sections, loaders, components, styles) still go in the working tree, as above.`;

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
  }
</coding-workspace>`;
}
