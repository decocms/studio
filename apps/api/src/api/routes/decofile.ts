/**
 * Sandbox-less decofile API — the CMS write/read/publish surface for Fast
 * Preview projects. The branch head on GitHub IS the draft: reads merge
 * `.deco/blocks/*.json` at head, writes land as (coalesced) commits, publish
 * merges the branch into the default branch. No sandbox is involved.
 *
 *   GET    /api/:org/decofile/:virtualMcpId/:branch           read (session OR ?token=)
 *   PATCH  /api/:org/decofile/:virtualMcpId/:branch           write blocks (session; 409 block-conflict on a stale `expect`)
 *   POST   /api/:org/decofile/:virtualMcpId/:branch/publish   merge into default (session)
 *   GET    /api/:org/decofile/:virtualMcpId/:branch/status    drift vs default (session)
 *
 * With the org's `cms_auto_commit` flag off, a write is held in Studio instead
 * (decofile/pending-blocks.ts): reads lay it over the head, and publish
 * commits it first. With it on and `cms_background_commit` on, a write is held
 * the same way, answered at once, and committed in the background.
 *
 * The surface is inert unless the virtual MCP has both a preview server URL
 * (`previewServerUrl`, legacy `productionUrl`) and a GitHub repo — what a CMS
 * session needs to render and to commit. The project's `fastPreview` switch
 * does NOT gate it; that switch only picks the runtime a NEW thread is stamped
 * with, and gating this on it would strand an already-stamped session.
 *
 * The Blocks v8 hosted CMS is not served here: its content lives on R2
 * behind `/api/cms/:site` (`cms.ts`), which reads no repository.
 *
 * Anonymous access: `resolveOrgFromPath` lets unauthenticated requests through
 * (membership is only enforced for signed-in principals), so the GET handler
 * self-enforces the signed draft token, mirroring automation-webhooks.ts.
 */

import { isBlocksV8Project } from "@decocms/shared/blocks-major";
import { resolvePreviewServerUrl } from "@decocms/shared/deco-site-production-url";
import type { RepositoryBinding } from "@decocms/shared/sdk/types";
import {
  assertSafeDecoBlockKey,
  DRAFT_TOKEN_HEADER,
  isReservedResolverBlockKey,
  PlaintextSecretError,
  sanitizeSecretsForPersistence,
} from "@decocms/shared/decofile";
import { ForbiddenError, UnauthorizedError } from "@/core/access-control";
import {
  CMS_PERMISSIONS,
  type CmsPermission,
} from "@decocms/shared/tools/registry-metadata";
import { Hono, type Context } from "hono";
import { bodyLimit } from "hono/body-limit";
import { createMiddleware } from "hono/factory";
import { z } from "zod";
import { coAuthorFromStudioContext } from "@/lib/co-author-identity";
import { parseRepositoryBinding } from "@/tools/sandbox/sync-git-credentials";
import {
  RepoWriteConflict,
  contentClientForProjectRepo,
  repoErrorStatus,
  repoRateLimitRetryAfterMs,
  type RepoContentClient,
} from "@/git-providers";
import { orgFlagEnabled } from "@decocms/shared/organization/schema";
import {
  BlockConflictError,
  enqueueDecofilePatch,
  type DecofilePatch,
} from "@/decofile/commit-coalescer";
import {
  commitPendingBlocks,
  commitPendingBlocksInBackground,
  decofileQueueKey,
  holdDecofilePatchAtHead,
  pendingVersion,
} from "@/decofile/pending-blocks";
import { signDraftToken, verifyDraftToken } from "@/decofile/draft-token";
import {
  assertNotDefaultBranch,
  BLOCKS_DELETED_ON_BASE,
  BlocksDeletedOnBaseError,
  DEFAULT_BRANCH_READ_ONLY,
  DefaultBranchWriteError,
  repoGitRebase,
} from "@/decofile/git-compat";
import {
  DecofileTooLargeError,
  mergedDocSha,
  readDecofileSnapshot,
  streamDocument,
} from "@/decofile/read-decofile";
import { committedMetaKey, readCommittedMeta } from "@/decofile/read-meta";
import { projectPackagePath } from "@/hosted/blocks-major";
import { orgHasFeature } from "@/core/plan-feature-gate";
import { callerMayReachProject } from "@/core/project-scope";
import type { StudioContext } from "@/core/studio-context";
import type { Env } from "../hono-env";

interface DecofileScope {
  organizationId: string;
  virtualMcpId: string;
  branch: string;
  packagePath: string | null;
  repository: RepositoryBinding;
  /** Present only for session-authenticated (member) requests. */
  userId: string | null;
  previewServerUrl: string | null;
}

/** Opens the project repository's content client (tests pass a fake). */
export type RepoClientFor = typeof contentClientForProjectRepo;

/** The `cms` plan gate (tests pass an answer). */
type HasCms = (ctx: StudioContext, organizationId: string) => Promise<boolean>;

type DecofileEnv = Env & {
  Variables: Env["Variables"] & {
    decofileScope: DecofileScope;
    repoClientFor: RepoClientFor;
    hasCms: HasCms;
    /** The `cms` plan gate's answer. A read runs while it is pending. */
    planHasCms: Promise<boolean>;
  };
};

const BRANCH_RE = /^[a-zA-Z0-9][a-zA-Z0-9/._-]*$/;

function isValidBranch(branch: string): boolean {
  return (
    branch.length > 0 &&
    branch.length <= 255 &&
    !branch.includes("..") &&
    !branch.endsWith("/") &&
    !branch.endsWith(".lock") &&
    BRANCH_RE.test(branch)
  );
}

// Bounds the tree write GitHub does for one commit.
const MAX_PATCH_KEYS = 500;

// Bounds one block's own size — fits real multivariate page blocks that inline a section tree per variant.
const MAX_BLOCK_BYTES = 1024 * 1024;

// Bounds one block key's length — a key becomes a GitHub tree path.
const MAX_BLOCK_KEY_LENGTH = 1024;

// Bounds the raw request body, before it's parsed into memory.
const MAX_PATCH_BODY_BYTES = 8 * 1024 * 1024;

export const patchBodyLimit = bodyLimit({
  maxSize: MAX_PATCH_BODY_BYTES,
  onError: (c) => c.json({ error: "Payload too large" }, 413),
});

export const patchBodySchema = z
  .object({
    set: z.record(z.string(), z.unknown()).optional(),
    delete: z.array(z.string()).optional(),
    expect: z
      .record(
        z.string(),
        z
          .string()
          .regex(/^[0-9a-f]{64}$/)
          .nullable(),
      )
      .optional(),
  })
  .refine(
    (b) => Object.keys(b.set ?? {}).length > 0 || (b.delete?.length ?? 0) > 0,
    { message: "Patch must set or delete at least one block" },
  )
  .refine(
    (b) =>
      Object.keys(b.set ?? {}).length + (b.delete?.length ?? 0) <=
      MAX_PATCH_KEYS,
    { message: `Patch cannot touch more than ${MAX_PATCH_KEYS} blocks` },
  )
  .refine(
    (b) =>
      Object.values(b.set ?? {}).every(
        (value) => JSON.stringify(value).length <= MAX_BLOCK_BYTES,
      ),
    { message: `Each block must be at most ${MAX_BLOCK_BYTES} bytes` },
  )
  .refine(
    (b) =>
      [...Object.keys(b.set ?? {}), ...(b.delete ?? [])].every(
        (key) => key.length <= MAX_BLOCK_KEY_LENGTH,
      ),
    {
      message: `Each block key must be at most ${MAX_BLOCK_KEY_LENGTH} characters`,
    },
  )
  .refine(
    (b) =>
      Object.keys(b.expect ?? {}).every(
        (key) => key in (b.set ?? {}) || (b.delete ?? []).includes(key),
      ),
    { message: "Each expected block must be one the patch sets or deletes" },
  )
  .refine(
    (b) =>
      Object.keys(b.set ?? {}).every((key) => !(b.delete ?? []).includes(key)),
    { message: "A block cannot be both set and deleted in the same patch" },
  );

/** Admits a member, or an anonymous caller holding the draft's token. */
const admitCaller = createMiddleware<DecofileEnv>(async (c, next) => {
  const ctx = c.var.studioContext;
  const organization = ctx.organization;
  if (!organization) {
    return c.json({ error: "Organization scope required" }, 500);
  }

  const virtualMcpId = c.req.param("virtualMcpId");
  const branch = c.req.param("branch");
  if (!virtualMcpId || !branch) {
    return c.json({ error: "virtualMcpId and branch are required" }, 400);
  }
  if (!isValidBranch(branch)) {
    return c.json({ error: `Invalid branch name: ${branch}` }, 400);
  }

  const userId = ctx.auth?.user?.id ?? null;
  if (!userId) {
    // Anonymous: only the plain GET is reachable, and only with a valid token.
    const token = c.req.query("token");
    const isPlainGet =
      c.req.method === "GET" && !c.req.path.match(/\/(publish|status)$/);
    if (!isPlainGet) return c.json({ error: "Unauthorized" }, 401);
    if (
      !token ||
      !verifyDraftToken(token, {
        organizationId: organization.id,
        virtualMcpId,
        branch,
      })
    ) {
      return c.json({ error: "Unauthorized" }, 401);
    }
    return next();
  }

  // Membership alone admits; the permission is what bounds an API key to its
  // allowlist (members hold every CMS key as basic usage), as the hosted CMS
  // routes do.
  try {
    await ctx.access.check(cmsPermissionFor(c.req.method, c.req.path));
  } catch (err) {
    if (err instanceof UnauthorizedError) {
      return c.json({ error: err.message }, 401);
    }
    if (err instanceof ForbiddenError) {
      return c.json({ error: err.message, code: "forbidden" }, 403);
    }
    throw err;
  }

  return next();
});

/** The CMS permission a decofile request needs: publish merges into the
 *  default branch, any other non-GET writes a draft, a GET reads. */
function cmsPermissionFor(method: string, path: string): CmsPermission {
  if (/\/publish$/.test(path)) return CMS_PERMISSIONS.publish;
  if (method === "GET" || method === "HEAD") return CMS_PERMISSIONS.read;
  return CMS_PERMISSIONS.write;
}

/**
 * The `cms` plan gate. These routes are the sandbox-less CMS data plane and
 * are not builtin tools, so `requiresFeature` cannot reach them. Fails OPEN
 * when the gateway has no answer; for an anonymous draft-token reader it can
 * only be answered from cache (no user to mint a JWT for), which is the
 * right bias — a shared preview link must not break on a cold instance.
 *
 * The answer is a call to the gateway whenever this process has none from the
 * last minute, about as long as the read itself. So a GET runs meanwhile, and
 * its response is dropped if the plan says no; what a GET writes awaits
 * `planHasCms` itself.
 */
const requireCmsPlan = createMiddleware<DecofileEnv>(async (c, next) => {
  const ctx = c.var.studioContext;
  const refuse = () =>
    c.json(
      {
        error: "This organization's plan does not include the CMS",
        code: "feature_not_in_plan",
      },
      403,
    );
  const planHasCms = c.get("hasCms")(ctx, ctx.organization!.id);
  c.set("planHasCms", planHasCms);
  if (c.req.method !== "GET") return (await planHasCms) ? next() : refuse();

  const [allowed] = await Promise.all([planHasCms, next()]);
  if (allowed) return;
  await c.res.body?.cancel();
  c.res = undefined;
  c.res = refuse();
});

/**
 * Resolves the virtual MCP, enforces the Fast Preview gate, and stashes the
 * scope for handlers.
 */
const resolveDecofileScope = createMiddleware<DecofileEnv>(async (c, next) => {
  const ctx = c.var.studioContext;
  const organization = ctx.organization!;
  const virtualMcpId = c.req.param("virtualMcpId")!;
  const branch = c.req.param("branch")!;
  const userId = ctx.auth?.user?.id ?? null;

  const virtualMcp = await ctx.storage.virtualMcps.findById(virtualMcpId);
  if (!virtualMcp || virtualMcp.organization_id !== organization.id) {
    return c.json({ error: "Virtual MCP not found" }, 404);
  }
  // A member whose role is scoped to some of the org's projects reaches only
  // those projects' drafts, as the org's project tools enforce. An anonymous
  // reader holds a draft token, which only such a member could have minted.
  if (userId && !(await callerMayReachProject(ctx, virtualMcpId))) {
    return c.json(
      {
        error: "This project is outside your access",
        code: "project_not_allowed",
      },
      403,
    );
  }
  const metadata = (virtualMcp.metadata as Record<string, unknown>) ?? null;

  // A Blocks v8 site (its "Blocks v8 site" switch, which an org admin turns
  // on) keeps its content on the hosted CMS (R2, `/api/cms/:site`): a write
  // or a publish here would commit content to git or merge a branch into
  // main, which deploys. Refused before any repository lookup, whatever the client.
  if (c.req.method !== "GET" && isBlocksV8Project(metadata)) {
    return c.json(
      {
        error: "A Blocks v8 site's content is on the hosted CMS, not git",
        code: "hosted_cms",
      },
      409,
    );
  }

  /** Gated on what the CMS runtime NEEDS — a preview server and (below) a repo.
   *  Never on `metadata.fastPreview`: that is the default runtime for new
   *  threads, and gating the data plane on it would strand a session already
   *  stamped `cms` the moment someone flips the switch off. */
  const previewServerUrl = resolvePreviewServerUrl(metadata);
  if (!previewServerUrl) {
    return c.json({ error: "Project has no preview server configured" }, 404);
  }

  const connectionIds =
    virtualMcp.connections?.map((conn) => conn.connection_id) ?? [];
  const repository = parseRepositoryBinding(metadata, connectionIds);
  if (!repository) {
    return c.json(
      { error: "Project has no repository", code: "no_repository" },
      404,
    );
  }

  c.set("decofileScope", {
    organizationId: organization.id,
    virtualMcpId,
    branch,
    packagePath: projectPackagePath(metadata),
    repository,
    userId,
    previewServerUrl,
  });
  return next();
});

function signScopeDraftToken(scope: DecofileScope): string {
  return signDraftToken({
    organizationId: scope.organizationId,
    virtualMcpId: scope.virtualMcpId,
    branch: scope.branch,
  });
}

/**
 * The authority (host[:port]) the editor should bake into the `?__draft=`
 * pointer. This request reached the API itself, so its Host (or the proxy's X-Forwarded-Host) is an authority the
 * preview server can pull the draft from anonymously.
 */
function requestApiHost(c: Context<DecofileEnv>): string {
  return c.req.header("x-forwarded-host") ?? new URL(c.req.url).host;
}

async function contentClientForScope(
  c: Context<DecofileEnv>,
): Promise<RepoContentClient> {
  const scope = c.get("decofileScope");
  return c.var.repoClientFor(
    c.var.studioContext,
    scope.organizationId,
    scope.repository,
  );
}

/**
 * Create the branch an editor opened before it existed, at the commit its read
 * answers. A refusal is only logged: the content opens, and the first save
 * reports it.
 */
async function createDraftBranch(
  c: Context<DecofileEnv>,
  client: RepoContentClient,
  { sha }: { sha: string },
): Promise<void> {
  const { branch } = c.get("decofileScope");
  try {
    if (!(await c.get("planHasCms"))) return;
    await client.createBranch(branch, sha);
  } catch (err) {
    // Any refusal reads as "already exists", so ask before believing it.
    const conflict = err instanceof RepoWriteConflict;
    if (conflict && (await client.getBranch(branch).catch(() => null))) return;
    const reason = conflict ? (err.cause ?? err) : err;
    console.warn("decofile: could not create the draft branch", {
      error: reason instanceof Error ? reason.message : String(reason),
    });
  }
}

/**
 * Start the background commit of saves an earlier one left held, e.g. on a
 * replica that stopped mid-commit, when the org commits in the background.
 * Called from an editor's read, so a reopened editor finishes the job; the
 * read does not wait for it.
 */
async function resumeBackgroundCommit(
  c: Context<DecofileEnv>,
  client: RepoContentClient,
): Promise<void> {
  if (!(await c.get("planHasCms"))) return;
  const scope = c.get("decofileScope");
  const ctx = c.var.studioContext;
  const flags = (
    await ctx.storage.organizationSettings.get(scope.organizationId)
  )?.flags;
  if (
    !orgFlagEnabled(flags, "cms_auto_commit") ||
    !orgFlagEnabled(flags, "cms_background_commit")
  ) {
    return;
  }
  commitPendingBlocksInBackground(ctx.storage.decofilePendingBlocks, scope, {
    client,
    branch: scope.branch,
    packagePath: scope.packagePath,
    coAuthor: coAuthorFromStudioContext(ctx),
  });
}

function errorResponse(c: Context<DecofileEnv>, err: unknown) {
  const message = err instanceof Error ? err.message : String(err);
  if (err instanceof BlockConflictError) {
    return c.json(
      { error: message, code: "block-conflict", blocks: err.blocks },
      409,
    );
  }
  if (err instanceof DefaultBranchWriteError) {
    return c.json({ error: message, code: DEFAULT_BRANCH_READ_ONLY }, 409);
  }
  if (err instanceof BlocksDeletedOnBaseError) {
    return c.json(
      { error: message, code: BLOCKS_DELETED_ON_BASE, blocks: err.blocks },
      409,
    );
  }
  if (err instanceof DecofileTooLargeError) {
    return c.json({ error: message, code: "decofile-too-large" }, 413);
  }
  if (err instanceof RepoWriteConflict) return c.json({ error: message }, 409);
  const retryAfterMs = repoRateLimitRetryAfterMs(err);
  if (retryAfterMs !== undefined) {
    return c.json({ error: message }, 429, {
      "Cache-Control": "no-store",
      "Retry-After": String(Math.ceil((retryAfterMs ?? 60_000) / 1000)),
    });
  }
  const providerStatus = repoErrorStatus(err);
  if (providerStatus !== null) {
    /** 401/403 from the provider means OUR credential, not the caller's — map
     *  it to 502 so the client doesn't treat it as a Studio auth failure. */
    const status =
      providerStatus === 404
        ? 404
        : providerStatus === 409 || providerStatus === 422
          ? 409
          : 502;
    return c.json({ error: message }, status);
  }
  return c.json({ error: message }, 500);
}

export function createDecofileRoutes(
  options: { repoClientFor?: RepoClientFor; hasCms?: HasCms } = {},
) {
  const app = new Hono<DecofileEnv>();
  const repoClientFor = options.repoClientFor ?? contentClientForProjectRepo;
  const hasCms: HasCms =
    options.hasCms ?? ((ctx, orgId) => orgHasFeature(ctx, orgId, "cms"));
  app.use("*", async (c, next) => {
    c.set("repoClientFor", repoClientFor);
    c.set("hasCms", hasCms);
    await next();
  });

  // Matches the bare path too; registering that as well runs the gates twice.
  app.use(
    "/:virtualMcpId/:branch/*",
    admitCaller,
    requireCmsPlan,
    resolveDecofileScope,
  );

  app.get("/:virtualMcpId/:branch", async (c) => {
    const scope = c.get("decofileScope");
    // A site runtime pulling a draft anonymously names itself (`?site=`): it
    // renders the draft with ITS secrets, so the token's org must own that
    // site, and the runtime only uses a draft whose response confirms it.
    // The org is the boundary (its secrets are the ones rendered): a draft
    // from another of the org's projects is still the org's own.
    const site = scope.userId ? undefined : c.req.query("site");
    if (site !== undefined) {
      const owner = await c.var.studioContext.storage.orgSites.getBySlug(site);
      if (owner?.organizationId !== scope.organizationId) {
        return c.json({ error: "This draft is not for that site" }, 403);
      }
    }
    try {
      const client = await contentClientForScope(c);
      const snapshot = await readDecofileSnapshot(
        client,
        scope.branch,
        scope.packagePath,
        // Thread-scoped branches are minted client-side and only materialize
        // on GitHub at first CMS touch (the sandbox flow forks locally at
        // clone time; this is the sandbox-less equivalent). Editor sessions
        // only — an anonymous draft pull of a missing branch keeps 404ing.
        { missingReadsDefault: !!scope.userId },
      );
      const branchReady = snapshot.branchMissing
        ? createDraftBranch(c, client, snapshot)
        : null;

      const pending =
        await c.var.studioContext.storage.decofilePendingBlocks.list(scope);
      const version = pendingVersion(snapshot.sha, pending);
      if (scope.userId && pending.length > 0) {
        void resumeBackgroundCommit(c, client).catch((err) => {
          console.warn("decofile: could not resume a background commit", {
            error: err instanceof Error ? err.message : String(err),
          });
        });
      }

      const token = signScopeDraftToken(scope);
      const headers: Record<string, string> = {
        ETag: `"${version}"`,
        "Cache-Control": "no-store",
        "Access-Control-Allow-Origin": "*",
      };
      if (site !== undefined) headers["x-deco-draft-site"] = site;
      if (scope.userId) {
        // The editor's browser keeps the document and asks if it changed. Its
        // tag covers what the version doesn't, such as the project's path. When
        // the fields around the decofile change, bump MERGED_DOC_FORMAT.
        const tag = mergedDocSha(version, scope.packagePath, "doc");
        headers.ETag = `"${tag}"`;
        headers["Cache-Control"] = "private, no-cache";
        headers[DRAFT_TOKEN_HEADER] = token;
      }
      // The edge weakens the tag of a response it compresses (`W/"…"`).
      const known = c.req.header("if-none-match")?.replace(/^W\//, "");
      // An open editor asks with the version: has the draft moved?
      if (known === headers.ETag || known === `"${version}"`) {
        // The site may pull with this answer's token: see the body's end below.
        await branchReady;
        return c.body(null, 304, headers);
      }
      headers["content-type"] = "application/json";
      // Hono serves HEAD through this GET handler and drops the body without
      // cancelling it, so never open the document for one.
      if (c.req.method === "HEAD") return c.body(null, 200, headers);
      const signal = c.req.raw.signal;

      // Two consumers, two shapes, distinguished by how they authenticate:
      // the production runtime (anonymous + ?token=) expects the BARE decofile
      // map — it JSON-parses the body and snapshots it over the base blocks,
      // so wrapper keys would become bogus "blocks" and blank the whole draft.
      // The editor (session) gets the wrapper with the version and a fresh
      // draft token, so the preview pointer it builds never carries a stale
      // grant.
      if (!scope.userId) {
        const doc = await snapshot.open({ version, pending });
        // Preview-only: render unscheduled planning posts (see blog-draft-projection).
        const body = streamDocument(doc, {
          appendMembers: doc.previewMembers,
          signal,
        });
        return c.body(body, 200, headers);
      }
      const doc = await snapshot.open({ version, pending });
      const body = streamDocument(doc, {
        prefix: `{"version":${JSON.stringify(version)},"token":${JSON.stringify(token)},"apiHost":${JSON.stringify(requestApiHost(c))},"decofile":`,
        // The site pulls the draft as soon as the editor has the token, so the
        // body ends only once there is a branch to pull.
        suffix: branchReady ? branchReady.then(() => "}") : "}",
        signal,
      });
      return c.body(body, 200, headers);
    } catch (err) {
      return errorResponse(c, err);
    }
  });

  app.get("/:virtualMcpId/:branch/meta", async (c) => {
    const scope = c.get("decofileScope");
    const metaPath = scope.packagePath
      ? `${scope.packagePath}/.deco/meta.gen.json`
      : ".deco/meta.gen.json";
    try {
      const client = await contentClientForScope(c);
      /** The thread branch may not be materialized on GitHub yet: it forks
       *  from default at first CMS touch, with the schema default has. A branch
       *  that exists without one is not looked up twice: the client reads the
       *  deployed site's schema then. */
      const head =
        (await client.getBranch(scope.branch)) ??
        (await client.getBranch(await client.getDefaultBranch()));
      const absent = { error: "meta.gen.json not committed" };
      if (!head) return c.json(absent, 404);
      // The browser keeps the schema and asks whether it changed.
      const headers = {
        ETag: `"${committedMetaKey(head.sha, metaPath)}"`,
        "Cache-Control": "private, no-cache",
        "Access-Control-Allow-Origin": "*",
      };
      // The edge weakens the tag of a response it compresses (`W/"…"`).
      const known = c.req.header("if-none-match")?.replace(/^W\//, "");
      if (known === headers.ETag) return c.body(null, 304, headers);
      const text = await readCommittedMeta(client, head.sha, metaPath);
      if (text === null) return c.json(absent, 404);
      return c.body(text, 200, {
        ...headers,
        "content-type": "application/json",
      });
    } catch (err) {
      return errorResponse(c, err);
    }
  });

  app.patch("/:virtualMcpId/:branch", patchBodyLimit, async (c) => {
    const scope = c.get("decofileScope");
    const ctx = c.var.studioContext;

    const parsed = patchBodySchema.safeParse(
      await c.req.json().catch(() => null),
    );
    if (!parsed.success) {
      return c.json(
        { error: "Invalid body", details: parsed.error.issues },
        400,
      );
    }
    let patch: DecofilePatch;
    try {
      patch = sanitizeSecretsForPersistence(parsed.data);
    } catch (err) {
      if (err instanceof PlaintextSecretError) {
        return c.json({ error: err.message }, 400);
      }
      throw err;
    }

    for (const key of [
      ...Object.keys(patch.set ?? {}),
      ...(patch.delete ?? []),
    ]) {
      try {
        assertSafeDecoBlockKey(key);
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err);
        return c.json({ error: message }, 400);
      }
    }
    for (const [key, value] of Object.entries(patch.set ?? {})) {
      if (typeof value !== "object" || value === null || Array.isArray(value)) {
        return c.json({ error: `Block "${key}" must be a JSON object` }, 400);
      }
      // Deletes of resolver-shaped keys stay allowed above so a shadow is repairable.
      if (isReservedResolverBlockKey(key)) {
        return c.json(
          {
            error: `Block key "${key}" collides with a framework resolver module and cannot be written`,
          },
          400,
        );
      }
    }

    try {
      const client = await contentClientForScope(c);
      await assertNotDefaultBranch(client, scope.branch);
      const pendingStorage = ctx.storage.decofilePendingBlocks;
      const settings = await ctx.storage.organizationSettings.get(
        scope.organizationId,
      );
      const autoCommit = orgFlagEnabled(settings?.flags, "cms_auto_commit");
      const deps = {
        client,
        branch: scope.branch,
        packagePath: scope.packagePath,
        coAuthor: coAuthorFromStudioContext(ctx),
      };
      let version: string;
      if (
        autoCommit &&
        !orgFlagEnabled(settings?.flags, "cms_background_commit")
      ) {
        // Held saves first: this patch's `expect` was made against them.
        await commitPendingBlocks(pendingStorage, scope, deps);
        version = await enqueueDecofilePatch(
          decofileQueueKey(scope),
          deps,
          patch,
        );
      } else {
        version = await holdDecofilePatchAtHead({
          storage: pendingStorage,
          scope,
          client,
          packagePath: scope.packagePath,
          patch,
          userId: scope.userId,
        });
        if (autoCommit) {
          commitPendingBlocksInBackground(pendingStorage, scope, deps);
        }
      }
      const token = signScopeDraftToken(scope);
      return c.json({ version, token, apiHost: requestApiHost(c) });
    } catch (err) {
      return errorResponse(c, err);
    }
  });

  app.post("/:virtualMcpId/:branch/publish", async (c) => {
    const scope = c.get("decofileScope");
    try {
      const client = await contentClientForScope(c);
      const baseBranch = await client.getDefaultBranch();
      if (baseBranch === scope.branch) {
        return c.json({ error: "Branch is already the default branch" }, 400);
      }
      const message = `chore(decofile): publish ${scope.branch}`;
      await commitPendingBlocks(
        c.var.studioContext.storage.decofilePendingBlocks,
        scope,
        {
          client,
          branch: scope.branch,
          packagePath: scope.packagePath,
          coAuthor: coAuthorFromStudioContext(c.var.studioContext),
        },
      );
      try {
        let sha: string | null;
        try {
          sha = await client.mergeBranches(baseBranch, scope.branch, message);
        } catch (err) {
          if (repoErrorStatus(err) !== 409) throw err;
          // Sync branch-wins first; the branch then sits on base and this FFs.
          await repoGitRebase(client, scope.branch, baseBranch);
          sha = await client.mergeBranches(baseBranch, scope.branch, message);
        }
        return sha
          ? c.json({ result: "merged", sha })
          : c.json({ result: "up-to-date" });
      } catch (err) {
        if (repoErrorStatus(err) === 409) {
          return c.json({ error: "merge-conflict" }, 409);
        }
        // 405 = merge blocked (protected base branch) → fall back to a PR.
        if (repoErrorStatus(err) === 405) {
          const existing = await client.findOpenChangeRequest(
            baseBranch,
            scope.branch,
          );
          const pr =
            existing ??
            (await client.createChangeRequest({
              base: baseBranch,
              head: scope.branch,
              title: `Publish ${scope.branch}`,
            }));
          return c.json({
            result: "pull-request",
            number: pr.number,
            url: pr.url,
          });
        }
        throw err;
      }
    } catch (err) {
      return errorResponse(c, err);
    }
  });

  app.get("/:virtualMcpId/:branch/status", async (c) => {
    const scope = c.get("decofileScope");
    try {
      const client = await contentClientForScope(c);
      const baseBranch = await client.getDefaultBranch();
      if (baseBranch === scope.branch) {
        return c.json({ baseBranch, aheadBy: 0, behindBy: 0 });
      }
      try {
        const { aheadBy, behindBy } = await client.compare(
          baseBranch,
          scope.branch,
        );
        return c.json({ baseBranch, aheadBy, behindBy });
      } catch (err) {
        // A thread-minted branch not materialized yet has no drift.
        if (repoErrorStatus(err) === 404) {
          return c.json({ baseBranch, aheadBy: 0, behindBy: 0 });
        }
        throw err;
      }
    } catch (err) {
      return errorResponse(c, err);
    }
  });

  return app;
}
