/**
 * GIT_ACCOUNT_* / REPOSITORY_* — first-class git provider accounts and
 * repositories (migration 199). App-only: the web's repo picker and settings
 * call these; models never see them.
 *
 * Provider calls go straight to the provider REST API through the client the
 * account's `type` selects. Connecting an account via OAuth is a browser
 * redirect flow (see `api/routes/git-providers.ts`); tokens are accepted here.
 */

import { listOrgRepoChoices } from "@/git-providers/repo-choices";
import { parsePreviewHost } from "@/git-providers/preview-url";

import { z } from "zod";
import {
  GitProviderAccountSchema,
  GitProviderKindSchema,
  parseRepoUrl,
  RepositorySchema,
  SandboxImageSchema,
  RepoRefSchema,
} from "@decocms/shared/git-providers";
import {
  SiteRepoNameSchema,
  SiteTemplateIdSchema,
  siteTemplate,
} from "@decocms/shared/site-templates";
import { defineTool } from "@/core/define-tool";
import {
  getUserId,
  requireAuth,
  requireOrganization,
  type StudioContext,
} from "@/core/studio-context";
import {
  accountAccessIssue,
  clientForAccount,
  principalForToken,
  providerCapabilities,
} from "@/git-providers";
import type { GitProviderAccountRecord } from "@/storage/git-provider-accounts";
import { announceConnected } from "@/tools/channels/provider";
import { listRecentPushes } from "@/monitoring/order-pushes";
import type { RepositoryRecord } from "@/storage/repositories";

const RepoSummarySchema = z.object({
  ref: RepoRefSchema,
  externalId: z.string(),
  defaultBranch: z.string().nullable(),
  webUrl: z.string(),
  visibility: z.enum(["public", "private", "internal"]),
  description: z.string().nullable(),
  updatedAt: z.string().nullable(),
});

const AccountOutputSchema = GitProviderAccountSchema.extend({
  /** False for a backfilled GitHub account this deployment cannot mint for yet. */
  servable: z.boolean(),
  accessIssue: z
    .enum([
      "revoked",
      "provider_unavailable",
      "installation_missing",
      "authorization_required",
      "no_repositories",
    ])
    .nullable(),
  connectedBy: z.object({ name: z.string() }).nullable(),
});

function toAccountOutput(
  account: GitProviderAccountRecord,
): z.infer<typeof AccountOutputSchema> {
  const {
    credentialConnectionId: _bridge,
    installationAuthorizedBy: _authorization,
    installationRepositoryIds: _repositoryScope,
    ...entity
  } = account;
  const accessIssue = accountAccessIssue(account);
  return { ...entity, servable: accessIssue === null, accessIssue };
}

function toRepositoryOutput(
  repo: RepositoryRecord,
): z.infer<typeof RepositorySchema> {
  const { legacyConnectionId: _bridge, ...entity } = repo;
  return entity;
}

async function requireAccount(
  ctx: StudioContext,
  organizationId: string,
  accountId: string,
): Promise<GitProviderAccountRecord> {
  const account = await ctx.storage.gitProviderAccounts.get(
    accountId,
    organizationId,
  );
  if (!account) throw new Error("Git account not found");
  return account;
}

export const GIT_PROVIDER_CAPABILITIES = defineTool({
  name: "GIT_PROVIDER_CAPABILITIES",
  description:
    "Which git providers this deployment can connect through Studio-owned credentials, and the URLs that start each connect flow.",
  annotations: {
    title: "Git provider capabilities",
    readOnlyHint: true,
    destructiveHint: false,
    idempotentHint: true,
    openWorldHint: false,
  },
  _meta: { ui: { visibility: "app" } },
  inputSchema: z.object({}),
  outputSchema: z.object({
    github: z.object({
      configured: z.boolean(),
      /** Local CLI connect uses POST and never redirects to OAuth. */
      cliConnectPath: z.string().nullable(),
      /** Org-scoped path that starts the OAuth proof + installation sync. */
      connectPath: z.string().nullable(),
      /** Org-scoped path that sends the user to install the App on a new account. */
      installPath: z.string().nullable(),
    }),
    gitlab: z.object({
      /** Hosts with an OAuth application configured; other hosts use a token. */
      oauthHosts: z.array(z.string()),
      connectPath: z.string().nullable(),
    }),
    bitbucket: z.object({
      /** `["bitbucket.org"]` when an OAuth consumer is configured; tokens work either way. */
      oauthHosts: z.array(z.string()),
      connectPath: z.string().nullable(),
    }),
  }),
  handler: async (_input, ctx) => {
    requireAuth(ctx);
    const organization = requireOrganization(ctx);
    const base = `/api/${organization.slug ?? organization.id}/git-providers`;
    const capabilities = providerCapabilities();
    const github = capabilities.github.configured;
    const cli = capabilities.github.cli;
    return {
      github: {
        configured: github || cli,
        cliConnectPath: cli ? `${base}/github/cli/connect` : null,
        connectPath: github ? `${base}/github/connect` : null,
        installPath: github ? `${base}/github/install` : null,
      },
      gitlab: {
        oauthHosts: capabilities.gitlab.hosts,
        connectPath: capabilities.gitlab.configured
          ? `${base}/gitlab/connect`
          : null,
      },
      bitbucket: {
        oauthHosts: capabilities.bitbucket.hosts,
        connectPath: capabilities.bitbucket.configured
          ? `${base}/bitbucket/connect`
          : null,
      },
    };
  },
});

export const GIT_ACCOUNT_LIST = defineTool({
  name: "GIT_ACCOUNT_LIST",
  description: "List the git provider accounts connected to this organization.",
  annotations: {
    title: "List git accounts",
    readOnlyHint: true,
    destructiveHint: false,
    idempotentHint: true,
    openWorldHint: false,
  },
  _meta: { ui: { visibility: "app" } },
  inputSchema: z.object({}),
  outputSchema: z.object({ accounts: z.array(AccountOutputSchema) }),
  handler: async (_input, ctx) => {
    requireAuth(ctx);
    await ctx.access.check();
    const organization = requireOrganization(ctx);
    const accounts = await ctx.storage.gitProviderAccounts.listByOrg(
      organization.id,
    );
    return { accounts: accounts.map(toAccountOutput) };
  },
});

export const GIT_ACCOUNT_CONNECT_TOKEN = defineTool({
  name: "GIT_ACCOUNT_CONNECT_TOKEN",
  description:
    "Connect a git provider account with an access token: a GitLab personal, project or group token, or a Bitbucket Cloud repository, project or workspace access token. Bitbucket also needs the workspace slug, because an access token cannot name itself. Validates the token against the provider before storing it encrypted. Prefer this over OAuth when the account should only reach a subset of repositories: a scoped token is narrowed by the provider, an OAuth grant reaches everything its user can.",
  annotations: {
    title: "Connect git account with a token",
    readOnlyHint: false,
    destructiveHint: false,
    idempotentHint: true,
    openWorldHint: true,
  },
  _meta: { ui: { visibility: "app" } },
  inputSchema: z.object({
    type: GitProviderKindSchema.describe(
      "Provider; gitlab and bitbucket accept tokens (GitHub connects through the App)",
    ),
    host: z
      .string()
      .min(1)
      .describe(
        "Provider host, e.g. gitlab.com, gitlab.acme.com or bitbucket.org",
      ),
    token: z.string().min(1).describe("Access token with api scope"),
    workspace: z
      .string()
      .min(1)
      .optional()
      .describe(
        "Bitbucket workspace slug the token belongs to. Required for Bitbucket: an access token cannot name itself, and the workspace is what Studio verifies it against.",
      ),
  }),
  outputSchema: z.object({ account: AccountOutputSchema }),
  handler: async (input, ctx) => {
    requireAuth(ctx);
    await ctx.access.check();
    const organization = requireOrganization(ctx);
    const host = input.host.trim().toLowerCase();
    if (!/^[a-z0-9.-]+(:[0-9]+)?$/.test(host)) {
      throw new Error("host must be a bare hostname, optionally with a port");
    }
    const workspace = input.workspace?.trim().toLowerCase();
    if (input.type === "bitbucket" && !workspace) {
      throw new Error(
        "Connecting Bitbucket with a token needs the workspace slug the token belongs to",
      );
    }
    // Refuses GitHub by policy — see `principalForToken`.
    const principal = await principalForToken(
      input.type,
      host,
      input.token,
      workspace,
    );
    const account = await ctx.storage.gitProviderAccounts.upsert({
      organizationId: organization.id,
      type: input.type,
      host,
      authKind: "token",
      externalAccountId: principal.externalAccountId,
      login: principal.login,
      avatarUrl: principal.avatarUrl,
      createdBy: getUserId(ctx) ?? null,
    });
    await ctx.storage.gitProviderAccountCredentials.upsert({
      connectionId: account.id,
      accessToken: input.token,
      refreshToken: null,
      scope: null,
      expiresAt: null,
      clientId: null,
      clientSecret: null,
      tokenEndpoint: null,
    });
    return { account: toAccountOutput(account) };
  },
});

export const GIT_ACCOUNT_DELETE = defineTool({
  name: "GIT_ACCOUNT_DELETE",
  description:
    "Disconnect a git provider account. Its repositories stay linked but lose credentials (they become anonymous clones) until linked to another account.",
  annotations: {
    title: "Disconnect git account",
    readOnlyHint: false,
    destructiveHint: true,
    idempotentHint: true,
    openWorldHint: false,
  },
  _meta: { ui: { visibility: "app" } },
  inputSchema: z.object({ id: z.string() }),
  outputSchema: z.object({ deleted: z.boolean() }),
  handler: async (input, ctx) => {
    requireAuth(ctx);
    await ctx.access.check();
    const organization = requireOrganization(ctx);
    const deleted = await ctx.storage.gitProviderAccounts.delete(
      input.id,
      organization.id,
    );
    return { deleted };
  },
});

export const REPOSITORY_LIST = defineTool({
  name: "REPOSITORY_LIST",
  description: "List the repositories linked to this organization.",
  annotations: {
    title: "List repositories",
    readOnlyHint: true,
    destructiveHint: false,
    idempotentHint: true,
    openWorldHint: false,
  },
  _meta: { ui: { visibility: "app" } },
  inputSchema: z.object({
    accountId: z
      .string()
      .optional()
      .describe("Only repositories of this account"),
  }),
  outputSchema: z.object({
    repositories: z.array(RepositorySchema.extend({ usable: z.boolean() })),
  }),
  handler: async (input, ctx) => {
    requireAuth(ctx);
    await ctx.access.check();
    const organization = requireOrganization(ctx);
    const repositories = await ctx.storage.repositories.listByOrg(
      organization.id,
      { accountId: input.accountId },
    );
    const choices = await listOrgRepoChoices(ctx, organization.id);
    const reachable = new Set(
      choices.map((choice) => choice.webUrl.toLowerCase()),
    );
    return {
      repositories: repositories.map((repository) => ({
        ...toRepositoryOutput(repository),
        usable: reachable.has(repository.webUrl.toLowerCase()),
      })),
    };
  },
});

export const REPOSITORY_SEARCH = defineTool({
  name: "REPOSITORY_SEARCH",
  description:
    "Search the repositories an account can reach on its provider (not yet linked). Feeds the repository picker.",
  annotations: {
    title: "Search provider repositories",
    readOnlyHint: true,
    destructiveHint: false,
    idempotentHint: true,
    openWorldHint: true,
  },
  _meta: { ui: { visibility: "app" } },
  inputSchema: z.object({
    accountId: z.string(),
    query: z.string().optional(),
    page: z.number().int().min(1).optional(),
    perPage: z.number().int().min(1).max(100).optional(),
  }),
  outputSchema: z.object({
    repositories: z.array(RepoSummarySchema),
    hasMore: z.boolean(),
  }),
  handler: async (input, ctx) => {
    requireAuth(ctx);
    await ctx.access.check();
    const organization = requireOrganization(ctx);
    const account = await requireAccount(ctx, organization.id, input.accountId);
    const client = clientForAccount({ db: ctx.db, vault: ctx.vault }, account);
    return client.listRepos({
      query: input.query,
      page: input.page,
      perPage: input.perPage,
    });
  },
});

export const REPOSITORY_LINK = defineTool({
  name: "REPOSITORY_LINK",
  description:
    "Link a repository to the organization. With an account, the repository is verified against the provider and its facts (id, default branch, visibility) recorded; without one it is linked as an anonymous public clone.",
  annotations: {
    title: "Link repository",
    readOnlyHint: false,
    destructiveHint: false,
    idempotentHint: true,
    openWorldHint: true,
  },
  _meta: { ui: { visibility: "app" } },
  inputSchema: z.object({
    url: z
      .string()
      .min(1)
      .describe(
        "Repository URL (https or ssh), or a bare path like owner/name when accountId is given",
      ),
    accountId: z
      .string()
      .optional()
      .describe("Account whose credentials access the repository"),
  }),
  outputSchema: z.object({ repository: RepositorySchema }),
  handler: async (input, ctx) => {
    requireAuth(ctx);
    await ctx.access.check();
    const organization = requireOrganization(ctx);
    const userId = getUserId(ctx) ?? null;

    if (!input.accountId) {
      const ref = parseRepoUrl(input.url);
      if (!ref) {
        throw new Error(
          "Could not recognise the repository URL. Use a full https URL from GitHub, GitLab or Bitbucket.",
        );
      }
      const repository = await ctx.storage.repositories.upsert({
        organizationId: organization.id,
        ref,
        createdBy: userId,
      });
      return linked(repository);
    }

    const account = await requireAccount(ctx, organization.id, input.accountId);
    const ref = parseRepoUrl(input.url, {
      provider: account.type,
      host: account.host,
    });
    if (!ref) throw new Error("Could not recognise the repository URL or path");
    if (ref.host !== account.host) {
      throw new Error(
        `Repository is on ${ref.host} but the account is on ${account.host}`,
      );
    }
    const client = clientForAccount({ db: ctx.db, vault: ctx.vault }, account);
    const summary = await client.getRepo(ref);
    if (!summary) {
      throw new Error(
        `${ref.path} was not found on ${ref.host} or the account cannot access it`,
      );
    }
    const repository = await ctx.storage.repositories.upsert({
      organizationId: organization.id,
      ref: summary.ref,
      accountId: account.id,
      externalId: summary.externalId,
      defaultBranch: summary.defaultBranch,
      visibility: summary.visibility,
      createdBy: userId,
    });
    return linked(repository);
  },
});

/**
 * A linked repository is what a bot's connect-repo link waits for: the
 * conversation that sent it goes on (`announceConnected`, never throws). The
 * wait belongs to the org, not to the link or the person who opened it: any
 * successful link in the org, by any member and also of a repository already
 * linked, continues it, and a call with no wait left does nothing.
 */
function linked(repository: RepositoryRecord) {
  void announceConnected(
    repository.organizationId,
    repository.id,
    "repository",
    `${repository.host}/${repository.path}`,
  );
  return { repository: toRepositoryOutput(repository) };
}

export const REPOSITORY_CREATE_FROM_TEMPLATE = defineTool({
  name: "REPOSITORY_CREATE_FROM_TEMPLATE",
  description:
    "Create a new private GitHub repository for a site from one of the site templates, owned by the account's user or organization, and link it to the organization.",
  annotations: {
    title: "Create repository from template",
    readOnlyHint: false,
    destructiveHint: false,
    idempotentHint: false,
    openWorldHint: true,
  },
  _meta: { ui: { visibility: "app" } },
  inputSchema: z.object({
    accountId: z
      .string()
      .describe(
        "GitHub account whose user or organization owns the repository",
      ),
    name: SiteRepoNameSchema.describe("Name of the new repository"),
    template: SiteTemplateIdSchema,
  }),
  outputSchema: z.object({ repository: RepositorySchema }),
  handler: async (input, ctx) => {
    requireAuth(ctx);
    await ctx.access.check();
    const organization = requireOrganization(ctx);
    const account = await requireAccount(ctx, organization.id, input.accountId);
    const client = clientForAccount({ db: ctx.db, vault: ctx.vault }, account);
    if (!client.createRepoFromTemplate) {
      throw new Error("Sites can only be created in a GitHub account");
    }
    const summary = await client.createRepoFromTemplate({
      template: siteTemplate(input.template).repo,
      owner: account.login,
      name: input.name,
      private: true,
    });
    if (account.installationRepositoryIds) {
      await ctx.storage.gitProviderAccounts.grantRepository(
        account.id,
        organization.id,
        Number(summary.externalId),
      );
    }
    const repository = await ctx.storage.repositories.upsert({
      organizationId: organization.id,
      ref: summary.ref,
      accountId: account.id,
      externalId: summary.externalId,
      defaultBranch: summary.defaultBranch,
      visibility: summary.visibility,
      createdBy: getUserId(ctx) ?? null,
    });
    return { repository: toRepositoryOutput(repository) };
  },
});

export const REPOSITORY_UPDATE = defineTool({
  name: "REPOSITORY_UPDATE",
  description:
    "Change a linked repository's settings: whether its pushes show on the Monitor's Deploys tab, the host an agent may record as a card's preview URL, and the sandbox image its sandboxes boot from: `default`, or the name of a variant the cluster renders (e.g. `android`, for mobile apps an agent should run on an Android emulator). A variant the cluster lacks degrades to `default`.",
  annotations: {
    title: "Update repository",
    readOnlyHint: false,
    destructiveHint: false,
    idempotentHint: true,
    openWorldHint: false,
  },
  _meta: { ui: { visibility: "app" } },
  inputSchema: z.object({
    id: z.string(),
    sandboxImage: SandboxImageSchema.optional(),
    monitorDeploys: z
      .boolean()
      .optional()
      .describe("Show this repository's pushes on the Monitor's Deploys tab."),
    previewHost: z
      .string()
      .nullable()
      .optional()
      .describe(
        "The one host (e.g. `www.example.com`) an agent may record as a card's preview URL when this repository's CI names no preview; null clears it.",
      ),
  }),
  outputSchema: z.object({ repository: RepositorySchema }),
  handler: async (input, ctx) => {
    requireAuth(ctx);
    await ctx.access.check();
    const organization = requireOrganization(ctx);
    let repository = await ctx.storage.repositories.get(
      input.id,
      organization.id,
    );
    if (repository && input.sandboxImage !== undefined) {
      repository = await ctx.storage.repositories.setSandboxImage(
        input.id,
        organization.id,
        input.sandboxImage,
      );
    }
    if (repository && input.monitorDeploys !== undefined) {
      repository = await ctx.storage.repositories.setMonitorDeploys(
        input.id,
        organization.id,
        input.monitorDeploys,
      );
    }
    if (repository && input.previewHost !== undefined) {
      const previewHost =
        input.previewHost === null ? null : parsePreviewHost(input.previewHost);
      if (input.previewHost !== null && !previewHost) {
        throw new Error(
          "previewHost must be a bare public hostname, e.g. www.example.com",
        );
      }
      repository = await ctx.storage.repositories.setPreviewHost(
        input.id,
        organization.id,
        previewHost,
      );
    }
    if (!repository) throw new Error("Repository not found");
    // Existing sandboxes keep the image they booted with — a SandboxClaim
    // names its template once and the pod cannot be re-imaged under it. The
    // next sandbox for this repo picks the new one up.
    return { repository: toRepositoryOutput(repository) };
  },
});

export const REPOSITORY_DEPLOYS_LIST = defineTool({
  name: "REPOSITORY_DEPLOYS_LIST",
  description:
    "Pushes to the default branch of the repositories monitored for deploys, over the last two weeks, newest first. Commits within the same 15 minutes are one push.",
  annotations: {
    title: "List deploys",
    readOnlyHint: true,
    destructiveHint: false,
    idempotentHint: true,
    openWorldHint: true,
  },
  _meta: { ui: { visibility: "app" } },
  inputSchema: z.object({}),
  outputSchema: z.object({
    deploys: z.array(
      z.object({
        repositoryId: z.string(),
        repositoryPath: z.string(),
        at: z.string(),
        commits: z.array(
          z.object({
            sha: z.string(),
            message: z.string(),
            author: z.string(),
          }),
        ),
      }),
    ),
  }),
  handler: async (_input, ctx) => {
    requireAuth(ctx);
    await ctx.access.check();
    const organization = requireOrganization(ctx);
    const pushes = await listRecentPushes(ctx, organization.id);
    return {
      deploys: pushes.map(({ repositoryId, repositoryPath, push }) => ({
        repositoryId,
        repositoryPath,
        at: push.time,
        commits: push.commits,
      })),
    };
  },
});

export const REPOSITORY_DELETE = defineTool({
  name: "REPOSITORY_DELETE",
  description:
    "Unlink a repository from the organization. Projects and threads bound to it keep the repository URL but lose the link, and resolve by that URL or a legacy connection until the repository is linked again.",
  annotations: {
    title: "Unlink repository",
    readOnlyHint: false,
    destructiveHint: true,
    idempotentHint: true,
    openWorldHint: false,
  },
  _meta: { ui: { visibility: "app" } },
  inputSchema: z.object({ id: z.string() }),
  outputSchema: z.object({ deleted: z.boolean() }),
  handler: async (input, ctx) => {
    requireAuth(ctx);
    await ctx.access.check();
    const organization = requireOrganization(ctx);
    const deleted = await ctx.storage.repositories.delete(
      input.id,
      organization.id,
    );
    return { deleted };
  },
});

export { REPOSITORY_SEARCH_BRANCHES } from "./branches";
export { REPOSITORY_COMMIT_FILES, REPOSITORY_READ_FILE } from "./files";
